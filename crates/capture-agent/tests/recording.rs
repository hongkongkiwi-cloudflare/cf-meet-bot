use capture_agent::recording::{record_pcm, RecordingReport};
use std::{
    io::{self, Cursor},
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    pin::Pin,
    sync::atomic::{AtomicU64, Ordering},
    task::{Context, Poll},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, ReadBuf},
    sync::oneshot,
};
use tokio_util::sync::CancellationToken;

const MAX_WAV_BYTES: u64 = 20 * 1024 * 1024;
const HEADER_BYTES: u64 = 44;
static NEXT_DIRECTORY: AtomicU64 = AtomicU64::new(0);

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "capture-recording-test-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed),
        ));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .unwrap();
        Self(path)
    }

    fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

enum AfterPcm {
    Eof,
    Error,
    Pending(Option<oneshot::Sender<()>>),
}

struct PcmReader {
    pcm: Vec<u8>,
    position: usize,
    chunk_bytes: usize,
    after: AfterPcm,
}

impl PcmReader {
    fn new(pcm: Vec<u8>, chunk_bytes: usize, after: AfterPcm) -> Self {
        Self {
            pcm,
            position: 0,
            chunk_bytes,
            after,
        }
    }
}

impl AsyncRead for PcmReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if buffer.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        if self.position < self.pcm.len() {
            let size = (self.pcm.len() - self.position)
                .min(self.chunk_bytes)
                .min(buffer.remaining());
            buffer.put_slice(&self.pcm[self.position..self.position + size]);
            self.position += size;
            return Poll::Ready(Ok(()));
        }
        match &mut self.after {
            AfterPcm::Eof => Poll::Ready(Ok(())),
            AfterPcm::Error => Poll::Ready(Err(io::Error::other("injected PCM read failure"))),
            AfterPcm::Pending(ready) => {
                if let Some(ready) = ready.take() {
                    let _ = ready.send(());
                }
                Poll::Pending
            }
        }
    }
}

fn assert_wav(destination: &Path, pcm: &[u8], report: &RecordingReport) {
    let wav = std::fs::read(destination).unwrap();
    assert_eq!(wav.len(), HEADER_BYTES as usize + pcm.len());
    let mut header =
        *b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data\0\0\0\0";
    header[4..8].copy_from_slice(&(36 + pcm.len() as u32).to_le_bytes());
    header[40..44].copy_from_slice(&(pcm.len() as u32).to_le_bytes());
    assert_eq!(&wav[..44], &header);
    assert!(
        wav[44..] == *pcm,
        "WAV must preserve every complete PCM sample"
    );
    assert_eq!(report.pcm_bytes, pcm.len() as u64);
    assert_eq!(report.duration_ms, (pcm.len() as u64 / 2) * 1000 / 16000);
    assert!(std::fs::metadata(destination).unwrap().is_file());
    assert_eq!(
        std::fs::metadata(destination).unwrap().permissions().mode() & 0o777,
        0o600,
    );
}

fn assert_removed(destination: &Path) {
    assert_eq!(
        std::fs::symlink_metadata(destination).unwrap_err().kind(),
        io::ErrorKind::NotFound,
        "failed recording must not leave an output file",
    );
}

#[tokio::test]
async fn finite_pcm_has_exact_wav_header_payload_duration_and_private_permissions() {
    let directory = TestDirectory::new();
    let pcm = [0, 0, 255, 127, 0, 128, 255, 255].repeat(83);
    for chunk_bytes in [1, 31, 8192] {
        let destination = directory.file(&format!("chunk-{chunk_bytes}.wav"));
        let report = record_pcm(
            PcmReader::new(pcm.clone(), chunk_bytes, AfterPcm::Eof),
            &destination,
            CancellationToken::new(),
            HEADER_BYTES + pcm.len() as u64,
        )
        .await
        .unwrap();
        assert_wav(&destination, &pcm, &report);
        assert_eq!(report.duration_ms, 20, "fractional milliseconds round down");
    }
}

