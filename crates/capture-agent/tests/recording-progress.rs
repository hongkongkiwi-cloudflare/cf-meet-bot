use capture_agent::segmented_recording::{
    record_segmented_pcm_observed, RecordedChunk, SegmentedRecordingReport,
};
use std::{
    cell::RefCell,
    collections::{BTreeSet, VecDeque},
    future::Future,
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

const MAX_CHUNK_BYTES: u64 = 50;
const MAX_TOTAL_PCM_BYTES: u64 = 32;
static NEXT_DIRECTORY: AtomicU64 = AtomicU64::new(0);

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "capture-recording-progress-test-{}-{}-{}",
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

struct ReadGate {
    after_bytes: usize,
    reached: Option<oneshot::Sender<()>>,
    release: oneshot::Receiver<()>,
}

struct Gate {
    reached: oneshot::Receiver<()>,
    release: oneshot::Sender<()>,
}

struct GatedReader {
    pcm: Vec<u8>,
    position: usize,
    gates: VecDeque<ReadGate>,
}

fn gated_reader(pcm: Vec<u8>, offsets: &[usize]) -> (GatedReader, Vec<Gate>) {
    let mut read_gates = VecDeque::new();
    let mut gates = Vec::new();
    for &after_bytes in offsets {
        let (reached, ready) = oneshot::channel();
        let (release, resume) = oneshot::channel();
        read_gates.push_back(ReadGate {
            after_bytes,
            reached: Some(reached),
            release: resume,
        });
        gates.push(Gate {
            reached: ready,
            release,
        });
    }
    (
        GatedReader {
            pcm,
            position: 0,
            gates: read_gates,
        },
        gates,
    )
}

impl AsyncRead for GatedReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if buffer.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        loop {
            let position = self.position;
            let Some(gate) = self.gates.front_mut() else {
                break;
            };
            if position != gate.after_bytes {
                break;
            }
            if let Some(reached) = gate.reached.take() {
                let _ = reached.send(());
            }
            match Pin::new(&mut gate.release).poll(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Ok(())) => {
                    self.gates.pop_front();
                }
                Poll::Ready(Err(_)) => {
                    return Poll::Ready(Err(io::Error::other("test gate abandoned")));
                }
            }
        }
        let until_gate = self
            .gates
            .front()
            .map_or(self.pcm.len(), |gate| gate.after_bytes);
        let size = (until_gate - self.position)
            .min(self.pcm.len() - self.position)
            .min(3)
            .min(buffer.remaining());
        buffer.put_slice(&self.pcm[self.position..self.position + size]);
        self.position += size;
        Poll::Ready(Ok(()))
    }
}

async fn reach_gate<F>(recording: Pin<&mut F>, reached: oneshot::Receiver<()>)
where
    F: Future<Output = anyhow::Result<SegmentedRecordingReport>>,
{
    tokio::select! {
        biased;
        result = recording => panic!("recording finished before its gated read: {result:?}"),
        ready = reached => ready.expect("reader must reach its gated read"),
    }
}

fn observe(
    chunk: &RecordedChunk,
    directory: &Path,
    pcm: &[u8],
    observed: &RefCell<Vec<RecordedChunk>>,
) {
    let mut observed = observed.borrow_mut();
    assert_eq!(chunk.seq, observed.len() as u32);
    assert_eq!(
        chunk.start_sample,
        observed.iter().map(|chunk| chunk.sample_count).sum::<u64>(),
    );
    assert!(chunk.sample_count > 0);
    assert_eq!(chunk.wav_bytes, 44 + chunk.sample_count * 2);
    assert!(chunk.wav_bytes <= MAX_CHUNK_BYTES);
    assert_eq!(chunk.path.parent(), Some(directory));
    let metadata = std::fs::symlink_metadata(&chunk.path).unwrap();
    assert!(metadata.is_file(), "callbacks must expose real WAV files");
    assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
    assert_eq!(metadata.len(), chunk.wav_bytes);
    let directory_metadata = std::fs::symlink_metadata(directory).unwrap();
    assert!(directory_metadata.is_dir());
    assert_eq!(directory_metadata.permissions().mode() & 0o777, 0o700);
    let wav = std::fs::read(&chunk.path).unwrap();
    let pcm_bytes = (chunk.sample_count * 2) as u32;
    let mut header =
        *b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data\0\0\0\0";
    header[4..8].copy_from_slice(&(36 + pcm_bytes).to_le_bytes());
    header[40..44].copy_from_slice(&pcm_bytes.to_le_bytes());
    assert_eq!(
        &wav[..44],
        &header,
        "callback must see the final WAV header"
    );
    let start = (chunk.start_sample * 2) as usize;
    assert_eq!(&wav[44..], &pcm[start..start + pcm_bytes as usize]);
    assert!(observed.iter().all(|prior| prior.path != chunk.path));
    observed.push(chunk.clone());
}

fn assert_report(
    report: &SegmentedRecordingReport,
    observed: &RefCell<Vec<RecordedChunk>>,
    directory: &Path,
    pcm: &[u8],
) {
    let observed = observed.borrow();
    assert_eq!(report.total_samples, pcm.len() as u64 / 2);
    assert_eq!(report.chunks.len(), observed.len());
    let mut reconstructed = Vec::new();
    for (reported, emitted) in report.chunks.iter().zip(observed.iter()) {
        assert_eq!(reported.seq, emitted.seq);
        assert_eq!(reported.start_sample, emitted.start_sample);
        assert_eq!(reported.sample_count, emitted.sample_count);
        assert_eq!(reported.wav_bytes, emitted.wav_bytes);
        assert_eq!(reported.path, emitted.path);
        reconstructed.extend_from_slice(&std::fs::read(&reported.path).unwrap()[44..]);
    }
    assert_eq!(reconstructed, pcm);
    let entries: BTreeSet<_> = std::fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(
        entries,
        observed.iter().map(|chunk| chunk.path.clone()).collect(),
        "only observed, finalized WAVs may remain",
    );
}

