#[path = "../src/chunk_upload.rs"]
mod chunk_upload;

use axum::{
    body::{to_bytes, Body},
    extract::Request,
    http::{HeaderMap, Response},
    Router,
};
pub use capture_agent::{segmented_recording, upload};
use chunk_upload::ChunkUploadClient;
use segmented_recording::{RecordedChunk, SegmentedRecordingReport};
use serde_json::{json, Value};
use std::{
    future::Future,
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;

const BASE: &str = "/internal/chunked-capture-attempts";
const ADMIN: &str = "local-test-admin-credential-00000000";
const CAPABILITY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const HASHES: [&str; 2] = [
    "86d66e131692f31711dd84178d4e7b89bba4f6c7d0eae4ed66428b2a5c8718cd",
    "82fd262100e9c2d34ba3bc7d2678fb540497607ae800dcf7f7513a7b761aab9c",
];

async fn bounded<F: Future>(future: F) -> F::Output {
    tokio::time::timeout(Duration::from_secs(5), future)
        .await
        .expect("loopback incremental requests must finish within bounded retries")
}

fn wav(pcm: &[u8]) -> Vec<u8> {
    let mut bytes =
        b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data\0\0\0\0"
            .to_vec();
    bytes[4..8].copy_from_slice(&(36 + pcm.len() as u32).to_le_bytes());
    bytes[40..44].copy_from_slice(&(pcm.len() as u32).to_le_bytes());
    bytes.extend_from_slice(pcm);
    bytes
}

struct Recording {
    root: PathBuf,
    run: Uuid,
    chunks: Vec<RecordedChunk>,
    bytes: Vec<Vec<u8>>,
}

impl Recording {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("incremental-upload-test-{}", Uuid::new_v4()));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&root)
            .unwrap();
        Self {
            root: std::fs::canonicalize(root).unwrap(),
            run: Uuid::new_v4(),
            chunks: Vec::new(),
            bytes: Vec::new(),
        }
    }

    fn add_chunk(&mut self, pcm: &[u8]) -> RecordedChunk {
        let directory = self.root.join(self.run.to_string());
        if self.chunks.is_empty() {
            std::fs::DirBuilder::new()
                .mode(0o700)
                .create(&directory)
                .unwrap();
        }
        let bytes = wav(pcm);
        let chunk = RecordedChunk {
            seq: self.chunks.len() as u32,
            start_sample: self.chunks.iter().map(|chunk| chunk.sample_count).sum(),
            sample_count: pcm.len() as u64 / 2,
            wav_bytes: bytes.len() as u64,
            path: directory.join(format!("{}.wav", self.chunks.len())),
        };
        std::fs::write(&chunk.path, &bytes).unwrap();
        self.chunks.push(chunk.clone());
        self.bytes.push(bytes);
        chunk
    }

    fn report(&self) -> SegmentedRecordingReport {
        SegmentedRecordingReport {
            total_samples: self.chunks.iter().map(|chunk| chunk.sample_count).sum(),
            chunks: self.chunks.clone(),
        }
    }

    fn assert_retained(&self) {
        for (chunk, bytes) in self.chunks.iter().zip(&self.bytes) {
            assert_eq!(std::fs::read(&chunk.path).unwrap(), *bytes);
        }
    }
}

impl Drop for Recording {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[derive(Clone)]
struct Call {
    method: String,
    path: String,
    headers: HeaderMap,
    body: Vec<u8>,
}

#[derive(Clone)]
struct Reply {
    status: u16,
    body: String,
    location: Option<String>,
}

impl Reply {
    fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            body: value.to_string(),
            location: None,
        }
    }

    fn redirect(location: String) -> Self {
        Self {
            status: 307,
            body: String::new(),
            location: Some(location),
        }
    }

    fn response(self) -> Response<Body> {
        let mut response = Response::builder()
            .status(self.status)
            .header("content-type", "application/json");
        if let Some(location) = self.location {
            response = response.header("location", location);
        }
        response.body(Body::from(self.body)).unwrap()
    }
}