#[tokio::test]
async fn stop_finalizes_complete_samples_without_waiting_for_eof() {
    let directory = TestDirectory::new();
    let pcm = vec![0x5a; 66];
    for trailing_byte in [false, true] {
        let destination = directory.file(&format!("cancel-{trailing_byte}.wav"));
        let mut input = pcm.clone();
        if trailing_byte {
            input.push(0xff);
        }
        let stop = CancellationToken::new();
        let (ready, pending_read) = oneshot::channel();
        let reader = PcmReader::new(input, 3, AfterPcm::Pending(Some(ready)));
        // Cancel only after all supplied bytes were consumed and the next read is pending.
        let report = tokio::time::timeout(Duration::from_secs(5), async {
            let (result, ()) = tokio::join!(
                record_pcm(reader, &destination, stop.clone(), 1024),
                async {
                    pending_read
                        .await
                        .expect("reader must reach its pending read");
                    stop.cancel();
                },
            );
            result
        })
        .await
        .expect("stop must finish a recording whose input remains open")
        .unwrap();
        assert_wav(&destination, &pcm, &report);
    }
}

#[tokio::test]
async fn empty_or_odd_eof_is_rejected_and_output_removed() {
    let directory = TestDirectory::new();
    for (index, (pcm, cancelled)) in [
        (vec![], false),
        (vec![0], false),
        (vec![1, 2, 3], false),
        (vec![], true),
    ]
    .into_iter()
    .enumerate()
    {
        let destination = directory.file(&format!("invalid-pcm-{index}.wav"));
        let stop = CancellationToken::new();
        if cancelled {
            stop.cancel();
        }
        let result = record_pcm(Cursor::new(pcm), &destination, stop, 1024).await;
        assert!(
            result.is_err(),
            "empty or incomplete PCM must not produce a WAV"
        );
        assert_removed(&destination);
    }
}

#[tokio::test]
async fn rejects_limits_that_cannot_hold_pcm_or_exceed_pipeline_maximum() {
    let directory = TestDirectory::new();
    for max_bytes in [0, 1, 43, 44, MAX_WAV_BYTES + 1, u64::MAX] {
        let destination = directory.file(&format!("limit-{max_bytes}.wav"));
        let result = record_pcm(
            Cursor::new(vec![1, 2]),
            &destination,
            CancellationToken::new(),
            max_bytes,
        )
        .await;
        assert!(
            result.is_err(),
            "accepted invalid total-file limit {max_bytes}"
        );
        assert_removed(&destination);
    }
}

#[tokio::test]
async fn accepts_exact_twenty_mib_total_file_including_header() {
    let directory = TestDirectory::new();
    let destination = directory.file("maximum.wav");
    let pcm = vec![0x3c; (MAX_WAV_BYTES - HEADER_BYTES) as usize];
    let report = record_pcm(
        Cursor::new(&pcm),
        &destination,
        CancellationToken::new(),
        MAX_WAV_BYTES,
    )
    .await
    .unwrap();
    assert_wav(&destination, &pcm, &report);
    assert_eq!(
        std::fs::metadata(&destination).unwrap().len(),
        MAX_WAV_BYTES
    );
}

#[tokio::test]
async fn oversized_pcm_is_rejected_and_removed_instead_of_truncated() {
    let directory = TestDirectory::new();
    for (max_bytes, chunk_bytes) in [(48, 1), (48, 8192), (47, 3), (45, 2)] {
        let destination = directory.file(&format!("overflow-{max_bytes}-{chunk_bytes}.wav"));
        let result = record_pcm(
            PcmReader::new(vec![1, 2, 3, 4, 5, 6], chunk_bytes, AfterPcm::Eof),
            &destination,
            CancellationToken::new(),
            max_bytes,
        )
        .await;
        assert!(
            result.is_err(),
            "oversized input must fail, not return a prefix"
        );
        assert_removed(&destination);
    }
}

#[tokio::test]
async fn reader_error_rejects_and_removes_partially_captured_audio() {
    let directory = TestDirectory::new();
    let destination = directory.file("reader-error.wav");
    let result = record_pcm(
        PcmReader::new(vec![1, 2, 3, 4], 2, AfterPcm::Error),
        &destination,
        CancellationToken::new(),
        1024,
    )
    .await;
    assert!(
        result.is_err(),
        "a read failure must not finalize partial audio"
    );
    assert_removed(&destination);
}

#[tokio::test]
async fn existing_destination_is_never_overwritten_or_removed() {
    let directory = TestDirectory::new();
    let destination = directory.file("existing.wav");
    let original = b"existing recording must survive";
    std::fs::write(&destination, original).unwrap();
    let result = record_pcm(
        Cursor::new(vec![1, 2, 3, 4]),
        &destination,
        CancellationToken::new(),
        1024,
    )
    .await;
    assert!(
        result.is_err(),
        "recording must use exclusive file creation"
    );
    assert_eq!(std::fs::read(&destination).unwrap(), original);
}
