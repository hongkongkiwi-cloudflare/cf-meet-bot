use anyhow::{bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::{path::Path, time::Duration};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    process::ChildStdout,
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};
use tokio_util::sync::CancellationToken;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub async fn connect(key: &str) -> Result<Socket> {
    let mut request = "wss://api.deepgram.com/v1/listen?model=nova-3&language=en&encoding=linear16&sample_rate=16000&channels=1&interim_results=true&mip_opt_out=true".into_client_request()?;
    request.headers_mut().insert(
        "Authorization",
        format!("Token {key}").parse().context("invalid API key")?,
    );
    let config = WebSocketConfig::default()
        .write_buffer_size(0)
        .max_write_buffer_size(65536)
        .read_buffer_size(16384)
        .max_message_size(Some(262144))
        .max_frame_size(Some(262144));
    let (socket, _) = tokio::time::timeout(
        Duration::from_secs(10),
        connect_async_with_config(request, Some(config), true),
    )
    .await
    .context("transcription handshake timed out")?
    .map_err(|_| anyhow::anyhow!("transcription handshake failed"))?;
    Ok(socket)
}

pub async fn output(path: &Path) -> Result<File> {
    use std::os::unix::fs::DirBuilderExt;
    if let Some(parent) = path.parent() {
        match std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
        {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .await?)
}

async fn save(file: &mut File, text: &str) -> Result<()> {
    let value: Value = serde_json::from_str(text).context("invalid transcription response")?;
    if value["type"] == "Error" {
        bail!("transcription provider error");
    }
    if value["type"] == "Results" {
        // Preserve is_final and speech_final so consumers can distinguish provisional text.
        let mut line = serde_json::to_vec(&value)?;
        line.push(b'\n');
        tokio::time::timeout(Duration::from_secs(2), async {
            file.write_all(&line).await?;
            file.flush().await
        })
        .await
        .context("transcript output stalled")??;
    }
    Ok(())
}

pub async fn stream(
    mut socket: Socket,
    mut audio: ChildStdout,
    mut file: File,
    stop: CancellationToken,
) -> Result<()> {
    // One 100ms chunk in userspace; pipe and websocket limits provide bounded backpressure.
    let mut buffer = [0u8; 3200];
    let mut keep_alive = tokio::time::interval(Duration::from_secs(4));
    keep_alive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            incoming = socket.next() => match incoming {
                Some(Ok(Message::Text(text))) => save(&mut file, &text).await?,
                Some(Ok(Message::Ping(payload))) => {
                    tokio::time::timeout(Duration::from_secs(2), socket.send(Message::Pong(payload))).await??;
                }
                Some(Ok(Message::Close(_))) | None => bail!("transcription connection closed"),
                Some(Err(_)) => bail!("transcription connection failed"),
                _ => {},
            },
            read = audio.read(&mut buffer) => {
                let size = read?;
                if size == 0 { bail!("audio stream ended"); }
                tokio::time::timeout(Duration::from_secs(2), socket.send(Message::Binary(buffer[..size].to_vec().into()))).await.context("transcription backpressure timeout")?
                    .map_err(|_| anyhow::anyhow!("transcription send failed"))?;
            }
            _ = keep_alive.tick() => {
                tokio::time::timeout(Duration::from_secs(2), socket.send(Message::Text("{\"type\":\"KeepAlive\"}".into()))).await??;
            }
        }
    }
    drop(audio);
    tokio::time::timeout(
        Duration::from_secs(2),
        socket.send(Message::Text("{\"type\":\"CloseStream\"}".into())),
    )
    .await??;
    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(incoming) = socket.next().await {
            match incoming? {
                Message::Text(text) => save(&mut file, &text).await?,
                Message::Close(_) => break,
                _ => {}
            }
        }
        Ok::<_, anyhow::Error>(())
    })
    .await
    .context("transcription final drain timed out")??;
    file.flush().await?;
    Ok(())
}