struct Failure {
    path: String,
    reply: Reply,
    remaining: usize,
}

struct Mock {
    origin: String,
    calls: Arc<Mutex<Vec<Call>>>,
    failure: Arc<Mutex<Option<Failure>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Mock {
    async fn start(run: Uuid) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(Mutex::new(Vec::new()));
        let failure = Arc::new(Mutex::new(None::<Failure>));
        let observed = calls.clone();
        let injected = failure.clone();
        let app = Router::new().fallback(move |request: Request| {
            let observed = observed.clone();
            let injected = injected.clone();
            async move {
                let (parts, body) = request.into_parts();
                let body = to_bytes(body, 4096).await.unwrap();
                let path = parts.uri.to_string();
                let method = parts.method.to_string();
                observed.lock().unwrap().push(Call {
                    method: method.clone(),
                    path: path.clone(),
                    headers: parts.headers,
                    body: body.to_vec(),
                });
                let reply = injected
                    .lock()
                    .unwrap()
                    .as_mut()
                    .filter(|failure| failure.path == path && failure.remaining > 0)
                    .map(|failure| {
                        failure.remaining -= 1;
                        failure.reply.clone()
                    });
                if let Some(reply) = reply {
                    return reply.response();
                }
                if path == BASE {
                    Reply::json(
                        201,
                        json!({"runId": run, "token": CAPABILITY,
                        "uploadPath": format!("{BASE}/{run}")}),
                    )
                    .response()
                } else if method == "DELETE" {
                    Response::builder().status(204).body(Body::empty()).unwrap()
                } else {
                    Reply::json(202, json!({"status": "accepted"})).response()
                }
            }
        });
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Self {
            origin,
            calls,
            failure,
            task,
        }
    }

    fn client(&self) -> ChunkUploadClient {
        ChunkUploadClient::for_test(&self.origin, ADMIN).unwrap()
    }

    fn fail(&self, path: String, reply: Reply, remaining: usize) {
        *self.failure.lock().unwrap() = Some(Failure {
            path,
            reply,
            remaining,
        });
    }

    fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }
}

impl Drop for Mock {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn assert_chunk(call: &Call, recording: &Recording, seq: usize) {
    assert_eq!(call.method, "PUT");
    assert_eq!(call.path, format!("{BASE}/{}/chunks/{seq}", recording.run));
    assert_eq!(
        call.headers["authorization"],
        format!("Bearer {CAPABILITY}")
    );
    assert_eq!(call.headers["content-type"], "audio/wav");
    assert_eq!(
        call.headers["x-capture-start-sample"],
        recording.chunks[seq].start_sample.to_string()
    );
    assert_eq!(call.headers["x-capture-sha256"], HASHES[seq]);
    assert_eq!(call.body, recording.bytes[seq]);
}

#[tokio::test]
async fn begins_before_audio_and_streams_chunks_before_explicit_completion() {
    let mut recording = Recording::new();
    let mock = Mock::start(recording.run).await;
    let client = mock.client();
    assert!(!recording.root.join(recording.run.to_string()).exists());
    let attempt = bounded(client.begin(recording.run))
        .await
        .expect("capture start must register without a final report or any WAV file");
    let calls = mock.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        (calls[0].method.as_str(), calls[0].path.as_str()),
        ("POST", BASE)
    );
    assert_eq!(calls[0].headers["authorization"], format!("Bearer {ADMIN}"));
    assert_eq!(
        serde_json::from_slice::<Value>(&calls[0].body).unwrap(),
        json!({"runId": recording.run})
    );

    let first = recording.add_chunk(&[0, 0, 255, 127]);
    bounded(client.put_chunk(&attempt, &first))
        .await
        .expect("a tiny closed chunk must upload while the final report does not exist");
    let calls = mock.calls();
    assert_eq!(
        calls.len(),
        2,
        "put_chunk must not implicitly post a manifest"
    );
    assert_chunk(&calls[1], &recording, 0);