fn assert_removed(directory: &Path) {
    assert_eq!(
        std::fs::symlink_metadata(directory).unwrap_err().kind(),
        io::ErrorKind::NotFound,
        "failure must remove the entire exclusively owned run directory",
    );
}

#[tokio::test]
async fn finalized_chunks_are_observed_before_eof_and_observer_errors_remove_the_run() {
    tokio::time::timeout(Duration::from_secs(5), async {
        let root = TestDirectory::new();
        let directory = root.path("eof");
        let pcm = vec![0, 128, 255, 127, 0x12, 0x34, 0x56, 0x78, 1, 2, 3, 4, 5, 6];
        let observed = RefCell::new(Vec::new());
        let (reader, gates) = gated_reader(pcm.clone(), &[4, 6, 12]);
        let stop = CancellationToken::new();
        let recording = record_segmented_pcm_observed(
            reader,
            &directory,
            stop.clone(),
            MAX_CHUNK_BYTES,
            MAX_TOTAL_PCM_BYTES,
            |chunk| {
                observe(chunk, &directory, &pcm, &observed);
                Ok(())
            },
        );
        tokio::pin!(recording);
        for (gate, expected_chunks) in gates.into_iter().zip([0, 1, 2]) {
            reach_gate(recording.as_mut(), gate.reached).await;
            assert_eq!(observed.borrow().len(), expected_chunks);
            assert!(!stop.is_cancelled());
            // No consumer drains the observation queue while recording progresses.
            gate.release.send(()).unwrap();
        }
        let report = recording
            .await
            .expect("valid PCM must return the same chunks already observed");
        assert_eq!(observed.borrow().len(), 3);
        assert_report(&report, &observed, &directory, &pcm);

        let unrelated = root.path("unrelated.wav");
        std::fs::write(&unrelated, b"unrelated recording").unwrap();
        for reject_at in [0, 1, 2] {
            let directory = root.path(&format!("observer-error-{reject_at}"));
            let observed = RefCell::new(Vec::new());
            let result = record_segmented_pcm_observed(
                Cursor::new(pcm.clone()),
                &directory,
                CancellationToken::new(),
                MAX_CHUNK_BYTES,
                MAX_TOTAL_PCM_BYTES,
                |chunk| {
                    observe(chunk, &directory, &pcm, &observed);
                    if chunk.seq == reject_at {
                        anyhow::bail!("injected observer rejection");
                    }
                    Ok(())
                },
            )
            .await;
            let error = result.expect_err("observer rejection must not return partial success");
            assert!(format!("{error:#}").contains("injected observer rejection"));
            assert_eq!(observed.borrow().len(), reject_at as usize + 1);
            assert_removed(&directory);
            assert_eq!(std::fs::read(&unrelated).unwrap(), b"unrelated recording");
        }
    })
    .await
    .expect("chunk observations must not wait for EOF or a downstream consumer");
}

#[tokio::test]
async fn cancellation_observes_each_complete_chunk_once_without_waiting_for_eof() {
    tokio::time::timeout(Duration::from_secs(5), async {
        let root = TestDirectory::new();
        for byte_count in [6, 8, 9] {
            let directory = root.path(&format!("cancel-{byte_count}"));
            let pcm: Vec<u8> = (0..byte_count as u8).collect();
            let complete_pcm = &pcm[..byte_count / 2 * 2];
            let observed = RefCell::new(Vec::new());
            let (reader, mut gates) = gated_reader(pcm.clone(), &[byte_count]);
            let gate = gates.pop().unwrap();
            let stop = CancellationToken::new();
            let recording = record_segmented_pcm_observed(
                reader,
                &directory,
                stop.clone(),
                MAX_CHUNK_BYTES,
                MAX_TOTAL_PCM_BYTES,
                |chunk| {
                    observe(chunk, &directory, complete_pcm, &observed);
                    Ok(())
                },
            );
            tokio::pin!(recording);
            reach_gate(recording.as_mut(), gate.reached).await;
            assert_eq!(observed.borrow().len(), 1);
            stop.cancel();
            let report = recording
                .await
                .expect("cancellation must retain all complete PCM samples");
            assert_eq!(observed.borrow().len(), if byte_count == 6 { 1 } else { 2 });
            assert_report(&report, &observed, &directory, complete_pcm);
            drop(gate.release);
        }
    })
    .await
    .expect("cancellation must not wait for the gated reader to produce EOF");
}

#[tokio::test]
async fn empty_or_odd_eof_never_observes_an_unfinished_chunk() {
    let root = TestDirectory::new();
    for (index, pcm) in [vec![], vec![1], vec![1, 2, 3, 4, 5]]
        .into_iter()
        .enumerate()
    {
        let directory = root.path(&format!("invalid-eof-{index}"));
        let mut callbacks = 0;
        let result = record_segmented_pcm_observed(
            Cursor::new(pcm),
            &directory,
            CancellationToken::new(),
            MAX_CHUNK_BYTES,
            MAX_TOTAL_PCM_BYTES,
            |_| {
                callbacks += 1;
                Ok(())
            },
        )
        .await;
        assert!(result.is_err(), "empty or incomplete PCM must fail");
        assert_eq!(callbacks, 0, "an unfinished WAV must never be observed");
        assert_removed(&directory);
    }
}
