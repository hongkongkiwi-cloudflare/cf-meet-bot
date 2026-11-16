use anyhow::{bail, Result};
use std::{
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;

// The ingestion contract accepts at most eighteen chunks per run.
const MAX_CHUNKS: usize = 18;

#[derive(Clone, Debug)]
pub struct SegmentedRecordingReport {
    pub total_samples: u64,
    pub chunks: Vec<RecordedChunk>,
}

#[derive(Clone, Debug)]
pub struct RecordedChunk {
    pub seq: u32,
    pub start_sample: u64,
    pub sample_count: u64,
    pub wav_bytes: u64,
    pub path: PathBuf,
}

struct OwnedRun<'a> {
    directory: &'a Path,
    complete: bool,
}
impl Drop for OwnedRun<'_> {
    fn drop(&mut self) {
        if !self.complete {
            let _ = std::fs::remove_dir_all(self.directory);
        }
    }
}

async fn finish_chunk(file: &mut BufWriter<tokio::fs::File>, bytes: u64) -> Result<()> {
    let mut header = *b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data\0\0\0\0";
    header[4..8].copy_from_slice(&(36 + bytes as u32).to_le_bytes());
    header[40..44].copy_from_slice(&(bytes as u32).to_le_bytes());
    file.seek(std::io::SeekFrom::Start(0)).await?;
    file.write_all(&header).await?;
    file.flush().await?;
    file.get_ref().sync_all().await?;
    Ok(())
}

pub async fn record_segmented_pcm<R: AsyncRead + Unpin>(
    reader: R,
    directory: &Path,
    stop: CancellationToken,
    max_chunk_bytes: u64,
    max_total_pcm_bytes: u64,
) -> Result<SegmentedRecordingReport> {
    record_segmented_pcm_observed(
        reader,
        directory,
        stop,
        max_chunk_bytes,
        max_total_pcm_bytes,
        |_| Ok(()),
    )
    .await
}

pub async fn record_segmented_pcm_observed<
    R: AsyncRead + Unpin,
    F: FnMut(&RecordedChunk) -> Result<()>,
>(
    mut reader: R,
    directory: &Path,
    stop: CancellationToken,
    max_chunk_bytes: u64,
    max_total_pcm_bytes: u64,
    mut on_chunk: F,
) -> Result<SegmentedRecordingReport> {
    if !(46..=20 * 1024 * 1024).contains(&max_chunk_bytes)
        || !max_chunk_bytes.is_multiple_of(2)
        || !(2..=345_600_000).contains(&max_total_pcm_bytes)
        || !max_total_pcm_bytes.is_multiple_of(2)
    {
        bail!("invalid segmented recording limits");
    }
    std::fs::DirBuilder::new().mode(0o700).create(directory)?;
    let mut owned = OwnedRun {
        directory,
        complete: false,
    };
    let mut chunks = Vec::new();
    let mut current: Option<(BufWriter<tokio::fs::File>, PathBuf, u64)> = None;
    let mut total = 0u64;
    let mut pending = None;
    let mut buffer = [0u8; 8192];
    loop {
        let size = tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            read = reader.read(&mut buffer) => read?,
        };
        if size == 0 {
            if pending.is_some() {
                bail!("incomplete PCM sample at EOF");
            }
            break;
        }
        let mut offset = 0;
        while offset < size {
            let sample = if let Some(first) = pending.take() {
                let sample = [first, buffer[offset]];
                offset += 1;
                sample
            } else if offset + 1 < size {
                let sample = [buffer[offset], buffer[offset + 1]];
                offset += 2;
                sample
            } else {
                pending = Some(buffer[offset]);
                break;
            };
            if total + 2 > max_total_pcm_bytes {
                bail!("recording byte limit exceeded");
            }
            if current.is_none() {
                if chunks.len() >= MAX_CHUNKS {
                    bail!("recording chunk limit exceeded");
                }
                let path = directory.join(format!("{}.wav", chunks.len()));
                let file = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&path)?;
                let mut file = BufWriter::new(tokio::fs::File::from_std(file));
                file.write_all(&[0u8; 44]).await?;
                current = Some((file, path, 0));
            }
            let (file, _, bytes) = current.as_mut().unwrap();
            file.write_all(&sample).await?;
            *bytes += 2;
            total += 2;
            if *bytes == max_chunk_bytes - 44 {
                let (mut file, path, bytes) = current.take().unwrap();
                finish_chunk(&mut file, bytes).await?;
                let chunk = RecordedChunk {
                    seq: chunks.len() as u32,
                    start_sample: (total - bytes) / 2,
                    sample_count: bytes / 2,
                    wav_bytes: bytes + 44,
                    path,
                };
                on_chunk(&chunk)?;
                chunks.push(chunk);
            }
        }
    }
    if total == 0 {
        bail!("empty recording");
    }
    if let Some((mut file, path, bytes)) = current {
        finish_chunk(&mut file, bytes).await?;
        let chunk = RecordedChunk {
            seq: chunks.len() as u32,
            start_sample: (total - bytes) / 2,
            sample_count: bytes / 2,
            wav_bytes: bytes + 44,
            path,
        };
        on_chunk(&chunk)?;
        chunks.push(chunk);
    }
    std::fs::File::open(directory)?.sync_all()?;
    owned.complete = true;
    Ok(SegmentedRecordingReport {
        total_samples: total / 2,
        chunks,
    })
}