    let second = recording.add_chunk(&[0, 128]);
    mock.fail(
        format!("{BASE}/{}/chunks/1", recording.run),
        Reply::json(503, json!({})),
        1,
    );
    bounded(client.put_chunk(&attempt, &second)).await.unwrap();
    let calls = mock.calls();
    assert_eq!(calls.len(), 4);
    assert_chunk(&calls[2], &recording, 1);
    assert_chunk(&calls[3], &recording, 1);
    assert!(!calls.iter().any(|call| call.path.ends_with("/complete")));

    let report = recording.report();
    bounded(client.complete(&attempt, &report)).await.unwrap();
    let calls = mock.calls();
    assert_eq!(calls.len(), 5);
    let complete = &calls[4];
    assert_eq!(complete.method, "POST");
    assert_eq!(complete.path, format!("{BASE}/{}/complete", recording.run));
    assert_eq!(
        complete.headers["authorization"],
        format!("Bearer {CAPABILITY}")
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&complete.body).unwrap(),
        json!({
            "version": 1, "runId": recording.run,
            "format": {"encoding": "pcm_s16le", "sampleRate": 16000, "channels": 1},
            "totalSamples": 3, "chunks": [
                {"seq": 0, "startSample": 0, "sampleCount": 2, "wavBytes": 48, "sha256": HASHES[0]},
                {"seq": 1, "startSample": 2, "sampleCount": 1, "wavBytes": 46, "sha256": HASHES[1]}
            ]
        })
    );
    assert!(calls[1..].iter().all(|call| !call
        .headers
        .values()
        .any(|value| value.to_str().unwrap_or("").contains(ADMIN))));
    recording.assert_retained();
}

#[tokio::test]
async fn receipts_require_order_acceptance_and_immutable_replays_before_full_completion() {
    let mut recording = Recording::new();
    let first = recording.add_chunk(&[0, 0, 255, 127]);
    let second = recording.add_chunk(&[0, 128]);
    let mock = Mock::start(recording.run).await;
    let client = mock.client();
    let attempt = bounded(client.begin(recording.run))
        .await
        .expect("begin valid capture");
    let report = recording.report();
    assert!(bounded(client.complete(&attempt, &report)).await.is_err());
    assert!(bounded(client.put_chunk(&attempt, &second)).await.is_err());
    assert_eq!(
        mock.calls().len(),
        1,
        "missing receipts and out-of-order chunks fail locally"
    );

    let mut bad_count = first.clone();
    bad_count.sample_count += 1;
    assert!(bounded(client.put_chunk(&attempt, &bad_count))
        .await
        .is_err());
    let mut damaged = recording.bytes[0].clone();
    damaged[0] ^= 1;
    std::fs::write(&first.path, &damaged).unwrap();
    assert!(bounded(client.put_chunk(&attempt, &first)).await.is_err());
    std::fs::write(&first.path, &recording.bytes[0]).unwrap();
    assert_eq!(
        mock.calls().len(),
        1,
        "invalid metadata and WAV must not be sent"
    );

    mock.fail(
        format!("{BASE}/{}/chunks/0", recording.run),
        Reply::json(202, json!({"status": "queued"})),
        1,
    );
    assert!(bounded(client.put_chunk(&attempt, &first)).await.is_err());
    let prefix = SegmentedRecordingReport {
        total_samples: 2,
        chunks: vec![first.clone()],
    };
    let count = mock.calls().len();
    assert!(bounded(client.complete(&attempt, &prefix)).await.is_err());
    assert_eq!(
        mock.calls().len(),
        count,
        "HTTP success without accepted status is not a receipt"
    );
    bounded(client.put_chunk(&attempt, &first)).await.unwrap();
    let before_duplicate = mock.calls().len();
    bounded(client.put_chunk(&attempt, &first))
        .await
        .expect("identical replay is idempotent when the server accepts it");
    let calls = mock.calls();
    assert!(calls.len() <= before_duplicate + 1);
    for call in &calls[before_duplicate..] {
        assert_chunk(call, &recording, 0);
    }

    let mut changed = recording.bytes[0].clone();
    changed[44] ^= 1;
    std::fs::write(&first.path, changed).unwrap();
    let count = mock.calls().len();
    assert!(bounded(client.put_chunk(&attempt, &first)).await.is_err());
    assert!(bounded(client.complete(&attempt, &prefix)).await.is_err());
    assert_eq!(
        mock.calls().len(),
        count,
        "accepted checksum cannot be replaced by changed audio"
    );
    std::fs::write(&first.path, &recording.bytes[0]).unwrap();
    assert!(bounded(client.complete(&attempt, &report)).await.is_err());
    assert_eq!(
        mock.calls().len(),
        count,
        "the unaccepted final chunk prevents completion"
    );

    let mut gap = second.clone();
    gap.start_sample += 1;
    assert!(bounded(client.put_chunk(&attempt, &gap)).await.is_err());
    assert_eq!(mock.calls().len(), count);
    bounded(client.put_chunk(&attempt, &second)).await.unwrap();
    for case in ["empty", "missing", "order", "total", "conflict"] {
        let mut invalid = report.clone();
        match case {
            "empty" => {
                invalid.chunks.clear();
                invalid.total_samples = 0;
            }
            "missing" => {
                invalid.chunks.pop();
                invalid.total_samples = 2;
            }
            "order" => invalid.chunks.reverse(),
            "total" => invalid.total_samples += 1,
            "conflict" => invalid.chunks[1].sample_count += 1,
            _ => unreachable!(),
        }
        let count = mock.calls().len();
        assert!(
            bounded(client.complete(&attempt, &invalid)).await.is_err(),
            "accepted {case} report"
        );
        assert_eq!(
            mock.calls().len(),
            count,
            "{case} report must fail before manifest POST"
        );
    }
    bounded(client.complete(&attempt, &report)).await.unwrap();
    assert_eq!(
        mock.calls()
            .iter()
            .filter(|call| call.path.ends_with("/complete"))
            .count(),
        1
    );
    recording.assert_retained();
}

