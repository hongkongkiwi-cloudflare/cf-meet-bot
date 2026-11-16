use anyhow::{bail, Result};
use std::{os::unix::fs::OpenOptionsExt, path::Path};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

#[derive(Debug)]
pub struct RecordingReport {
    pub pcm_bytes: u64,
    pub duration_ms: u64,
}

struct PartialRecording<'a> {
    destination: &'a Path,
    complete: bool,
}
impl Drop for PartialRecording<'_> {
    fn drop(&mut self) {
        if !self.complete {
            let _ = std::fs::remove_file(self.destination);
        }
    }
}

pub async fn record_pcm<R: AsyncRead + Unpin>(
    mut reader: R,
    destination: &Path,
    stop: CancellationToken,
    max_bytes: u64,
) -> Result<RecordingReport> {
    if !(46..=20 * 1024 * 1024).contains(&max_bytes) {
        bail!("invalid total WAV byte limit");
    }
    // Exclusive synchronous creation establishes cleanup ownership even if this future is aborted.
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(destination)?;
    let mut partial = PartialRecording {
        destination,
        complete: false,
    };
    let mut file = tokio::fs::File::from_std(file);
    let mut header = *b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data\0\0\0\0";
    file.write_all(&header).await?;
    let mut bytes = 0u64;
    let mut buffer = [0u8; 8192];
    loop {
        let size = tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            read = reader.read(&mut buffer) => read?,
        };
        if size == 0 {
            if !bytes.is_multiple_of(2) {
                bail!("incomplete PCM sample at EOF");
            }
            break;
        }
        if bytes + size as u64 > max_bytes - 44 {
            bail!("recording byte limit exceeded");
        }
        file.write_all(&buffer[..size]).await?;
        bytes += size as u64;
    }
    let pcm_bytes = bytes - bytes % 2;
    if pcm_bytes == 0 {
        bail!("empty recording");
    }
    file.set_len(44 + pcm_bytes).await?;
    header[4..8].copy_from_slice(&(36 + pcm_bytes as u32).to_le_bytes());
    header[40..44].copy_from_slice(&(pcm_bytes as u32).to_le_bytes());
    file.seek(std::io::SeekFrom::Start(0)).await?;
    file.write_all(&header).await?;
    file.flush().await?;
    file.sync_all().await?;
    partial.complete = true;
    Ok(RecordingReport {
        pcm_bytes,
        duration_ms: pcm_bytes * 1000 / 32000,
    })
}
