use crate::{
    segmented_recording::{RecordedChunk, SegmentedRecordingReport},
    upload::{UploadClient, UploadError},
};
use reqwest::{header, redirect::Policy, Client, RequestBuilder, StatusCode, Url};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    ffi::CString,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Component, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tokio::io::AsyncReadExt;
use uuid::Uuid;

const BASE: &str = "/internal/chunked-capture-attempts";
const MAX_WAV_BYTES: u64 = 20 * 1024 * 1024;
const MAX_SAMPLES: u64 = 172_800_000;
const MAX_RESPONSE_BYTES: usize = 8192;
// A 409 during upload usually means the previous attempt's 60-second server lease is still held.
const BUSY_RETRIES: usize = 6;

pub struct ChunkUploadClient {
    client: Client,
    origin: Url,
    admin: header::HeaderValue,
    identity: Uuid,
    busy_backoff: Duration,
}

pub struct ChunkUploadAttempt {
    client_identity: Uuid,
    run_id: Uuid,
    base: String,
    capability: header::HeaderValue,
    revoked: AtomicBool,
    state: tokio::sync::Mutex<AttemptState>,
}

#[derive(Default)]
struct AttemptState {
    root: Option<(PathBuf, std::fs::File)>,
    receipts: Vec<ChunkReceipt>,
    completed: bool,
}

struct ChunkReceipt {
    chunk: RecordedChunk,
    hash: String,
    accepted: bool,
}