#[tokio::test]
async fn revoke_requires_exact_delete_204_and_fences_locally_even_when_remote_revoke_fails() {
    for status in [204, 200, 503] {
        let mut recording = Recording::new();
        let chunk = recording.add_chunk(&[0, 0, 255, 127]);
        let report = recording.report();
        let mock = Mock::start(recording.run).await;
        let client = mock.client();
        let attempt = bounded(client.begin(recording.run))
            .await
            .expect("begin valid capture");
        bounded(client.put_chunk(&attempt, &chunk)).await.unwrap();
        let path = format!("{BASE}/{}", recording.run);
        if status != 204 {
            mock.fail(
                path.clone(),
                Reply::json(status, json!({"status": "accepted"})),
                usize::MAX,
            );
        }
        let result = bounded(client.revoke(&attempt)).await;
        assert_eq!(
            result.is_ok(),
            status == 204,
            "only 204 confirms remote revocation"
        );
        let calls = mock.calls();
        assert!(
            (3..=5).contains(&calls.len()),
            "DELETE retries must be bounded"
        );
        for call in &calls[2..] {
            assert_eq!(call.method, "DELETE");
            assert_eq!(call.path, path);
            assert_eq!(
                call.headers["authorization"],
                format!("Bearer {CAPABILITY}")
            );
            assert!(call.body.is_empty());
        }
        assert!(bounded(client.put_chunk(&attempt, &chunk)).await.is_err());
        assert!(bounded(client.complete(&attempt, &report)).await.is_err());
        assert_eq!(
            mock.calls().len(),
            calls.len(),
            "revocation fences upload locally even on remote failure"
        );
        if status != 204 {
            *mock.failure.lock().unwrap() = None;
            bounded(client.revoke(&attempt))
                .await
                .expect("remote DELETE can be retried on a locally fenced attempt");
            let calls = mock.calls();
            assert_eq!(calls.last().unwrap().method, "DELETE");
            assert_eq!(calls.last().unwrap().path, path);
            assert!(bounded(client.complete(&attempt, &report)).await.is_err());
            assert!(bounded(client.put_chunk(&attempt, &chunk)).await.is_err());
            assert_eq!(
                mock.calls().len(),
                calls.len(),
                "successful retry must not reopen the attempt"
            );
        }
        recording.assert_retained();
    }
}

