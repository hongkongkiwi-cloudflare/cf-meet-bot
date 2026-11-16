use capture_agent::segmented_recording::{record_segmented_pcm, SegmentedRecordingReport};
use std::{
    collections::BTreeSet,
    io::{self, Cursor},
    os::unix::fs::{symlink, DirBuilderExt, PermissionsExt},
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

const HEADER_BYTES: u64 = 44;
const MAX_CHUNK_BYTES: u64 = 20 * 1024 * 1024;
const MAX_TOTAL_PCM_BYTES: u64 = 345_600_000;
static NEXT_DIRECTORY: AtomicU64 = AtomicU64::new(0);

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "capture-segmented-recording-test-{}-{}-{}",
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

    fn path(&self, name: &str) -> PathBuf {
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
    read_bytes: usize,
    after: AfterPcm,
}

impl PcmReader {
    fn new(pcm: Vec<u8>, read_bytes: usize, after: AfterPcm) -> Self {
        Self {
            pcm,
            position: 0,
            read_bytes,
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
                .min(self.read_bytes)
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

fn entries(directory: &Path) -> BTreeSet<PathBuf> {
    std::fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect()
}

fn assert_recording(
    directory: &Path,
    pcm: &[u8],
    max_chunk_bytes: u64,
    report: &SegmentedRecordingReport,
) {
    let metadata = std::fs::symlink_metadata(directory).unwrap();
    assert!(metadata.is_dir(), "the run must own a real directory");
    assert_eq!(metadata.permissions().mode() & 0o777, 0o700);
    assert_eq!(report.total_samples, pcm.len() as u64 / 2);
    assert!(!report.chunks.is_empty());
    let mut next_sample = 0u64;
    let mut reconstructed = Vec::new();
    let mut paths = BTreeSet::new();
    for (seq, chunk) in report.chunks.iter().enumerate() {
        assert_eq!(chunk.seq, seq as u32);
        assert_eq!(chunk.start_sample, next_sample);
        assert!(chunk.sample_count > 0, "empty WAV chunks are not audio");
        assert_eq!(chunk.wav_bytes, HEADER_BYTES + chunk.sample_count * 2);
        assert!(chunk.wav_bytes <= max_chunk_bytes);
        assert_eq!(chunk.path.parent(), Some(directory));
        assert!(
            paths.insert(chunk.path.clone()),
            "chunk paths must be unique"
        );
        let metadata = std::fs::symlink_metadata(&chunk.path).unwrap();
        assert!(
            metadata.is_file(),
            "chunks must be real files, not symlinks"
        );
        assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
        assert_eq!(metadata.len(), chunk.wav_bytes);
        let wav = std::fs::read(&chunk.path).unwrap();
        let pcm_bytes = chunk.sample_count * 2;
        let mut header =
            *b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data\0\0\0\0";
        header[4..8].copy_from_slice(&(36 + pcm_bytes as u32).to_le_bytes());
        header[40..44].copy_from_slice(&(pcm_bytes as u32).to_le_bytes());
        assert_eq!(&wav[..44], &header);
        reconstructed.extend_from_slice(&wav[44..]);
        next_sample += chunk.sample_count;
    }
    assert_eq!(next_sample, report.total_samples);
    assert_eq!(reconstructed, pcm, "samples must not be lost or duplicated");
    assert_eq!(entries(directory), paths, "only reported WAVs may remain");
}

fn assert_removed(directory: &Path) {
    assert_eq!(
        std::fs::symlink_metadata(directory).unwrap_err().kind(),
        io::ErrorKind::NotFound,
        "failure must remove the entire exclusively owned run directory",
    );
}

async fn record_then_cancel(
    pcm: Vec<u8>,
    directory: &Path,
    max_chunk_bytes: u64,
    max_total_pcm_bytes: u64,
) -> anyhow::Result<SegmentedRecordingReport> {
    let stop = CancellationToken::new();
    let (ready, pending_read) = oneshot::channel();
    let reader = PcmReader::new(pcm, 3, AfterPcm::Pending(Some(ready)));
    tokio::time::timeout(Duration::from_secs(5), async {
        let recording = record_segmented_pcm(
            reader,
            directory,
            stop.clone(),
            max_chunk_bytes,
            max_total_pcm_bytes,
        );
        tokio::pin!(recording);
        tokio::select! {
            biased;
            result = &mut recording => result,
            ready = pending_read => {
                ready.expect("reader must reach its pending read");
                // All supplied bytes have been consumed; cancellation must not require EOF.
                stop.cancel();
                recording.await
            },
        }
    })
    .await
    .expect("cancellation must finish even when the PCM stream remains open")
}

#[tokio::test]
async fn eof_preserves_samples_across_odd_reads_with_bounded_private_wav_chunks() {
    let root = TestDirectory::new();
    let pcm = vec![0, 0, 255, 127, 0, 128, 255, 255, 0x12, 0x34, 0x56, 0x78];
    for (index, (max_chunk_bytes, max_total_pcm_bytes, read_bytes)) in [
        (46, pcm.len() as u64, 1),
        (48, pcm.len() as u64, 3),
        (50, pcm.len() as u64, 8192),
        (MAX_CHUNK_BYTES, MAX_TOTAL_PCM_BYTES, 3),
        (46, 2, 1),
    ]
    .into_iter()
    .enumerate()
    {
        let directory = root.path(&format!("eof-{index}"));
        let input = &pcm[..(max_total_pcm_bytes as usize).min(pcm.len())];
        let report = record_segmented_pcm(
            PcmReader::new(input.to_vec(), read_bytes, AfterPcm::Eof),
            &directory,
            CancellationToken::new(),
            max_chunk_bytes,
            max_total_pcm_bytes,
        )
        .await
        .expect("valid finite PCM must produce segmented WAVs");
        assert_recording(&directory, input, max_chunk_bytes, &report);
        if max_chunk_bytes == 46 {
            assert_eq!(report.chunks.len(), input.len() / 2);
        }
    }
}

#[tokio::test]
async fn cancellation_retains_complete_samples_and_drops_only_the_final_odd_byte() {
    let root = TestDirectory::new();
    let pcm = vec![0, 128, 255, 127, 0x12, 0x34, 0x56, 0x78];
    for trailing_byte in [false, true] {
        let directory = root.path(&format!("cancel-{trailing_byte}"));
        let mut input = pcm.clone();
        if trailing_byte {
            input.push(0xff);
        }
        let report = record_then_cancel(input, &directory, 50, 32)
            .await
            .expect("operator cancellation must finalize complete PCM samples");
        assert_recording(&directory, &pcm, 50, &report);
    }
}

#[tokio::test]
async fn empty_or_odd_eof_rejects_and_removes_every_owned_chunk() {
    let root = TestDirectory::new();
    for (index, pcm) in [vec![], vec![1], vec![1, 2, 3, 4, 5, 6, 7]]
        .into_iter()
        .enumerate()
    {
        let directory = root.path(&format!("invalid-eof-{index}"));
        let result = record_segmented_pcm(
            PcmReader::new(pcm, 3, AfterPcm::Eof),
            &directory,
            CancellationToken::new(),
            46,
            32,
        )
        .await;
        assert!(result.is_err(), "empty or incomplete PCM must fail");
        assert_removed(&directory);
    }
}

#[tokio::test]
async fn cancellation_without_a_complete_sample_rejects_and_removes_the_run() {
    let root = TestDirectory::new();
    for (index, pcm) in [vec![], vec![0xff]].into_iter().enumerate() {
        let directory = root.path(&format!("empty-cancel-{index}"));
        let result = record_then_cancel(pcm, &directory, 46, 2).await;
        assert!(result.is_err(), "cancellation must not create empty audio");
        assert_removed(&directory);
    }
    let directory = root.path("already-cancelled");
    let stop = CancellationToken::new();
    stop.cancel();
    let result = record_segmented_pcm(Cursor::new(vec![]), &directory, stop, 46, 2).await;
    assert!(result.is_err());
    assert_removed(&directory);
}

#[tokio::test]
async fn rejects_odd_out_of_range_and_overflowing_limits_without_leaving_a_run() {
    let root = TestDirectory::new();
    for max_chunk_bytes in [
        0,
        1,
        44,
        45,
        47,
        MAX_CHUNK_BYTES + 1,
        MAX_CHUNK_BYTES + 2,
        u64::MAX,
    ] {
        let directory = root.path(&format!("chunk-limit-{max_chunk_bytes}"));
        let result = record_segmented_pcm(
            Cursor::new(vec![1, 2]),
            &directory,
            CancellationToken::new(),
            max_chunk_bytes,
            2,
        )
        .await;
        assert!(
            result.is_err(),
            "accepted invalid WAV limit {max_chunk_bytes}"
        );
        assert_removed(&directory);
    }
    for max_total_pcm_bytes in [
        0,
        1,
        3,
        MAX_TOTAL_PCM_BYTES + 1,
        MAX_TOTAL_PCM_BYTES + 2,
        u64::MAX,
    ] {
        let directory = root.path(&format!("total-limit-{max_total_pcm_bytes}"));
        let result = record_segmented_pcm(
            Cursor::new(vec![1, 2]),
            &directory,
            CancellationToken::new(),
            46,
            max_total_pcm_bytes,
        )
        .await;
        assert!(
            result.is_err(),
            "accepted invalid PCM limit {max_total_pcm_bytes}"
        );
        assert_removed(&directory);
    }
}

#[tokio::test]
async fn total_pcm_overflow_fails_instead_of_returning_a_truncated_success() {
    let root = TestDirectory::new();
    let unrelated = root.path("unrelated.wav");
    std::fs::write(&unrelated, b"unrelated recording").unwrap();
    for read_bytes in [1, 3, 8192] {
        let directory = root.path(&format!("overflow-{read_bytes}"));
        let result = record_segmented_pcm(
            PcmReader::new(vec![1, 2, 3, 4, 5, 6], read_bytes, AfterPcm::Eof),
            &directory,
            CancellationToken::new(),
            46,
            4,
        )
        .await;
        assert!(
            result.is_err(),
            "the total PCM limit must not silently truncate"
        );
        assert_removed(&directory);
        assert_eq!(std::fs::read(&unrelated).unwrap(), b"unrelated recording");
    }
    assert_eq!(entries(&root.0), BTreeSet::from([unrelated]));
}

#[tokio::test]
async fn reader_failure_removes_all_owned_chunks_but_not_unrelated_files() {
    let root = TestDirectory::new();
    let unrelated = root.path("unrelated.wav");
    std::fs::write(&unrelated, b"unrelated recording").unwrap();
    let directory = root.path("read-error");
    let result = record_segmented_pcm(
        PcmReader::new(vec![1, 2, 3, 4, 5, 6], 1, AfterPcm::Error),
        &directory,
        CancellationToken::new(),
        46,
        32,
    )
    .await;
    assert!(
        result.is_err(),
        "a read failure must not finalize a partial run"
    );
    assert_removed(&directory);
    assert_eq!(std::fs::read(&unrelated).unwrap(), b"unrelated recording");
    assert_eq!(entries(&root.0), BTreeSet::from([unrelated]));
}

#[tokio::test]
async fn preexisting_directories_files_and_symlinks_are_never_reused_or_deleted() {
    let root = TestDirectory::new();
    let empty = root.path("existing-empty");
    std::fs::create_dir(&empty).unwrap();
    let occupied = root.path("existing-run");
    std::fs::create_dir(&occupied).unwrap();
    let original = b"existing recording must survive";
    let existing_file = occupied.join("existing.wav");
    std::fs::write(&existing_file, original).unwrap();
    let file = root.path("existing-file");
    std::fs::write(&file, original).unwrap();
    let link = root.path("existing-link");
    symlink(&occupied, &link).unwrap();
    let root_entries = entries(&root.0);
    for directory in [&empty, &occupied, &file, &link] {
        let result = record_segmented_pcm(
            Cursor::new(vec![1, 2, 3, 4]),
            directory,
            CancellationToken::new(),
            46,
            4,
        )
        .await;
        assert!(
            result.is_err(),
            "the run directory must be exclusively created"
        );
        assert!(empty.is_dir());
        assert!(entries(&empty).is_empty());
        assert_eq!(entries(&occupied), BTreeSet::from([existing_file.clone()]));
        assert_eq!(std::fs::read(&existing_file).unwrap(), original);
        assert_eq!(std::fs::read(&file).unwrap(), original);
        assert!(std::fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(std::fs::read_link(&link).unwrap(), occupied);
        assert_eq!(entries(&root.0), root_entries);
    }
}
