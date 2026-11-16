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
    os::unix::fs::{symlink, DirBuilderExt},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;

const BASE: &str = "/internal/chunked-capture-attempts";
const ADMIN: &str = "local-test-admin-credential-00000000";
const CAPABILITY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const MAX_WAV_BYTES: u64 = 20 * 1024 * 1024;
// Independently computed with Python hashlib over the complete WAV, including its header.
const HASHES: [&str; 2] = [
    "86d66e131692f31711dd84178d4e7b89bba4f6c7d0eae4ed66428b2a5c8718cd",
    "82fd262100e9c2d34ba3bc7d2678fb540497607ae800dcf7f7513a7b761aab9c",
];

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
    report: SegmentedRecordingReport,
    bytes: Vec<Vec<u8>>,
}

impl Recording {
    fn new() -> Self {
        let run = Uuid::new_v4();
        let root =
            std::env::temp_dir().join(format!("capture-chunk-upload-test-{}", Uuid::new_v4()));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&root)
            .unwrap();
        let root = std::fs::canonicalize(root).unwrap();
        let directory = root.join(run.to_string());
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory)
            .unwrap();
        let bytes = vec![wav(&[0, 0, 255, 127]), wav(&[0, 128])];
        let mut start = 0;
        let chunks = bytes
            .iter()
            .enumerate()
            .map(|(seq, bytes)| {
                let path = directory.join(format!("{seq}.wav"));
                std::fs::write(&path, bytes).unwrap();
                let chunk = RecordedChunk {
                    seq: seq as u32,
                    start_sample: start,
                    sample_count: (bytes.len() as u64 - 44) / 2,
                    wav_bytes: bytes.len() as u64,
                    path,
                };
                start += chunk.sample_count;
                chunk
            })
            .collect();
        Self {
            root,
            run,
            report: SegmentedRecordingReport {
                total_samples: start,
                chunks,
            },
            bytes,
        }
    }

    fn assert_retained(&self) {
        let directory = self.root.join(self.run.to_string());
        assert!(
            directory.is_dir(),
            "the uploader must retain the run directory"
        );
        for (seq, bytes) in self.bytes.iter().enumerate() {
            assert_eq!(
                std::fs::read(directory.join(format!("{seq}.wav"))).unwrap(),
                *bytes,
                "upload must not delete or rewrite local WAVs"
            );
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
enum Reply {
    Raw(u16, String),
    Redirect,
    Disconnect,
}

impl Reply {
    fn json(status: u16, value: Value) -> Self {
        Self::Raw(status, value.to_string())
    }

    fn response(self) -> Response<Body> {
        match self {
            Self::Raw(status, body) => Response::builder()
                .status(status)
                .header("content-type", "application/json")
                .body(Body::from(body))
                .unwrap(),
            Self::Redirect => Response::builder()
                .status(307)
                .header("location", "/redirected")
                .body(Body::empty())
                .unwrap(),
            Self::Disconnect => Response::builder()
                .status(201)
                .body(Body::from_stream(futures_util::stream::once(async {
                    Err::<String, _>(std::io::Error::other("injected disconnect"))
                })))
                .unwrap(),
        }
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
                let body = to_bytes(body, MAX_WAV_BYTES as usize + 1).await.unwrap();
                let path = parts.uri.to_string();
                observed.lock().unwrap().push(Call {
                    method: parts.method.to_string(),
                    path: path.clone(),
                    headers: parts.headers,
                    body: body.to_vec(),
                });
                let reply = {
                    let mut failure = injected.lock().unwrap();
                    failure
                        .as_mut()
                        .filter(|failure| failure.path == path && failure.remaining > 0)
                        .map(|failure| {
                            failure.remaining -= 1;
                            failure.reply.clone()
                        })
                };
                if let Some(reply) = reply {
                    return reply.response();
                }
                if path == BASE {
                    Reply::json(
                        201,
                        json!({"runId": run, "token": CAPABILITY,
                        "uploadPath": format!("{BASE}/{run}"), "expiresAt": 4_000_000_000u64}),
                    )
                    .response()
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

    fn fail(&self, path: String, reply: Reply, remaining: usize) {
        *self.failure.lock().unwrap() = Some(Failure {
            path,
            reply,
            remaining,
        });
    }

    fn client(&self) -> ChunkUploadClient {
        ChunkUploadClient::for_test(&self.origin, ADMIN).unwrap()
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

async fn upload(mock: &Mock, recording: &Recording) -> Result<(), upload::UploadError> {
    tokio::time::timeout(
        Duration::from_secs(12),
        mock.client().upload(recording.run, &recording.report),
    )
    .await
    .expect("a local upload must finish within its bounded retries")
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
        recording.report.chunks[seq].start_sample.to_string()
    );
    assert_eq!(call.headers["x-capture-sha256"], HASHES[seq]);
    assert_eq!(call.body, recording.bytes[seq]);
}

fn expected_manifest(recording: &Recording) -> Value {
    json!({
        "version": 1, "runId": recording.run,
        "format": {"encoding": "pcm_s16le", "sampleRate": 16000, "channels": 1},
        "totalSamples": 3,
        "chunks": [
            {"seq": 0, "startSample": 0, "sampleCount": 2, "wavBytes": 48, "sha256": HASHES[0]},
            {"seq": 1, "startSample": 2, "sampleCount": 1, "wavBytes": 46, "sha256": HASHES[1]},
        ],
    })
}

#[test]
fn production_constructor_preserves_strict_origins_and_credentials() {
    assert!(
        ChunkUploadClient::new("https://ingestion.example", ADMIN).is_ok(),
        "the chunk uploader must accept a valid production origin"
    );
    for origin in [
        "http://ingestion.example",
        "https://localhost",
        "https://sub.localhost",
        "https://127.0.0.1",
        "https://[::1]",
        "https://192.0.2.1",
        "https://2130706433",
        "https://0x7f000001",
        "https://user:password@ingestion.example",
        "https://ingestion.example/path",
        "https://ingestion.example?query=value",
        "https://ingestion.example/#fragment",
        "https://ingestion.example:444",
    ] {
        assert!(
            ChunkUploadClient::new(origin, ADMIN).is_err(),
            "accepted unsafe origin {origin}"
        );
    }
    for credential in [
        String::new(),
        "short".into(),
        "a".repeat(4097),
        format!("{}\n", "a".repeat(32)),
    ] {
        assert!(ChunkUploadClient::new("https://ingestion.example", &credential).is_err());
    }
}

#[tokio::test]
async fn two_chunks_register_upload_in_order_and_complete_with_exact_manifest() {
    let recording = Recording::new();
    let mock = Mock::start(recording.run).await;
    upload(&mock, &recording)
        .await
        .expect("valid segmented audio must be uploaded and completed");
    let calls = mock.calls();
    assert_eq!(calls.len(), 4);
    assert_eq!(
        (calls[0].method.as_str(), calls[0].path.as_str()),
        ("POST", BASE)
    );
    assert_eq!(calls[0].headers["authorization"], format!("Bearer {ADMIN}"));
    assert_eq!(
        serde_json::from_slice::<Value>(&calls[0].body).unwrap(),
        json!({"runId": recording.run})
    );
    assert_chunk(&calls[1], &recording, 0);
    assert_chunk(&calls[2], &recording, 1);
    assert_eq!(calls[3].method, "POST");
    assert_eq!(calls[3].path, format!("{BASE}/{}/complete", recording.run));
    assert_eq!(
        calls[3].headers["authorization"],
        format!("Bearer {CAPABILITY}")
    );
    assert!(calls[3].headers["content-type"]
        .to_str()
        .unwrap()
        .starts_with("application/json"));
    assert_eq!(
        serde_json::from_slice::<Value>(&calls[3].body).unwrap(),
        expected_manifest(&recording)
    );
    for call in &calls[1..] {
        assert!(
            !call
                .headers
                .values()
                .any(|value| value.to_str().unwrap_or("").contains(ADMIN)),
            "the admin credential belongs only on registration"
        );
    }
    recording.assert_retained();
}

#[tokio::test]
async fn invalid_wav_and_report_metadata_are_rejected_before_any_network() {
    let mock = Mock::start(Uuid::new_v4()).await;
    for case in [
        "riff",
        "riff-length",
        "format",
        "channels",
        "rate",
        "byte-rate",
        "alignment",
        "bits",
        "data-length",
        "odd-pcm",
        "header-only",
        "missing",
        "oversize",
        "seq",
        "offset",
        "count",
        "wav-bytes",
        "total",
        "duration",
        "overflow",
        "empty",
        "nineteen-chunks",
    ] {
        let mut recording = Recording::new();
        let second = recording.report.chunks[1].path.clone();
        match case {
            "riff" | "riff-length" | "format" | "channels" | "rate" | "byte-rate" | "alignment"
            | "bits" | "data-length" => {
                let offset = match case {
                    "riff" => 0,
                    "riff-length" => 4,
                    "format" => 20,
                    "channels" => 22,
                    "rate" => 24,
                    "byte-rate" => 28,
                    "alignment" => 32,
                    "bits" => 34,
                    _ => 40,
                };
                recording.bytes[1][offset] ^= 1;
                std::fs::write(&second, &recording.bytes[1]).unwrap();
            }
            "odd-pcm" | "header-only" => {
                recording.bytes[1] = wav(if case == "odd-pcm" { &[1] } else { &[] });
                std::fs::write(&second, &recording.bytes[1]).unwrap();
                recording.report.chunks[1].wav_bytes = recording.bytes[1].len() as u64;
            }
            "missing" => {
                std::fs::remove_file(&second).unwrap();
            }
            "oversize" => {
                std::fs::OpenOptions::new()
                    .write(true)
                    .open(&second)
                    .unwrap()
                    .set_len(MAX_WAV_BYTES + 2)
                    .unwrap();
                recording.report.chunks[1].wav_bytes = MAX_WAV_BYTES + 2;
                recording.report.chunks[1].sample_count = (MAX_WAV_BYTES + 2 - 44) / 2;
                recording.report.total_samples = 2 + recording.report.chunks[1].sample_count;
            }
            "seq" => recording.report.chunks[1].seq = 2,
            "offset" => recording.report.chunks[1].start_sample = 3,
            "count" => recording.report.chunks[1].sample_count = 2,
            "wav-bytes" => recording.report.chunks[1].wav_bytes = 48,
            "total" => recording.report.total_samples = 4,
            "duration" => recording.report.total_samples = 172_800_001,
            "overflow" => recording.report.chunks[1].sample_count = u64::MAX,
            "empty" => {
                recording.report.chunks.clear();
                recording.report.total_samples = 0;
            }
            "nineteen-chunks" => {
                let directory = second.parent().unwrap();
                for seq in 2..19 {
                    let path = directory.join(format!("{seq}.wav"));
                    std::fs::write(&path, &recording.bytes[1]).unwrap();
                    recording.report.chunks.push(RecordedChunk {
                        seq,
                        start_sample: seq as u64 + 1,
                        sample_count: 1,
                        wav_bytes: 46,
                        path,
                    });
                }
                recording.report.total_samples = 20;
            }
            _ => unreachable!(),
        }
        assert!(
            upload(&mock, &recording).await.is_err(),
            "accepted invalid {case}"
        );
        assert!(
            mock.calls().is_empty(),
            "{case} must fail before registration, including when only the last chunk is invalid"
        );
        assert!(recording.root.join(recording.run.to_string()).is_dir());
        assert_eq!(
            std::fs::read(
                recording
                    .report
                    .chunks
                    .first()
                    .map(|chunk| chunk.path.clone())
                    .unwrap_or_else(|| recording
                        .root
                        .join(recording.run.to_string())
                        .join("0.wav"))
            )
            .unwrap(),
            recording.bytes[0]
        );
        if !matches!(case, "missing" | "oversize") {
            recording.assert_retained();
        }
        if case == "oversize" {
            assert_eq!(std::fs::metadata(&second).unwrap().len(), MAX_WAV_BYTES + 2);
        }
    }
}

#[tokio::test]
async fn paths_must_be_immediate_regular_children_of_the_real_run_directory() {
    let mock = Mock::start(Uuid::new_v4()).await;
    for case in [
        "other-parent",
        "file-symlink",
        "directory-symlink",
        "dotdot",
        "directory",
        "wrong-run",
    ] {
        let mut recording = Recording::new();
        let original = recording.report.chunks[1].path.clone();
        match case {
            "other-parent" => {
                let outside = recording.root.join("outside.wav");
                std::fs::write(&outside, &recording.bytes[1]).unwrap();
                recording.report.chunks[1].path = outside;
            }
            "file-symlink" => {
                let alias = original.with_file_name("alias.wav");
                symlink(&original, &alias).unwrap();
                recording.report.chunks[1].path = alias;
            }
            "directory-symlink" => {
                let alias = recording.root.join("alias");
                symlink(original.parent().unwrap(), &alias).unwrap();
                for chunk in &mut recording.report.chunks {
                    chunk.path = alias.join(chunk.path.file_name().unwrap());
                }
            }
            "dotdot" => {
                recording.report.chunks[1].path = original
                    .parent()
                    .unwrap()
                    .join("..")
                    .join(recording.run.to_string())
                    .join("1.wav");
            }
            "directory" => {
                recording.report.chunks[1].path = original.parent().unwrap().to_path_buf()
            }
            "wrong-run" => {
                let other = recording.root.join(Uuid::new_v4().to_string());
                std::fs::rename(original.parent().unwrap(), &other).unwrap();
                for chunk in &mut recording.report.chunks {
                    chunk.path = other.join(chunk.path.file_name().unwrap());
                }
            }
            _ => unreachable!(),
        }
        assert!(upload(&mock, &recording).await.is_err(), "accepted {case}");
        assert!(
            mock.calls().is_empty(),
            "{case} must fail before any credential is sent"
        );
        if case != "wrong-run" {
            recording.assert_retained();
        } else {
            for (chunk, bytes) in recording.report.chunks.iter().zip(&recording.bytes) {
                assert_eq!(std::fs::read(&chunk.path).unwrap(), *bytes);
            }
        }
    }
}

#[tokio::test]
async fn registration_never_authorizes_injected_paths_tokens_or_redirects() {
    let recording = Recording::new();
    let mock = Mock::start(recording.run).await;
    let canonical = format!("{BASE}/{}", recording.run);
    let invalid = [
        Reply::json(
            201,
            json!({"token": CAPABILITY, "uploadPath": format!("{}{canonical}", mock.origin)}),
        ),
        Reply::json(
            201,
            json!({"token": CAPABILITY, "uploadPath": format!("//{}{}", mock.origin.trim_start_matches("http://"), canonical)}),
        ),
        Reply::json(
            201,
            json!({"token": CAPABILITY, "uploadPath": format!("{BASE}/{}", Uuid::new_v4())}),
        ),
        Reply::json(
            201,
            json!({"token": CAPABILITY, "uploadPath": format!("{canonical}?extra=1")}),
        ),
        Reply::json(
            201,
            json!({"token": "not-a-sha256-capability", "uploadPath": canonical}),
        ),
        Reply::json(
            201,
            json!({"token": CAPABILITY.to_uppercase(), "uploadPath": canonical}),
        ),
        Reply::Raw(201, "x".repeat(8193)),
        Reply::Redirect,
    ];
    for (index, reply) in invalid.into_iter().enumerate() {
        mock.calls.lock().unwrap().clear();
        mock.fail(BASE.into(), reply, usize::MAX);
        assert!(
            upload(&mock, &recording).await.is_err(),
            "accepted invalid registration {index}"
        );
        let calls = mock.calls();
        assert!(
            !calls.is_empty(),
            "valid local audio must reach registration"
        );
        assert!(calls.len() <= 3, "registration retries must be bounded");
        assert!(
            calls
                .iter()
                .all(|call| call.method == "POST" && call.path == BASE),
            "an untrusted registration must never select an upload or redirect target"
        );
        recording.assert_retained();
    }
}

#[tokio::test]
async fn nonaccepted_chunks_never_complete_and_completion_requires_explicit_acceptance() {
    let recording = Recording::new();
    let mock = Mock::start(recording.run).await;
    for (stage, reply) in [
        ("chunks/1", Reply::json(202, json!({"accepted": false}))),
        ("chunks/1", Reply::json(202, json!({"status": "queued"}))),
        ("chunks/1", Reply::Raw(200, "<html>ok</html>".into())),
        (
            "chunks/1",
            Reply::Raw(500, "private upstream response".into()),
        ),
        ("chunks/1", Reply::Redirect),
        ("complete", Reply::json(202, json!({"accepted": false}))),
        ("complete", Reply::Raw(204, String::new())),
    ] {
        mock.calls.lock().unwrap().clear();
        let failed_path = format!("{BASE}/{}/{stage}", recording.run);
        mock.fail(failed_path.clone(), reply, usize::MAX);
        let error = upload(&mock, &recording)
            .await
            .expect_err("HTTP success alone is not ingestion acceptance");
        let calls = mock.calls();
        let failures = calls.iter().filter(|call| call.path == failed_path).count();
        assert!(
            (1..=3).contains(&failures),
            "must attempt the failed request, at most three times"
        );
        assert!(
            calls.iter().all(|call| call.path != "/redirected"),
            "redirects must not be followed"
        );
        if stage == "chunks/1" {
            assert!(
                !calls.iter().any(|call| call.path.ends_with("/complete")),
                "a manifest cannot complete while any chunk lacks acceptance"
            );
        }
        assert!(!format!("{error:?} {error}").contains("private upstream response"));
        assert!(!format!("{error:?} {error}").contains(ADMIN));
        assert!(!format!("{error:?} {error}").contains(CAPABILITY));
        recording.assert_retained();
    }
}

#[tokio::test]
async fn transient_chunk_failure_retries_identical_bytes_and_only_then_completes() {
    let recording = Recording::new();
    let mock = Mock::start(recording.run).await;
    let failed = format!("{BASE}/{}/chunks/1", recording.run);
    mock.fail(failed.clone(), Reply::Raw(503, String::new()), 1);
    upload(&mock, &recording)
        .await
        .expect("one transient failure must be retried");
    let calls = mock.calls();
    let retried: Vec<_> = calls.iter().filter(|call| call.path == failed).collect();
    assert_eq!(retried.len(), 2);
    for call in retried {
        assert_chunk(call, &recording, 1);
    }
    let complete: Vec<_> = calls
        .iter()
        .enumerate()
        .filter(|(_, call)| call.path.ends_with("/complete"))
        .collect();
    assert_eq!(complete.len(), 1);
    assert!(calls
        .iter()
        .enumerate()
        .filter(|(_, call)| call.path == failed)
        .all(|(index, _)| index < complete[0].0));
    assert_eq!(
        serde_json::from_slice::<Value>(&complete[0].1.body).unwrap(),
        expected_manifest(&recording)
    );
    recording.assert_retained();
}

#[tokio::test]
async fn registration_transport_failure_is_retried_without_losing_local_audio() {
    let recording = Recording::new();
    let mock = Mock::start(recording.run).await;
    mock.fail(BASE.into(), Reply::Disconnect, 1);
    upload(&mock, &recording)
        .await
        .expect("a transient connection failure must be retried");
    let calls = mock.calls();
    let registrations: Vec<_> = calls.iter().filter(|call| call.path == BASE).collect();
    assert_eq!(registrations.len(), 2);
    assert_eq!(registrations[0].body, registrations[1].body);
    assert_eq!(
        registrations[0].headers["authorization"],
        registrations[1].headers["authorization"]
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call.path.ends_with("/complete"))
            .count(),
        1
    );
    recording.assert_retained();
}