#[tokio::test]
async fn attempt_binding_and_registration_guards_never_forward_capabilities_or_follow_redirects() {
    let mut recording = Recording::new();
    let chunk = recording.add_chunk(&[0, 0, 255, 127]);
    let report = recording.report();
    let mock = Mock::start(recording.run).await;
    let other = Mock::start(recording.run).await;
    let client = mock.client();
    let attempt = bounded(client.begin(recording.run))
        .await
        .expect("begin valid capture");
    for wrong_client in [mock.client(), other.client()] {
        assert!(bounded(wrong_client.put_chunk(&attempt, &chunk))
            .await
            .is_err());
        assert!(bounded(wrong_client.complete(&attempt, &report))
            .await
            .is_err());
        assert!(bounded(wrong_client.revoke(&attempt)).await.is_err());
        assert_eq!(
            mock.calls().len(),
            1,
            "attempt belongs to its creating client, including at the same origin"
        );
        assert!(other.calls().is_empty());
    }
    bounded(client.put_chunk(&attempt, &chunk)).await.unwrap();
    bounded(client.complete(&attempt, &report)).await.unwrap();

    let canonical = format!("{BASE}/{}", recording.run);
    for reply in [
        Reply::json(
            201,
            json!({"token": CAPABILITY, "uploadPath": format!("{}{canonical}", other.origin)}),
        ),
        Reply::json(
            201,
            json!({"token": CAPABILITY, "uploadPath": format!("//{}{canonical}", other.origin.trim_start_matches("http://"))}),
        ),
        Reply::json(
            201,
            json!({"token": CAPABILITY, "uploadPath": format!("{BASE}/{}", Uuid::new_v4())}),
        ),
        Reply::json(
            201,
            json!({"token": "not-a-capability", "uploadPath": canonical}),
        ),
        Reply::json(
            201,
            json!({"token": CAPABILITY.to_uppercase(), "uploadPath": canonical}),
        ),
        Reply::redirect(format!("{}/redirected", other.origin)),
    ] {
        mock.fail(BASE.into(), reply, usize::MAX);
        let before = mock.calls().len();
        assert!(bounded(client.begin(recording.run)).await.is_err());
        let calls = mock.calls();
        assert!((1..=3).contains(&(calls.len() - before)));
        assert!(calls[before..]
            .iter()
            .all(|call| call.method == "POST" && call.path == BASE));
        assert!(
            other.calls().is_empty(),
            "registration cannot select a provider URL or redirect destination"
        );
    }
    *mock.failure.lock().unwrap() = None;
    let attempt = bounded(client.begin(recording.run)).await.unwrap();
    mock.fail(
        format!("{canonical}/chunks/0"),
        Reply::redirect(format!("{}/redirected", other.origin)),
        1,
    );
    assert!(bounded(client.put_chunk(&attempt, &chunk)).await.is_err());
    let count = mock.calls().len();
    assert!(bounded(client.complete(&attempt, &report)).await.is_err());
    assert_eq!(
        mock.calls().len(),
        count,
        "redirected PUT does not earn an accepted receipt"
    );
    bounded(client.put_chunk(&attempt, &chunk)).await.unwrap();
    mock.fail(
        format!("{canonical}/complete"),
        Reply::redirect(format!("{}/redirected", other.origin)),
        1,
    );
    assert!(bounded(client.complete(&attempt, &report)).await.is_err());
    assert!(
        other.calls().is_empty(),
        "capability-bearing requests must not follow redirects"
    );
    recording.assert_retained();
}
