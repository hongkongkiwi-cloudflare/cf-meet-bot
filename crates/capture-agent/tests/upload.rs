#[path = "../src/upload.rs"]
mod upload;

use std::{io::Cursor, path::PathBuf};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use upload::UploadClient;
use uuid::Uuid;

fn token() -> String {
    Uuid::new_v4().to_string()
}
fn temporary() -> PathBuf {
    std::env::temp_dir().join(format!("capture-upload-test-{}", Uuid::new_v4()))
}

#[test]
fn production_upload_requires_safe_https_origin_and_private_credential() {
    let secret = token();
    assert!(UploadClient::new("https://ingestion.example", &secret).is_ok());
    for base in [
        "http://ingestion.example",
        "https://localhost",
        "https://127.0.0.1",
        "https://user:pass@ingestion.example",
        "https://ingestion.example/other",
        "https://ingestion.example?key=value",
        "https://ingestion.example/#fragment",
        "https://ingestion.example:444",
    ] {
        assert!(UploadClient::new(base, &secret).is_err(), "{base}");
    }
    assert!(UploadClient::new("https://ingestion.example", "").is_err());
    assert!(UploadClient::new("https://ingestion.example", "short").is_err());
}

#[tokio::test]
async fn finalized_wav_registers_then_uploads_only_to_same_run_path() {
    let directory = temporary();
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("recording.wav");
    capture_agent::recording::record_pcm(
        Cursor::new(vec![1u8, 2, 3, 4]),
        &path,
        CancellationToken::new(),
        100,
    )
    .await
    .unwrap();
    let wav = std::fs::read(&path).unwrap();
    let run = Uuid::new_v4();
    let admin = token();
    let capability = token();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let expected_admin = admin.clone();
    let task = tokio::spawn(async move {
        for stage in 0..2 {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            let header_end = loop {
                let mut byte = [0u8; 1];
                stream.read_exact(&mut byte).await.unwrap();
                raw.push(byte[0]);
                assert!(raw.len() < 8192);
                if raw.ends_with(b"\r\n\r\n") {
                    break raw.len();
                }
            };
            let headers = String::from_utf8(raw[..header_end].to_vec()).unwrap();
            let lower = headers.to_lowercase();
            let length = lower
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "))
                .unwrap()
                .parse::<usize>()
                .unwrap();
            let mut body = vec![0u8; length];
            stream.read_exact(&mut body).await.unwrap();
            if stage == 0 {
                assert!(headers.starts_with("POST /internal/capture-attempts HTTP/1.1"));
                assert!(lower.contains(&format!("authorization: bearer {}", expected_admin)));
                let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(value, serde_json::json!({"runId": run.to_string()}));
                let response = serde_json::json!({"token":capability,"uploadPath":format!("/internal/capture-attempts/{run}/audio")}).to_string();
                stream.write_all(format!("HTTP/1.1 201 Created\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}", response.len(), response).as_bytes()).await.unwrap();
            } else {
                assert!(headers.starts_with(&format!(
                    "PUT /internal/capture-attempts/{run}/audio HTTP/1.1"
                )));
                assert!(lower.contains(&format!("authorization: bearer {}", capability)));
                assert!(!lower.contains(&expected_admin));
                assert!(lower.contains("content-type: audio/wav"));
                assert_eq!(body, wav);
                let response = "{\"status\":\"accepted\"}";
                stream.write_all(format!("HTTP/1.1 202 Accepted\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}", response.len(), response).as_bytes()).await.unwrap();
            }
        }
    });
    let client = UploadClient::for_test(&base, &admin).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), client.upload(run, &path))
        .await
        .unwrap()
        .unwrap();
    task.await.unwrap();
    std::fs::remove_dir_all(directory).unwrap();
}

#[tokio::test]
async fn missing_invalid_and_symlink_audio_never_reaches_network() {
    let directory = temporary();
    std::fs::create_dir(&directory).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let client = UploadClient::for_test(&base, &token()).unwrap();
    assert!(client
        .upload(Uuid::new_v4(), &directory.join("missing.wav"))
        .await
        .is_err());
    let bad = directory.join("bad.wav");
    std::fs::write(&bad, b"not a finalized wav").unwrap();
    assert!(client.upload(Uuid::new_v4(), &bad).await.is_err());
    let valid = directory.join("valid.wav");
    capture_agent::recording::record_pcm(
        Cursor::new(vec![1u8, 2]),
        &valid,
        CancellationToken::new(),
        100,
    )
    .await
    .unwrap();
    let link = directory.join("link.wav");
    std::os::unix::fs::symlink(&valid, &link).unwrap();
    assert!(client.upload(Uuid::new_v4(), &link).await.is_err());
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(50), listener.accept())
            .await
            .is_err()
    );
    std::fs::remove_dir_all(directory).unwrap();
}