impl ChunkReceipt {
    fn matches(&self, chunk: &RecordedChunk, hash: &str) -> bool {
        self.chunk.seq == chunk.seq
            && self.chunk.start_sample == chunk.start_sample
            && self.chunk.sample_count == chunk.sample_count
            && self.chunk.wav_bytes == chunk.wav_bytes
            && self.chunk.path == chunk.path
            && self.hash == hash
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registration {
    token: String,
    upload_path: String,
}

#[derive(Deserialize)]
struct Acceptance {
    status: String,
}

impl ChunkUploadClient {
    pub async fn begin(&self, run_id: Uuid) -> Result<ChunkUploadAttempt, UploadError> {
        validate_run(run_id)?;
        let registration = self
            .request(
                self.client
                    .post(self.origin.join(BASE).map_err(|_| UploadError)?)
                    .header(header::AUTHORIZATION, self.admin.clone())
                    .json(&serde_json::json!({"runId": run_id})),
                true,
            )
            .await?;
        let registration: Registration =
            serde_json::from_slice(&registration).map_err(|_| UploadError)?;
        let base = format!("{BASE}/{run_id}");
        if registration.upload_path != base
            || registration.token.len() != 64
            || !registration
                .token
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err(UploadError);
        }
        let mut capability =
            header::HeaderValue::from_str(&format!("Bearer {}", registration.token))
                .map_err(|_| UploadError)?;
        capability.set_sensitive(true);
        Ok(ChunkUploadAttempt {
            client_identity: self.identity,
            run_id,
            base,
            capability,
            revoked: AtomicBool::new(false),
            state: tokio::sync::Mutex::new(AttemptState::default()),
        })
    }

    fn active(&self, attempt: &ChunkUploadAttempt) -> Result<(), UploadError> {
        if attempt.client_identity != self.identity || attempt.revoked.load(Ordering::SeqCst) {
            return Err(UploadError);
        }
        Ok(())
    }

    pub async fn put_chunk(
        &self,
        attempt: &ChunkUploadAttempt,
        chunk: &RecordedChunk,
    ) -> Result<(), UploadError> {
        self.active(attempt)?;
        let mut state = attempt.state.lock().await;
        self.active(attempt)?;
        if state.completed || chunk.seq as usize > state.receipts.len() || chunk.seq >= 18 {
            return Err(UploadError);
        }
        validate_chunk(chunk)?;
        let previous_end = if chunk.seq == 0 {
            0
        } else {
            let previous = &state.receipts[chunk.seq as usize - 1];
            if !previous.accepted {
                return Err(UploadError);
            }
            previous.chunk.start_sample + previous.chunk.sample_count
        };
        if chunk.start_sample != previous_end {
            return Err(UploadError);
        }
        let (path, directory) = chunk_directory(attempt.run_id, chunk)?;
        if let Some((bound_path, bound_directory)) = &state.root {
            let bound = bound_directory.metadata().map_err(|_| UploadError)?;
            let current = directory.metadata().map_err(|_| UploadError)?;
            if path != *bound_path || bound.dev() != current.dev() || bound.ino() != current.ino() {
                return Err(UploadError);
            }
        }
        let wav = read_chunk(&directory, chunk).await?;
        let hash = format!("{:x}", Sha256::digest(&wav));
        if let Some(receipt) = state.receipts.get(chunk.seq as usize) {
            if !receipt.matches(chunk, &hash) {
                return Err(UploadError);
            }
            if receipt.accepted {
                self.active(attempt)?;
                return Ok(());
            }
        } else {
            state.receipts.push(ChunkReceipt {
                chunk: chunk.clone(),
                hash: hash.clone(),
                accepted: false,
            });
        }
        if state.root.is_none() {
            state.root = Some((path, directory));
        }
        self.active(attempt)?;
        let response = self
            .request_guarded(
                self.client
                    .put(
                        self.origin
                            .join(&format!("{}/chunks/{}", attempt.base, chunk.seq))
                            .map_err(|_| UploadError)?,
                    )
                    .header(header::AUTHORIZATION, attempt.capability.clone())
                    .header(header::CONTENT_TYPE, "audio/wav")
                    .header("x-capture-start-sample", chunk.start_sample.to_string())
                    .header("x-capture-sha256", &hash)
                    .body(wav),
                false,
                Some(attempt),
            )
            .await?;
        self.active(attempt)?;
        accepted(&response)?;
        state.receipts[chunk.seq as usize].accepted = true;
        Ok(())
    }

    pub async fn complete(
        &self,
        attempt: &ChunkUploadAttempt,
        report: &SegmentedRecordingReport,
    ) -> Result<(), UploadError> {
        self.active(attempt)?;
        let mut state = attempt.state.lock().await;
        self.active(attempt)?;
        let (directory, hashes) = preflight(attempt.run_id, report).await?;
        let (path, bound_directory) = state.root.as_ref().ok_or(UploadError)?;
        let bound = bound_directory.metadata().map_err(|_| UploadError)?;
        let current = directory.metadata().map_err(|_| UploadError)?;
        if report.chunks[0].path.parent() != Some(path.as_path())
            || bound.dev() != current.dev()
            || bound.ino() != current.ino()
            || state.receipts.len() != report.chunks.len()
            || !state
                .receipts
                .iter()
                .zip(report.chunks.iter().zip(&hashes))
                .all(|(receipt, (chunk, hash))| receipt.accepted && receipt.matches(chunk, hash))
        {
            return Err(UploadError);
        }
        self.active(attempt)?;
        if state.completed {
            return Ok(());
        }
        let chunks: Vec<_> = report
            .chunks
            .iter()
            .zip(&hashes)
            .map(|(chunk, hash)| {
                serde_json::json!({"seq": chunk.seq, "startSample": chunk.start_sample,
                "sampleCount": chunk.sample_count, "wavBytes": chunk.wav_bytes, "sha256": hash})
            })
            .collect();
        let manifest = serde_json::json!({"version": 1, "runId": attempt.run_id,
            "format": {"encoding": "pcm_s16le", "sampleRate": 16000, "channels": 1},
            "totalSamples": report.total_samples, "chunks": chunks});
        let response = self
            .request_guarded(
                self.client
                    .post(
                        self.origin
                            .join(&format!("{}/complete", attempt.base))
                            .map_err(|_| UploadError)?,
                    )
                    .header(header::AUTHORIZATION, attempt.capability.clone())
                    .json(&manifest),
                false,
                Some(attempt),
            )
            .await?;
        self.active(attempt)?;
        accepted(&response)?;
        state.completed = true;
        Ok(())
    }

    #[cfg_attr(test, allow(dead_code))]
    pub async fn revoke(&self, attempt: &ChunkUploadAttempt) -> Result<(), UploadError> {
        if attempt.client_identity != self.identity {
            return Err(UploadError);
        }
        // Fence in-flight work before waiting for its serialized network operation.
        attempt.revoked.store(true, Ordering::SeqCst);
        let _state = attempt.state.lock().await;
        let request = self
            .client
            .delete(self.origin.join(&attempt.base).map_err(|_| UploadError)?)
            .header(header::AUTHORIZATION, attempt.capability.clone());
        for retry in 0..3 {
            match request.try_clone().ok_or(UploadError)?.send().await {
                Ok(response) if response.status() == StatusCode::NO_CONTENT => return Ok(()),
                Ok(response) if !response.status().is_server_error() => return Err(UploadError),
                _ if retry < 2 => continue,
                _ => return Err(UploadError),
            }
        }
        Err(UploadError)
    }
    #[cfg_attr(test, allow(dead_code))]
    pub fn new(origin: &str, admin: &str) -> Result<Self, UploadError> {
        UploadClient::new(origin, admin)?;
        Self::build(origin, admin, Duration::from_secs(10))
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(crate) fn for_test(origin: &str, admin: &str) -> Result<Self, UploadError> {
        let url = Url::parse(origin).map_err(|_| UploadError)?;
        let host = url.host_str().ok_or(UploadError)?;
        let loopback = host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback());
        if url.scheme() != "http"
            || !loopback
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || !(32..=4096).contains(&admin.len())
            || !admin.bytes().all(|byte| byte.is_ascii_graphic())
        {
            return Err(UploadError);
        }
        Self::build(origin, admin, Duration::from_millis(1))
    }

    fn build(origin: &str, admin: &str, busy_backoff: Duration) -> Result<Self, UploadError> {
        let mut authorization =
            header::HeaderValue::from_str(&format!("Bearer {admin}")).map_err(|_| UploadError)?;
        authorization.set_sensitive(true);
        Ok(Self {
            busy_backoff,
            client: Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(90))
                .build()
                .map_err(|_| UploadError)?,
            origin: Url::parse(origin).map_err(|_| UploadError)?,
            admin: authorization,
            identity: Uuid::new_v4(),
        })
    }

