use reqwest::{header, redirect::Policy, Client, Response, StatusCode, Url};
use serde::Deserialize;
use std::{fmt, path::Path, time::Duration};
use tokio::io::AsyncReadExt;
use uuid::Uuid;

const MAX_WAV_BYTES: u64 = 20 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 8192;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(300);

pub struct UploadClient {
    client: Client,
    origin: Url,
    admin: header::HeaderValue,
}

#[derive(Debug)]
pub struct UploadError;

impl fmt::Display for UploadError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("recording upload failed")
    }
}
impl std::error::Error for UploadError {}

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

impl UploadClient {
    pub fn new(base_url: &str, admin_token: &str) -> Result<Self, UploadError> {
        Self::build(base_url, admin_token, false)
    }

    #[cfg(test)]
    pub(crate) fn for_test(base_url: &str, admin_token: &str) -> Result<Self, UploadError> {
        Self::build(base_url, admin_token, true)
    }

    fn build(base_url: &str, admin_token: &str, test_loopback: bool) -> Result<Self, UploadError> {
        let origin = Url::parse(base_url).map_err(|_| UploadError)?;
        let host = origin.host_str().ok_or(UploadError)?;
        let loopback = host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|address| address.is_loopback());
        let production_host = !loopback
            && !host.ends_with(".localhost")
            && host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_err();
        if !origin.username().is_empty()
            || origin.password().is_some()
            || origin.path() != "/"
            || origin.query().is_some()
            || origin.fragment().is_some()
            || !(origin.scheme() == "https"
                && production_host
                && origin.port_or_known_default() == Some(443)
                || test_loopback && origin.scheme() == "http" && loopback)
            || admin_token.len() < 32
            || admin_token.len() > 4096
        {
            return Err(UploadError);
        }
        let admin = bearer(admin_token)?;
        let client = Client::builder()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(REQUEST_TIMEOUT)
            .no_proxy()
            .build()
            .map_err(|_| UploadError)?;
        Ok(Self {
            client,
            origin,
            admin,
        })
    }

    pub async fn upload(&self, run_id: Uuid, wav_path: &Path) -> Result<(), UploadError> {
        tokio::time::timeout(UPLOAD_TIMEOUT, async {
            let wav = read_wav(wav_path).await?;
            for attempt in 0..3 {
                if self.attempt(run_id, &wav).await.is_ok() {
                    return Ok(());
                }
                if attempt < 2 {
                    tokio::time::sleep(Duration::from_secs(1 << attempt)).await;
                }
            }
            Err(UploadError)
        })
        .await
        .map_err(|_| UploadError)?
    }

    async fn attempt(&self, run_id: Uuid, wav: &[u8]) -> Result<(), UploadError> {
        let register_url = self
            .origin
            .join("/internal/capture-attempts")
            .map_err(|_| UploadError)?;
        let response = self
            .client
            .post(register_url)
            .header(header::AUTHORIZATION, self.admin.clone())
            .json(&serde_json::json!({"runId": run_id}))
            .send()
            .await
            .map_err(|_| UploadError)?;
        if !matches!(
            response.status(),
            StatusCode::OK | StatusCode::CREATED | StatusCode::ACCEPTED
        ) {
            return Err(UploadError);
        }
        let registration: Registration =
            serde_json::from_slice(&bounded_body(response).await?).map_err(|_| UploadError)?;
        let expected = format!("/internal/capture-attempts/{run_id}/audio");
        if registration.upload_path != expected {
            return Err(UploadError);
        }
        // Only the locally constructed path is joined, never a server-provided URL.
        let upload_url = self.origin.join(&expected).map_err(|_| UploadError)?;
        let response = self
            .client
            .put(upload_url)
            .header(header::AUTHORIZATION, bearer(&registration.token)?)
            .header(header::CONTENT_TYPE, "audio/wav")
            .body(wav.to_vec())
            .send()
            .await
            .map_err(|_| UploadError)?;
        if !matches!(response.status(), StatusCode::OK | StatusCode::ACCEPTED) {
            return Err(UploadError);
        }
        let acceptance: Acceptance =
            serde_json::from_slice(&bounded_body(response).await?).map_err(|_| UploadError)?;
        if acceptance.status != "accepted" {
            return Err(UploadError);
        }
        Ok(())
    }
}

fn bearer(token: &str) -> Result<header::HeaderValue, UploadError> {
    if token.is_empty() || token.len() > 4096 || !token.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(UploadError);
    }
    let mut value =
        header::HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| UploadError)?;
    value.set_sensitive(true);
    Ok(value)
}

