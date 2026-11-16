mod browser;
mod native;
mod transcribe;

use anyhow::{bail, Context, Result};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
#[cfg(test)]
use capture_agent::recording::{record_pcm, RecordingReport};
use capture_agent::{
    chunk_upload::ChunkUploadClient,
    policy::{self, CaptureRequest, RunGate, StartRequest},
    segmented_recording::{record_segmented_pcm_observed, SegmentedRecordingReport},
    spool,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot, Mutex, RwLock};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

type Reply<T> = oneshot::Sender<std::result::Result<T, &'static str>>;
enum Operation {
    Screenshot(Reply<Vec<u8>>),
    Operator(browser::OperatorAction, Reply<()>),
    Activate(CaptureRequest, Reply<()>),
}

const MAX_RECORDING_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum CaptureMode {
    Recording,
    Streaming,
}
impl CaptureMode {
    fn parse(value: Option<&str>) -> Result<Self> {
        match value {
            None | Some("recording") => Ok(Self::Recording),
            Some("streaming") => Ok(Self::Streaming),
            Some(_) => bail!("CAPTURE_MODE must be recording or streaming"),
        }
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
enum UploadState {
    Disabled,
    Pending,
    Uploaded,
    Failed,
}

#[derive(Clone, Serialize)]
struct RecordingStatus {
    run_id: Uuid,
    pcm_bytes: u64,
    duration_ms: u64,
}

#[derive(Clone, Serialize)]
struct Status {
    mode: CaptureMode,
    phase: &'static str,
    run_id: Option<Uuid>,
    message: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recording: Option<RecordingStatus>,
    upload_state: UploadState,
}
impl Status {
    fn idle(mode: CaptureMode) -> Self {
        Self {
            mode,
            phase: "idle",
            run_id: None,
            message: None,
            recording: None,
            upload_state: UploadState::Disabled,
        }
    }

    fn finish(
        &mut self,
        normal_stop: bool,
        session_failed: bool,
        audio: Result<Option<AudioReport>>,
    ) {
        self.recording = None;
        self.message = if audio.is_err() {
            Some(match self.mode {
                CaptureMode::Recording => "recording_failed_discarded",
                CaptureMode::Streaming => "transcript_may_be_incomplete",
            })
        } else if session_failed || (self.mode == CaptureMode::Recording && !normal_stop) {
            Some("session_failed_capture_stopped")
        } else {
            None
        };
        if self.message.is_some() {
            self.phase = "failed";
            return;
        }
        let counts = match audio {
            #[cfg(test)]
            Ok(Some(AudioReport::Recording(report))) => {
                Some((report.pcm_bytes, report.duration_ms))
            }
            Ok(Some(AudioReport::Segmented(report))) => Some((
                report.total_samples * 2,
                report.total_samples * 1000 / 16000,
            )),
            _ => None,
        };
        if let Some((pcm_bytes, duration_ms)) = counts {
            self.recording = self.run_id.map(|run_id| RecordingStatus {
                run_id,
                pcm_bytes,
                duration_ms,
            });
            self.phase = "recorded";
        } else {
            self.phase = "idle";
        }
    }

    fn after_stop(&mut self) {
        if self.message.is_none() && self.recording.is_none() {
            *self = Self::idle(self.mode);
        }
    }
}

enum AudioReport {
    #[cfg(test)]
    Recording(RecordingReport),
    Segmented(SegmentedRecordingReport),
    Streaming,
}
type AudioTask = tokio::task::JoinHandle<Result<AudioReport>>;
#[derive(Default)]
struct Capture {
    task: Option<AudioTask>,
    directory: Option<PathBuf>,
    browser: Option<browser::Browser>,
}
#[derive(Clone, Copy)]
enum StopReason {
    Operator,
    Shutdown,
}
struct Run {
    operations: mpsc::Sender<Operation>,
    cancel: CancellationToken,
    stop_reason: Arc<std::sync::atomic::AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}
#[derive(Default)]
struct Control {
    gate: RunGate,
    run: Option<Run>,
    scheduled_runs: std::collections::HashSet<Uuid>,
}
struct App {
    mode: CaptureMode,
    token: String,
    deepgram_key: Option<String>,
    upload: Option<ChunkUploadClient>,
    output: PathBuf,
    control: Mutex<Control>,
    status: RwLock<Status>,
}

fn error(status: StatusCode, code: &'static str) -> Response {
    (status, Json(json!({"error":code}))).into_response()
}
async fn auth(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    let value = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    if policy::authorize(&app.token, value).is_err() {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScheduledStartRequest {
    run_id: String,
    meet_url: String,
    consent_acknowledged: bool,
    #[serde(default)]
    config: policy::CaptureModes,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResumeUploadRequest {
    run_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DiscardRecordingRequest {
    run_id: String,
    confirm: bool,
}
async fn discard_recording(
    State(app): State<Arc<App>>,
    Json(request): Json<DiscardRecordingRequest>,
) -> Response {
    if !request.confirm {
        return error(StatusCode::BAD_REQUEST, "discard_confirmation_required");
    }
    let id = match Uuid::parse_str(&request.run_id) {
        Ok(id) if id.to_string() == request.run_id && !id.is_nil() => id,
        _ => return error(StatusCode::BAD_REQUEST, "invalid_run_id"),
    };
    let mut control = app.control.lock().await;
    if control
        .run
        .as_ref()
        .is_some_and(|run| !run.task.is_finished())
    {
        return error(StatusCode::CONFLICT, "run_already_active");
    }
    if let Some(run) = control.run.take() {
        let _ = run.task.await;
        control.gate.finish();
    }
    let root = app.output.clone();
    match tokio::task::spawn_blocking(move || spool::discard_finalized_run(&root, id)).await {
        Ok(Ok(())) => (StatusCode::OK, Json(json!({"discarded":true,"run_id":id}))).into_response(),
        _ => error(StatusCode::CONFLICT, "recording_discard_rejected"),
    }
}
async fn resume_upload(
    State(app): State<Arc<App>>,
    Json(request): Json<ResumeUploadRequest>,
) -> Response {
    let id = match Uuid::parse_str(&request.run_id) {
        Ok(id) if id.to_string() == request.run_id && !id.is_nil() => id,
        _ => return error(StatusCode::BAD_REQUEST, "invalid_run_id"),
    };
    if app.upload.is_none() {
        return error(StatusCode::CONFLICT, "upload_not_configured");
    }
    let mut control = app.control.lock().await;
    if control
        .run
        .as_ref()
        .is_some_and(|run| !run.task.is_finished())
    {
        return error(StatusCode::CONFLICT, "run_already_active");
    }
    if let Some(run) = control.run.take() {
        let _ = run.task.await;
        control.gate.finish();
    }
    let root = app.output.clone();
    let report =
        match tokio::task::spawn_blocking(move || spool::load_finalized_run(&root, id)).await {
            Ok(Ok(report)) => report,
            _ => return error(StatusCode::CONFLICT, "finalized_recording_unavailable"),
        };
    if control.gate.try_start().is_err() {
        return error(StatusCode::CONFLICT, "run_already_active");
    }
    *app.status.write().await = Status {
        phase: "uploading",
        run_id: Some(id),
        recording: Some(RecordingStatus {
            run_id: id,
            pcm_bytes: report.total_samples * 2,
            duration_ms: report.total_samples * 1000 / 16000,
        }),
        upload_state: UploadState::Pending,
        ..Status::idle(app.mode)
    };
    let recovery = app.clone();
    let task = tokio::spawn(async move {
        let uploaded = recovery
            .upload
            .as_ref()
            .unwrap()
            .upload(id, &report)
            .await
            .is_ok();
        let message = finish_upload(&report.chunks[0].path, uploaded).await;
        let mut status = recovery.status.write().await;
        status.phase = "recorded";
        status.upload_state = if uploaded {
            UploadState::Uploaded
        } else {
            UploadState::Failed
        };
        status.message = message;
    });
    let (operations, _) = mpsc::channel(1);
    control.run = Some(Run {
        operations,
        cancel: CancellationToken::new(),
        stop_reason: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        task,
    });
    (
        StatusCode::ACCEPTED,
        Json(json!({"run_id":id,"phase":"uploading"})),
    )
        .into_response()
}

async fn start(State(app): State<Arc<App>>, Json(request): Json<StartRequest>) -> Response {
    start_capture(app, request, None, policy::CaptureModes::default()).await
}

async fn start_scheduled(
    State(app): State<Arc<App>>,
    Json(request): Json<ScheduledStartRequest>,
) -> Response {
    let id = match Uuid::parse_str(&request.run_id) {
        Ok(id) if id.to_string() == request.run_id && !id.is_nil() => id,
        _ => return error(StatusCode::BAD_REQUEST, "invalid_scheduled_run_id"),
    };
    start_capture(
        app,
        StartRequest {
            meet_url: request.meet_url,
            consent_acknowledged: request.consent_acknowledged,
        },
        Some(id),
        request.config,
    )
    .await
}

async fn start_capture(
    app: Arc<App>,
    request: StartRequest,
    scheduled_id: Option<Uuid>,
    modes: policy::CaptureModes,
) -> Response {
    if policy::validate_modes(&modes).is_err() {
        return error(StatusCode::BAD_REQUEST, "assistant_modes_disabled");
    }
    let url = match policy::validate_start(&request) {
        Ok(url) => url,
        Err(_) => {
            return error(
                StatusCode::BAD_REQUEST,
                "controlled_meeting_consent_and_valid_url_required",
            )
        }
    };
    let mut control = app.control.lock().await;
    if let Some(id) = scheduled_id {
        let status = app.status.read().await;
        if status.run_id == Some(id) {
            if control
                .run
                .as_ref()
                .is_some_and(|run| !run.task.is_finished())
            {
                return (
                    StatusCode::ACCEPTED,
                    Json(json!({"run_id":id,"phase":status.phase})),
                )
                    .into_response();
            }
            return error(StatusCode::CONFLICT, "scheduled_run_already_finished");
        }
        if control.scheduled_runs.contains(&id) {
            return error(StatusCode::CONFLICT, "scheduled_run_already_finished");
        }
        if control.scheduled_runs.len() >= 1024 {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "scheduled_run_capacity_reached",
            );
        }
    }
    if control
        .run
        .as_ref()
        .is_some_and(|run| run.task.is_finished())
    {
        if let Some(run) = control.run.take() {
            let _ = run.task.await;
        }
        control.gate.finish();
    }
    if control.gate.try_start().is_err() {
        return error(StatusCode::CONFLICT, "run_already_active");
    }
    let id = scheduled_id.unwrap_or_else(Uuid::new_v4);
    if scheduled_id.is_some() {
        control.scheduled_runs.insert(id);
    }
    let cancel = CancellationToken::new();
    let (tx, rx) = mpsc::channel(4);
    *app.status.write().await = Status {
        phase: "starting",
        run_id: Some(id),
        ..Status::idle(app.mode)
    };
    let stop_reason = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let task = tokio::spawn(supervise(
        app.clone(),
        id,
        url,
        rx,
        cancel.clone(),
        stop_reason.clone(),
        modes,
    ));
    control.run = Some(Run {
        operations: tx,
        cancel,
        stop_reason,
        task,
    });
    (
        StatusCode::ACCEPTED,
        Json(json!({"run_id":id,"phase":"starting"})),
    )
        .into_response()
}
async fn send(app: &App, operation: Operation) -> std::result::Result<(), Response> {
    let control = app.control.lock().await;
    let Some(run) = &control.run else {
        return Err(error(StatusCode::CONFLICT, "no_active_run"));
    };
    run.operations
        .try_send(operation)
        .map_err(|_| error(StatusCode::CONFLICT, "run_busy_or_finished"))
}
async fn receive<T>(
    rx: oneshot::Receiver<std::result::Result<T, &'static str>>,
) -> std::result::Result<T, Response> {
    match tokio::time::timeout(Duration::from_secs(25), rx).await {
        Ok(Ok(Ok(value))) => Ok(value),
        Ok(Ok(Err(code))) => Err(error(StatusCode::CONFLICT, code)),
        _ => Err(error(
            StatusCode::SERVICE_UNAVAILABLE,
            "operation_incomplete_check_status",
        )),
    }
}
async fn activate(State(app): State<Arc<App>>, Json(request): Json<CaptureRequest>) -> Response {
    let (tx, rx) = oneshot::channel();
    if let Err(response) = send(&app, Operation::Activate(request, tx)).await {
        return response;
    }
    match receive(rx).await {
        Ok(()) => (StatusCode::ACCEPTED, Json(app.status.read().await.clone())).into_response(),
        Err(response) => response,
    }
}
async fn screenshot(State(app): State<Arc<App>>) -> Response {
    let (tx, rx) = oneshot::channel();
    if let Err(response) = send(&app, Operation::Screenshot(tx)).await {
        return response;
    }
    match receive(rx).await {
        Ok(image) => ([(header::CONTENT_TYPE, "image/png")], Body::from(image)).into_response(),
        Err(response) => response,
    }
}
async fn operator(
    State(app): State<Arc<App>>,
    Json(action): Json<browser::OperatorAction>,
) -> Response {
    let (tx, rx) = oneshot::channel();
    if let Err(response) = send(&app, Operation::Operator(action, tx)).await {
        return response;
    }
    match receive(rx).await {
        Ok(()) => Json(json!({"status":"ok"})).into_response(),
        Err(response) => response,
    }
}
async fn stop(State(app): State<Arc<App>>) -> Response {
    stop_run(&app, StopReason::Operator).await
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScheduledStopRequest {
    run_id: String,
}
async fn stop_scheduled(
    State(app): State<Arc<App>>,
    Json(request): Json<ScheduledStopRequest>,
) -> Response {
    let id = match Uuid::parse_str(&request.run_id) {
        Ok(id) if id.to_string() == request.run_id && !id.is_nil() => id,
        _ => return error(StatusCode::BAD_REQUEST, "invalid_scheduled_run_id"),
    };
    let control = app.control.lock().await;
    if app.status.read().await.run_id != Some(id) {
        return error(StatusCode::CONFLICT, "scheduled_run_identity_mismatch");
    }
    stop_control(&app, StopReason::Shutdown, control).await
}
async fn stop_run(app: &App, reason: StopReason) -> Response {
    let control = app.control.lock().await;
    stop_control(app, reason, control).await
}
async fn stop_control(
    app: &App,
    reason: StopReason,
    mut control: tokio::sync::MutexGuard<'_, Control>,
) -> Response {
    if let Some(run) = control.run.take() {
        if !run.task.is_finished() {
            app.status.write().await.phase = "stopping";
        }
        run.stop_reason.store(
            matches!(reason, StopReason::Operator),
            std::sync::atomic::Ordering::Release,
        );
        run.cancel.cancel();
        let _ = run.task.await;
    }
    control.gate.finish();
    let mut status = app.status.write().await;
    status.after_stop();
    Json(status.clone()).into_response()
}

async fn supervise(
    app: Arc<App>,
    id: Uuid,
    url: String,
    mut operations: mpsc::Receiver<Operation>,
    cancel: CancellationToken,
    stop_reason: Arc<std::sync::atomic::AtomicBool>,
    modes: policy::CaptureModes,
) {
    let mut processes = match native::Processes::new(&id.to_string()) {
        Ok(processes) => processes,
        Err(_) => {
            *app.status.write().await = Status {
                phase: "failed",
                run_id: Some(id),
                message: Some("native_setup_failed"),
                ..Status::idle(app.mode)
            };
            return;
        }
    };
    let audio_stop = CancellationToken::new();
    let mut capture = Capture::default();
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => Ok(true),
        result = session(&app, &mut processes, url, &mut operations, &audio_stop, &mut capture, modes) => result,
    };
    let was_capturing = capture.task.is_some();
    let healthy_at_stop = !was_capturing
        || (processes.alive() && !capture.task.as_ref().is_some_and(|task| task.is_finished()));
    audio_stop.cancel();
    let normal_stop =
        matches!(result, Ok(true)) && stop_reason.load(std::sync::atomic::Ordering::Acquire);
    let evidence_valid = if app.mode == CaptureMode::Recording && normal_stop && was_capturing {
        match &capture.browser {
            Some(browser) => matches!(browser.evidence().await, Ok((true, true))),
            None => false,
        }
    } else {
        true
    };
    let session_failed = result.is_err()
        || (app.mode == CaptureMode::Recording && (!healthy_at_stop || !evidence_valid));
    let audio = finish_audio(capture.task, Duration::from_secs(8)).await;
    let recording_complete =
        normal_stop && !session_failed && matches!(&audio, Ok(Some(AudioReport::Segmented(_))));
    let finalized = if recording_complete {
        if let Ok(Some(AudioReport::Segmented(report))) = &audio {
            let report = report.clone();
            matches!(
                tokio::task::spawn_blocking(move || spool::save_finalized_run(id, &report)).await,
                Ok(Ok(()))
            )
        } else {
            false
        }
    } else {
        false
    };
    let chunk_report = if finalized {
        if let Ok(Some(AudioReport::Segmented(report))) = &audio {
            Some(report)
        } else {
            None
        }
    } else {
        None
    };
    processes.cleanup().await;
    let uploaded = if let (Some(upload), Some(report)) = (&app.upload, chunk_report) {
        {
            let mut status = app.status.write().await;
            status.phase = "uploading";
            status.upload_state = UploadState::Pending;
        }
        Some(upload.upload(id, report).await.is_ok())
    } else {
        None
    };
    let upload_path = if recording_complete {
        capture
            .directory
            .as_ref()
            .map(|directory| directory.join("0.wav"))
    } else {
        if matches!(&audio, Ok(Some(AudioReport::Segmented(_)))) {
            if let Some(directory) = capture.directory {
                let _ = tokio::fs::remove_dir_all(directory).await;
            }
        }
        None
    };
    {
        let mut status = app.status.write().await;
        status.finish(normal_stop, session_failed, audio);
        if recording_complete && !finalized {
            status.phase = "failed";
            status.upload_state = UploadState::Failed;
            status.message = Some("finalization_failed_local_recording_retained");
        }
    }
    if let (Some(uploaded), Some(path)) = (uploaded, upload_path) {
        let message = finish_upload(&path, uploaded).await;
        let mut status = app.status.write().await;
        status.phase = "recorded";
        status.upload_state = if uploaded {
            UploadState::Uploaded
        } else {
            UploadState::Failed
        };
        status.message = message;
    }
}

async fn finish_upload(path: &std::path::Path, uploaded: bool) -> Option<&'static str> {
    if !uploaded {
        return Some("upload_failed_local_recording_retained");
    }
    // The supervisor supplies the recording path inside its exclusively created run directory.
    match tokio::fs::remove_dir_all(path.parent().expect("owned recording directory")).await {
        Ok(()) => None,
        Err(_) => Some("uploaded_local_cleanup_failed"),
    }
}

async fn finish_audio(task: Option<AudioTask>, timeout: Duration) -> Result<Option<AudioReport>> {
    let Some(mut task) = task else {
        return Ok(None);
    };
    match tokio::time::timeout(timeout, &mut task).await {
        Ok(result) => result.context("audio task failed")?.map(Some),
        Err(_) => {
            task.abort();
            let _ = task.await;
            bail!("audio finalization timed out")
        }
    }
}

async fn prepare_recording_directory(output: &std::path::Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    match std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(output)
    {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error.into()),
    }
}

async fn session(
    app: &App,
    processes: &mut native::Processes,
    url: String,
    operations: &mut mpsc::Receiver<Operation>,
    audio_stop: &CancellationToken,
    capture: &mut Capture,
    modes: policy::CaptureModes,
) -> Result<bool> {
    capture.browser = Some(processes.launch(url).await?);
    let browser = capture.browser.as_ref().unwrap();
    app.status.write().await.phase = "awaiting_activation";
    let mut monitor = tokio::time::interval(Duration::from_secs(1));
    monitor.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let deadline = tokio::time::sleep(Duration::from_secs(if app.mode == CaptureMode::Recording {
        3 * 3600 + 600
    } else {
        3600
    }));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            biased;
            _ = &mut deadline => bail!("run duration limit reached"),
            _ = monitor.tick() => {
                if !processes.alive() { bail!("native child exited"); }
                if let Some(task) = &capture.task {
                    if task.is_finished() { bail!("transcription task ended"); }
                    let (admitted, devices_off) = browser.evidence().await?;
                    if !admitted || !devices_off { bail!("capture evidence lost"); }
                }
            }
            operation = operations.recv() => match operation {
                None => return Ok(false),
                Some(Operation::Screenshot(reply)) => {
                    let result = browser.screenshot().await.map_err(|_| "screenshot_failed");
                    let _ = reply.send(result);
                }
                Some(Operation::Operator(action, reply)) => {
                    let result = if capture.task.is_some() { Err("operator_actions_disabled_during_capture") }
                        else { browser.operator_action(action).await.map_err(|_| "operator_action_rejected") };
                    let _ = reply.send(result);
                }
                Some(Operation::Activate(request, reply)) => {
                    if capture.task.is_some() { let _ = reply.send(Err("already_capturing")); continue; }
                    if !modes.notes_enabled { let _ = reply.send(Err("notes_disabled_audio_not_started")); continue; }
                    let evidence = browser.evidence().await;
                    let (admitted, devices_off) = evidence.unwrap_or((false, false));
                    if policy::authorize_note_capture(&modes, &request, admitted, devices_off).is_err() {
                        let _ = reply.send(Err("admission_name_devices_off_and_permission_required"));
                        continue;
                    }
                    let id = app.status.read().await.run_id.context("missing run id")?;
                    match app.mode {
                        CaptureMode::Recording => {
                            prepare_recording_directory(&app.output).await?;
                            let root = app.output.clone();
                            tokio::task::spawn_blocking(move || {
                                spool::admit_recording(&root, 346 * 1024 * 1024)
                            }).await.context("spool admission task failed")??;
                            let directory = app.output.join(id.to_string());
                            capture.directory = Some(directory.clone());
                            let (admitted, devices_off) = browser.evidence().await?;
                            policy::authorize_note_capture(&modes, &request, admitted, devices_off)
                                .map_err(|_| anyhow::anyhow!("activation evidence changed"))?;
                            let audio = processes.audio()?;
                            let stop = audio_stop.clone();
                            let root = app.output.clone();
                            capture.task = Some(tokio::spawn(async move {
                                record_segmented_pcm_observed(
                                    audio, &directory, stop, MAX_RECORDING_BYTES, 345_600_000,
                                    |chunk| {
                                        let wav = std::fs::read(&chunk.path)?;
                                        let sha256 = format!("{:x}", Sha256::digest(&wav));
                                        spool::checkpoint_chunk(&root, id, chunk, &sha256)
                                    },
                                ).await.map(AudioReport::Segmented)
                            }));
                        }
                        CaptureMode::Streaming => {
                            let Some(key) = &app.deepgram_key else { let _ = reply.send(Err("deepgram_not_configured")); continue; };
                            let socket = match transcribe::connect(key).await {
                                Ok(socket) => socket,
                                Err(_) => { let _ = reply.send(Err("deepgram_connection_failed")); continue; }
                            };
                            // Re-check admission after the handshake, before creating any audio pipe.
                            let (admitted, devices_off) = browser.evidence().await?;
                            policy::authorize_note_capture(&modes, &request, admitted, devices_off).map_err(|_| anyhow::anyhow!("activation evidence changed"))?;
                            let file = transcribe::output(&app.output.join(format!("{id}.ndjson"))).await?;
                            let audio = processes.audio()?;
                            let stop = audio_stop.clone();
                            capture.task = Some(tokio::spawn(async move {
                                transcribe::stream(socket, audio, file, stop).await?;
                                Ok(AudioReport::Streaming)
                            }));
                        }
                    }
                    app.status.write().await.phase = "capturing";
                    let _ = reply.send(Ok(()));
                }
            }
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let token = std::env::var("CAPTURE_AUTH_TOKEN").context("CAPTURE_AUTH_TOKEN is required")?;
    if token.len() < 32 || !token.bytes().all(|b| b.is_ascii_graphic()) {
        bail!("CAPTURE_AUTH_TOKEN must be at least 32 printable ASCII characters without spaces");
    }
    let bind: SocketAddr = std::env::var("CAPTURE_BIND")
        .unwrap_or_else(|_| "127.0.0.1:8080".into())
        .parse()
        .context("invalid CAPTURE_BIND")?;
    let mode_value = std::env::var("CAPTURE_MODE");
    let mode = match mode_value {
        Ok(ref value) => CaptureMode::parse(Some(value))?,
        Err(std::env::VarError::NotPresent) => CaptureMode::parse(None)?,
        Err(error) => return Err(error).context("invalid CAPTURE_MODE"),
    };
    let upload = match (
        std::env::var("INGEST_BASE_URL"),
        std::env::var("INGEST_ADMIN_TOKEN"),
    ) {
        (Err(std::env::VarError::NotPresent), Err(std::env::VarError::NotPresent)) => None,
        (Ok(base), Ok(admin)) if admin != token => {
            Some(ChunkUploadClient::new(&base, &admin).context("invalid ingestion configuration")?)
        }
        _ => bail!("INGEST_BASE_URL and a separate INGEST_ADMIN_TOKEN must be configured together"),
    };
    let output = std::env::var_os("CAPTURE_OUTPUT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("transcripts"));
    let output = if output.is_absolute() {
        output
    } else {
        std::env::current_dir()?.join(output)
    };
    let app = Arc::new(App {
        mode,
        token,
        upload,
        deepgram_key: std::env::var("DEEPGRAM_API_KEY")
            .ok()
            .filter(|v| !v.is_empty()),
        output,
        control: Mutex::new(Control::default()),
        status: RwLock::new(Status::idle(mode)),
    });
    let secured = Router::new()
        .route(
            "/status",
            get(|State(app): State<Arc<App>>| async move { Json(app.status.read().await.clone()) }),
        )
        .route("/start", post(start))
        .route("/start-scheduled", post(start_scheduled))
        .route("/stop-scheduled", post(stop_scheduled))
        .route("/activate", post(activate))
        .route("/stop", post(stop))
        .route("/resume-upload", post(resume_upload))
        .route("/discard-recording", post(discard_recording))
        .route("/screenshot", get(screenshot))
        .route("/operator-action", post(operator))
        .route_layer(middleware::from_fn_with_state(app.clone(), auth));
    let router = Router::new()
        .route("/health", get(|| async { Json(json!({"status":"ok"})) }))
        .merge(secured)
        .layer(DefaultBodyLimit::max(4096))
        .with_state(app.clone());
    let listener = tokio::net::TcpListener::bind(bind).await?;
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            #[cfg(unix)]
            {
                let mut terminate =
                    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                        .expect("signal handler");
                tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = terminate.recv() => {} }
            }
            #[cfg(not(unix))]
            let _ = tokio::signal::ctrl_c().await;
            let _ = stop_run(&app, StopReason::Shutdown).await;
        })
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn captured_status(mode: CaptureMode) -> Status {
        Status {
            phase: "capturing",
            run_id: Some(Uuid::new_v4()),
            ..Status::idle(mode)
        }
    }
    fn recorded() -> Result<Option<AudioReport>> {
        Ok(Some(AudioReport::Recording(RecordingReport {
            pcm_bytes: 32000,
            duration_ms: 1000,
        })))
    }

    fn test_app() -> Arc<App> {
        Arc::new(App {
            mode: CaptureMode::Recording,
            token: "test-only-control-token".into(),
            deepgram_key: None,
            upload: None,
            output: std::env::temp_dir(),
            control: Mutex::new(Control::default()),
            status: RwLock::new(Status::idle(CaptureMode::Recording)),
        })
    }

    #[tokio::test]
    async fn scheduled_start_rejects_bad_identity_and_requires_consent_without_native_work() {
        let app = test_app();
        let request = ScheduledStartRequest {
            run_id: "not-a-uuid".into(),
            meet_url: "https://meet.google.com/abc-defg-hij".into(),
            consent_acknowledged: true,
            config: policy::CaptureModes::default(),
        };
        assert_eq!(
            start_scheduled(State(app.clone()), Json(request))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        let request = ScheduledStartRequest {
            run_id: Uuid::new_v4().to_string(),
            meet_url: "https://meet.google.com/abc-defg-hij".into(),
            consent_acknowledged: false,
            config: policy::CaptureModes::default(),
        };
        assert_eq!(
            start_scheduled(State(app.clone()), Json(request))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert!(app.control.lock().await.run.is_none());
    }

    #[tokio::test]
    async fn scheduled_duplicate_reuses_active_run_and_never_restarts_consumed_identity() {
        let app = test_app();
        let id = Uuid::new_v4();
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        let task = tokio::spawn(async move {
            stop.cancelled().await;
        });
        let (tx, _rx) = mpsc::channel(1);
        {
            let mut control = app.control.lock().await;
            control.scheduled_runs.insert(id);
            control.run = Some(Run {
                operations: tx,
                cancel: cancel.clone(),
                stop_reason: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                task,
            });
        }
        *app.status.write().await = Status {
            phase: "awaiting_activation",
            run_id: Some(id),
            ..Status::idle(CaptureMode::Recording)
        };
        let request = || ScheduledStartRequest {
            run_id: id.to_string(),
            meet_url: "https://meet.google.com/abc-defg-hij".into(),
            consent_acknowledged: true,
            config: policy::CaptureModes::default(),
        };
        assert_eq!(
            start_scheduled(State(app.clone()), Json(request()))
                .await
                .status(),
            StatusCode::ACCEPTED
        );
        cancel.cancel();
        let run = app.control.lock().await.run.take().unwrap();
        run.task.await.unwrap();
        *app.status.write().await = Status::idle(CaptureMode::Recording);
        assert_eq!(
            start_scheduled(State(app.clone()), Json(request()))
                .await
                .status(),
            StatusCode::CONFLICT
        );
        assert!(app.control.lock().await.run.is_none());
    }

    #[tokio::test]
    async fn scheduled_stop_cannot_cancel_a_different_run_and_uses_discard_reason() {
        let app = test_app();
        let id = Uuid::new_v4();
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        let task = tokio::spawn(async move {
            stop.cancelled().await;
        });
        let reason = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let (tx, _rx) = mpsc::channel(1);
        app.control.lock().await.run = Some(Run {
            operations: tx,
            cancel: cancel.clone(),
            stop_reason: reason.clone(),
            task,
        });
        *app.status.write().await = Status {
            phase: "awaiting_activation",
            run_id: Some(id),
            ..Status::idle(CaptureMode::Recording)
        };
        assert_eq!(
            stop_scheduled(
                State(app.clone()),
                Json(ScheduledStopRequest {
                    run_id: Uuid::new_v4().to_string()
                })
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        assert!(!cancel.is_cancelled());
        assert_eq!(
            stop_scheduled(
                State(app.clone()),
                Json(ScheduledStopRequest {
                    run_id: id.to_string()
                })
            )
            .await
            .status(),
            StatusCode::OK
        );
        assert!(cancel.is_cancelled());
        assert!(!reason.load(std::sync::atomic::Ordering::Acquire));
    }

    #[test]
    fn mode_defaults_recording_and_requires_explicit_streaming() {
        assert_eq!(CaptureMode::parse(None).unwrap(), CaptureMode::Recording);
        assert_eq!(
            CaptureMode::parse(Some("recording")).unwrap(),
            CaptureMode::Recording
        );
        assert_eq!(
            CaptureMode::parse(Some("streaming")).unwrap(),
            CaptureMode::Streaming
        );
        for value in ["", "STREAMING", " recording", "delayed", "unknown"] {
            assert!(CaptureMode::parse(Some(value)).is_err());
        }
    }

    #[test]
    fn completed_recording_survives_repeated_stop_without_exposing_path() {
        let mut status = captured_status(CaptureMode::Recording);
        let id = status.run_id;
        status.finish(true, false, recorded());
        status.after_stop();
        status.after_stop();
        assert_eq!(status.phase, "recorded");
        assert_eq!(status.run_id, id);
        let value = serde_json::to_value(&status).unwrap();
        assert_eq!(value["recording"]["pcm_bytes"], 32000);
        assert_eq!(value["recording"]["duration_ms"], 1000);
        assert_eq!(value["recording"].as_object().unwrap().len(), 3);
        assert!(value.get("path").is_none());
    }

    #[test]
    fn session_failure_natural_eof_or_shutdown_cannot_publish_recording() {
        for (normal_stop, session_failed) in [(true, true), (false, false), (false, true)] {
            let mut status = captured_status(CaptureMode::Recording);
            status.finish(normal_stop, session_failed, recorded());
            status.after_stop();
            assert_eq!(status.phase, "failed");
            assert!(status.recording.is_none());
            assert!(status.message.is_some());
        }
        let mut status = captured_status(CaptureMode::Recording);
        status.finish(true, false, Err(anyhow::anyhow!("writer failed")));
        status.after_stop();
        assert_eq!(status.phase, "failed");
        assert!(status.recording.is_none());
    }

    #[test]
    fn streaming_stop_returns_idle_without_recording() {
        let mut status = captured_status(CaptureMode::Streaming);
        status.finish(true, false, Ok(Some(AudioReport::Streaming)));
        status.after_stop();
        assert_eq!(status.phase, "idle");
        assert!(status.run_id.is_none());
        assert!(status.recording.is_none());
        assert_eq!(status.mode, CaptureMode::Streaming);
    }

    #[tokio::test]
    async fn accepted_upload_removes_only_owned_run_and_failure_retains_recording() {
        let root = std::env::temp_dir().join(format!("capture-retention-{}", Uuid::new_v4()));
        let run = root.join(Uuid::new_v4().to_string());
        std::fs::create_dir_all(&run).unwrap();
        let path = run.join("recording.wav");
        std::fs::write(&path, b"local recording").unwrap();
        assert_eq!(
            finish_upload(&path, false).await,
            Some("upload_failed_local_recording_retained")
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"local recording");
        assert_eq!(finish_upload(&path, true).await, None);
        assert!(!run.exists());
        assert!(root.exists());
        assert_eq!(
            finish_upload(&path, true).await,
            Some("uploaded_local_cleanup_failed")
        );
        std::fs::remove_dir(root).unwrap();
    }

    #[tokio::test]
    async fn finalization_timeout_aborts_writer_and_removes_partial_file() {
        let directory = std::env::temp_dir().join(format!("capture-abort-{}", Uuid::new_v4()));
        prepare_recording_directory(&directory).await.unwrap();
        let destination = directory.join("recording.wav");
        let (mut input, output) = tokio::io::duplex(64);
        use tokio::io::AsyncWriteExt;
        input.write_all(&[1, 2, 3, 4]).await.unwrap();
        let path = destination.clone();
        let task = tokio::spawn(async move {
            record_pcm(output, &path, CancellationToken::new(), MAX_RECORDING_BYTES)
                .await
                .map(AudioReport::Recording)
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if tokio::fs::metadata(&destination)
                    .await
                    .is_ok_and(|metadata| metadata.len() >= 48)
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(finish_audio(Some(task), Duration::from_millis(1))
            .await
            .is_err());
        assert!(!destination.exists());
        std::fs::remove_dir(directory).unwrap();
    }
}