    #[cfg_attr(test, allow(dead_code))]
    pub async fn upload(
        &self,
        run_id: Uuid,
        report: &SegmentedRecordingReport,
    ) -> Result<(), UploadError> {
        tokio::time::timeout(Duration::from_secs(600), self.upload_inner(run_id, report))
            .await
            .map_err(|_| UploadError)?
    }

    async fn upload_inner(
        &self,
        run_id: Uuid,
        report: &SegmentedRecordingReport,
    ) -> Result<(), UploadError> {
        let (directory, hashes) = preflight(run_id, report).await?;
        let attempt = self.begin(run_id).await?;
        {
            let mut state = attempt.state.lock().await;
            state.root = Some((
                report.chunks[0]
                    .path
                    .parent()
                    .ok_or(UploadError)?
                    .to_path_buf(),
                directory,
            ));
            state.receipts = report
                .chunks
                .iter()
                .zip(hashes)
                .map(|(chunk, hash)| ChunkReceipt {
                    chunk: chunk.clone(),
                    hash,
                    accepted: false,
                })
                .collect();
        }
        for chunk in &report.chunks {
            self.put_chunk(&attempt, chunk).await?;
        }
        self.complete(&attempt, report).await
    }

    async fn request(
        &self,
        request: RequestBuilder,
        registration: bool,
    ) -> Result<Vec<u8>, UploadError> {
        self.request_guarded(request, registration, None).await
    }

    async fn request_guarded(
        &self,
        request: RequestBuilder,
        registration: bool,
        guard: Option<&ChunkUploadAttempt>,
    ) -> Result<Vec<u8>, UploadError> {
        let mut transient = 0;
        let mut busy = 0;
        loop {
            if let Some(guard) = guard {
                self.active(guard)?;
            }
            let response = request.try_clone().ok_or(UploadError)?.send().await;
            if let Some(guard) = guard {
                self.active(guard)?;
            }
            let mut response = match response {
                Ok(response) => response,
                Err(_) => {
                    transient += 1;
                    if transient < 3 {
                        continue;
                    }
                    return Err(UploadError);
                }
            };
            let status = response.status();
            if status.is_server_error() {
                transient += 1;
                if transient < 3 {
                    continue;
                }
                return Err(UploadError);
            }
            // Wait out a held server lease instead of failing the upload; a registration 409
            // is a permanent run-mapping conflict and stays terminal.
            if status == StatusCode::CONFLICT && !registration && busy < BUSY_RETRIES {
                busy += 1;
                tokio::time::sleep(self.busy_backoff).await;
                continue;
            }
            let valid = if registration {
                matches!(
                    status,
                    StatusCode::OK | StatusCode::CREATED | StatusCode::ACCEPTED
                )
            } else {
                matches!(status, StatusCode::OK | StatusCode::ACCEPTED)
            };
            if !valid
                || response
                    .content_length()
                    .is_some_and(|n| n > MAX_RESPONSE_BYTES as u64)
            {
                return Err(UploadError);
            }
            let mut bytes = Vec::new();
            loop {
                match response.chunk().await {
                    Ok(Some(chunk)) => {
                        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
                            return Err(UploadError);
                        }
                        bytes.extend_from_slice(&chunk);
                    }
                    Ok(None) => return Ok(bytes),
                    Err(_) => break,
                }
            }
            transient += 1;
            if transient < 3 {
                continue;
            }
            return Err(UploadError);
        }
    }
}