async fn bounded_body(mut response: Response) -> Result<Vec<u8>, UploadError> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_RESPONSE_BYTES as u64)
    {
        return Err(UploadError);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| UploadError)? {
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err(UploadError);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn read_wav(path: &Path) -> Result<Vec<u8>, UploadError> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| UploadError)?;
    let metadata = file.metadata().map_err(|_| UploadError)?;
    if !metadata.is_file() || !(46..=MAX_WAV_BYTES).contains(&metadata.len()) {
        return Err(UploadError);
    }
    let mut wav = Vec::with_capacity(metadata.len() as usize);
    tokio::fs::File::from_std(file)
        .take(MAX_WAV_BYTES + 1)
        .read_to_end(&mut wav)
        .await
        .map_err(|_| UploadError)?;
    if !(46..=MAX_WAV_BYTES as usize).contains(&wav.len()) {
        return Err(UploadError);
    }
    let pcm = wav.len() - 44;
    if !pcm.is_multiple_of(2)
        || &wav[..4] != b"RIFF"
        || wav[4..8] != (wav.len() as u32 - 8).to_le_bytes()
        || &wav[8..40] != b"WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data"
        || wav[40..44] != (pcm as u32).to_le_bytes()
    {
        return Err(UploadError);
    }
    Ok(wav)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, extract::Request, response::Response as HttpResponse, Router};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    #[test]
    fn alternate_ip_spellings_are_canonicalized_and_rejected() {
        for host in [
            "2130706433",
            "0x7f000001",
            "0177.0.0.1",
            "127.1",
            "127.0.0.1.",
        ] {
            let base = format!("https://{host}");
            let parsed = Url::parse(&base).unwrap();
            assert_eq!(parsed.host_str(), Some("127.0.0.1"));
            assert!(UploadClient::new(&base, &"a".repeat(32)).is_err());
        }
    }

    async fn rejecting_server(
        register: (u16, String),
        audio: (u16, String),
    ) -> (UploadClient, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = UploadClient::for_test(
            &format!("http://{}", listener.local_addr().unwrap()),
            &"a".repeat(32),
        )
        .unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let app = Router::new().fallback(move |request: Request| {
            let counter = counter.clone();
            let register = register.clone();
            let audio = audio.clone();
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                let (status, body) = if request.method() == "POST" {
                    register
                } else {
                    audio
                };
                HttpResponse::builder()
                    .status(status)
                    .header("location", "/redirected")
                    .body(Body::from(body))
                    .unwrap()
            }
        });
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (client, calls, task)
    }

    #[tokio::test]
    async fn rejects_redirects_malicious_paths_and_oversized_registration() {
        let run = Uuid::new_v4();
        for (status, body) in [
            (302, String::new()),
            (201, "x".repeat(MAX_RESPONSE_BYTES + 1)),
            (201, serde_json::json!({"token":"capability", "uploadPath":"https://other.example/audio"}).to_string()),
            (201, serde_json::json!({"token":"capability", "uploadPath":format!("/internal/capture-attempts/{}/audio", Uuid::new_v4())}).to_string()),
        ] {
            let (client, calls, task) = rejecting_server((status, body), (202, "{\"status\":\"accepted\"}".into())).await;
            assert!(client.attempt(run, b"audio").await.is_err());
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            task.abort();
        }
    }

    #[tokio::test]
    async fn upload_success_requires_explicit_acceptance_and_never_follows_redirects() {
        let run = Uuid::new_v4();
        let registration = serde_json::json!({"token":"capability", "uploadPath":format!("/internal/capture-attempts/{run}/audio")}).to_string();
        for (status, body, accepted) in [
            (200, "{\"status\":\"accepted\"}".to_string(), true),
            (202, "{\"status\":\"accepted\"}".to_string(), true),
            (200, "<html>ok</html>".to_string(), false),
            (202, "{\"status\":\"queued\"}".to_string(), false),
            (204, String::new(), false),
            (307, String::new(), false),
            (500, "private upstream failure".to_string(), false),
            (200, "x".repeat(MAX_RESPONSE_BYTES + 1), false),
        ] {
            let (client, calls, task) =
                rejecting_server((201, registration.clone()), (status, body)).await;
            assert_eq!(client.attempt(run, b"audio").await.is_ok(), accepted);
            assert_eq!(calls.load(Ordering::SeqCst), 2);
            task.abort();
        }
    }
}