fn accepted(bytes: &[u8]) -> Result<(), UploadError> {
    let response: Acceptance = serde_json::from_slice(bytes).map_err(|_| UploadError)?;
    if response.status != "accepted" {
        return Err(UploadError);
    }
    Ok(())
}

fn validate_run(run_id: Uuid) -> Result<(), UploadError> {
    if !(1..=8).contains(&(run_id.as_bytes()[6] >> 4)) || run_id.as_bytes()[8] & 0xc0 != 0x80 {
        return Err(UploadError);
    }
    Ok(())
}

fn validate_chunk(chunk: &RecordedChunk) -> Result<(), UploadError> {
    if chunk.seq >= 18
        || chunk.sample_count == 0
        || chunk
            .sample_count
            .checked_mul(2)
            .and_then(|n| n.checked_add(44))
            != Some(chunk.wav_bytes)
        || chunk.wav_bytes > MAX_WAV_BYTES
        || chunk
            .start_sample
            .checked_add(chunk.sample_count)
            .is_none_or(|end| end > MAX_SAMPLES)
    {
        return Err(UploadError);
    }
    Ok(())
}

fn chunk_directory(
    run_id: Uuid,
    chunk: &RecordedChunk,
) -> Result<(PathBuf, std::fs::File), UploadError> {
    let parent = chunk.path.parent().ok_or(UploadError)?;
    if parent.file_name().and_then(|name| name.to_str()) != Some(&run_id.to_string())
        || !parent.is_absolute()
        || parent
            .components()
            .any(|part| matches!(part, Component::ParentDir | Component::CurDir))
        || std::fs::canonicalize(parent).map_err(|_| UploadError)? != parent
    {
        return Err(UploadError);
    }
    let directory = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(parent)
        .map_err(|_| UploadError)?;
    Ok((parent.to_path_buf(), directory))
}

async fn preflight(
    run_id: Uuid,
    report: &SegmentedRecordingReport,
) -> Result<(std::fs::File, Vec<String>), UploadError> {
    validate_run(run_id)?;
    if report.chunks.is_empty() || report.chunks.len() > 18 || report.total_samples > MAX_SAMPLES {
        return Err(UploadError);
    }
    let (parent, directory) = chunk_directory(run_id, &report.chunks[0])?;
    let mut end = 0u64;
    let mut hashes = Vec::with_capacity(report.chunks.len());
    for (seq, chunk) in report.chunks.iter().enumerate() {
        validate_chunk(chunk)?;
        if chunk.seq as usize != seq
            || chunk.start_sample != end
            || chunk.path.parent() != Some(parent.as_path())
            || chunk.path.file_name().is_none()
        {
            return Err(UploadError);
        }
        end = end.checked_add(chunk.sample_count).ok_or(UploadError)?;
        if end > MAX_SAMPLES {
            return Err(UploadError);
        }
        let wav = read_chunk(&directory, chunk).await?;
        hashes.push(format!("{:x}", Sha256::digest(&wav)));
    }
    if end != report.total_samples {
        return Err(UploadError);
    }
    Ok((directory, hashes))
}

async fn read_chunk(
    directory: &std::fs::File,
    chunk: &RecordedChunk,
) -> Result<Vec<u8>, UploadError> {
    use std::os::unix::ffi::OsStrExt;
    let name = CString::new(chunk.path.file_name().ok_or(UploadError)?.as_bytes())
        .map_err(|_| UploadError)?;
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(UploadError);
    }
    let file = unsafe { std::fs::File::from_raw_fd(fd) };
    let metadata = file.metadata().map_err(|_| UploadError)?;
    if !metadata.is_file()
        || metadata.len() != chunk.wav_bytes
        || !(46..=MAX_WAV_BYTES).contains(&metadata.len())
    {
        return Err(UploadError);
    }
    let mut wav = Vec::with_capacity(metadata.len() as usize);
    tokio::fs::File::from_std(file)
        .take(MAX_WAV_BYTES + 1)
        .read_to_end(&mut wav)
        .await
        .map_err(|_| UploadError)?;
    if wav.len() as u64 != chunk.wav_bytes
        || wav.len() < 46
        || wav.len() as u64 > MAX_WAV_BYTES
        || (wav.len() - 44) % 2 != 0
        || &wav[..4] != b"RIFF"
        || wav[4..8] != (wav.len() as u32 - 8).to_le_bytes()
        || &wav[8..40] != b"WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data"
        || wav[40..44] != (wav.len() as u32 - 44).to_le_bytes()
    {
        return Err(UploadError);
    }
    Ok(wav)
}
