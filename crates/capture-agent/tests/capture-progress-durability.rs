use capture_agent::{
    segmented_recording::{RecordedChunk, SegmentedRecordingReport},
    spool::{checkpoint_chunk, load_capture_checkpoint, load_finalized_run, save_finalized_run},
};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::{Read, Seek, SeekFrom, Write},
    os::unix::fs::{symlink, DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};
use uuid::Uuid;

const HASHES: [&str; 2] = [
    "86d66e131692f31711dd84178d4e7b89bba4f6c7d0eae4ed66428b2a5c8718cd",
    "82fd262100e9c2d34ba3bc7d2678fb540497607ae800dcf7f7513a7b761aab9c",
];

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("capture-progress-test-{}", Uuid::new_v4()));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .unwrap();
        Self(std::fs::canonicalize(path).unwrap())
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn write_private(path: &Path, bytes: &[u8]) {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .unwrap()
        .write_all(bytes)
        .unwrap();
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
    root: TestDirectory,
    run: Uuid,
    report: SegmentedRecordingReport,
}

impl Recording {
    fn new(count: u32) -> Self {
        let root = TestDirectory::new();
        let run = Uuid::new_v4();
        let directory = root.0.join(run.to_string());
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory)
            .unwrap();
        let mut total_samples = 0;
        let chunks = (0..count)
            .map(|seq| {
                let bytes = wav(if seq == 0 {
                    &[0, 0, 255, 127]
                } else {
                    &[0, 128]
                });
                let path = directory.join(format!("{seq}.wav"));
                write_private(&path, &bytes);
                let chunk = RecordedChunk {
                    seq,
                    start_sample: total_samples,
                    sample_count: (bytes.len() as u64 - 44) / 2,
                    wav_bytes: bytes.len() as u64,
                    path,
                };
                total_samples += chunk.sample_count;
                chunk
            })
            .collect();
        Self {
            root,
            run,
            report: SegmentedRecordingReport {
                total_samples,
                chunks,
            },
        }
    }

    fn directory(&self) -> PathBuf {
        self.root.0.join(self.run.to_string())
    }

    fn checkpoint(&self) -> PathBuf {
        self.directory().join("capturing.json")
    }

    fn append(&self, index: usize) {
        let chunk = &self.report.chunks[index];
        checkpoint_chunk(&self.root.0, self.run, chunk, &digest(&chunk.path))
            .expect("a valid observed chunk must be durably checkpointed");
    }
}

fn digest(path: &Path) -> String {
    let mut file = std::fs::File::open(path).unwrap();
    let mut hash = Sha256::new();
    let mut buffer = [0; 8192];
    loop {
        let count = file.read(&mut buffer).unwrap();
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    format!("{:x}", hash.finalize())
}

fn assert_chunks(actual: &[RecordedChunk], expected: &[RecordedChunk]) {
    assert_eq!(actual.len(), expected.len());
    for (actual, expected) in actual.iter().zip(expected) {
        assert_eq!(actual.seq, expected.seq);
        assert_eq!(actual.start_sample, expected.start_sample);
        assert_eq!(actual.sample_count, expected.sample_count);
        assert_eq!(actual.wav_bytes, expected.wav_bytes);
        assert_eq!(actual.path, expected.path);
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Entry {
    mode: u32,
    links: u64,
    len: u64,
    prefix: Vec<u8>,
    target: Option<PathBuf>,
}

// Bound reads so duration fixtures can use sparse WAVs without allocating their extent.
fn snapshot(root: &Path) -> BTreeMap<PathBuf, Entry> {
    fn visit(root: &Path, path: &Path, entries: &mut BTreeMap<PathBuf, Entry>) {
        let metadata = std::fs::symlink_metadata(path).unwrap();
        let mut prefix = Vec::new();
        if metadata.is_file() {
            std::fs::File::open(path)
                .unwrap()
                .take(64 * 1024 + 1)
                .read_to_end(&mut prefix)
                .unwrap();
        }
        entries.insert(
            path.strip_prefix(root).unwrap().to_path_buf(),
            Entry {
                mode: metadata.permissions().mode(),
                links: metadata.nlink(),
                len: if metadata.is_file() {
                    metadata.len()
                } else {
                    0
                },
                prefix,
                target: metadata
                    .is_symlink()
                    .then(|| std::fs::read_link(path).unwrap()),
            },
        );
        if metadata.is_dir() {
            for entry in std::fs::read_dir(path).unwrap() {
                visit(root, &entry.unwrap().path(), entries);
            }
        }
    }
    let mut entries = BTreeMap::new();
    visit(root, root, &mut entries);
    entries
}

#[test]
fn capturing_checkpoints_round_trip_atomically_without_authorizing_finalized_recovery() {
    let recording = Recording::new(2);
    let before = snapshot(&recording.root.0);
    assert!(load_capture_checkpoint(&recording.root.0, recording.run)
        .expect("no observed chunks must recover as an empty checkpoint")
        .is_empty());
    assert_eq!(snapshot(&recording.root.0), before);

    recording.append(0);
    let metadata = std::fs::symlink_metadata(recording.checkpoint()).unwrap();
    assert!(metadata.is_file());
    assert_eq!(metadata.permissions().mode() & 0o7777, 0o600);
    assert_eq!(metadata.nlink(), 1);
    let first_bytes = std::fs::read(recording.checkpoint()).unwrap();
    serde_json::from_slice::<serde_json::Value>(&first_bytes).expect("checkpoint must be JSON");
    assert!(std::str::from_utf8(&first_bytes)
        .unwrap()
        .contains(HASHES[0]));
    assert_chunks(
        &load_capture_checkpoint(&recording.root.0, recording.run).unwrap(),
        &recording.report.chunks[..1],
    );
    assert!(load_finalized_run(&recording.root.0, recording.run).is_err());
    assert!(!recording.directory().join("finalized.json").exists());

    let mut previous_snapshot = std::fs::File::open(recording.checkpoint()).unwrap();
    recording.append(1);
    let mut previous_bytes = Vec::new();
    previous_snapshot.read_to_end(&mut previous_bytes).unwrap();
    assert_eq!(
        previous_bytes, first_bytes,
        "an append must replace the checkpoint atomically"
    );
    let bytes = std::fs::read(recording.checkpoint()).unwrap();
    for hash in HASHES {
        assert!(std::str::from_utf8(&bytes).unwrap().contains(hash));
    }
    assert_chunks(
        &load_capture_checkpoint(&recording.root.0, recording.run).unwrap(),
        &recording.report.chunks,
    );
    let after = snapshot(&recording.root.0);
    assert_eq!(after.len(), before.len() + 1, "no staging files may remain");
    for chunk in &recording.report.chunks {
        let path = chunk.path.strip_prefix(&recording.root.0).unwrap();
        assert_eq!(
            after.get(path),
            before.get(path),
            "checkpointing must preserve WAVs"
        );
    }
    recording.append(0);
    recording.append(1);
    assert_eq!(
        snapshot(&recording.root.0),
        after,
        "identical receipts are idempotent"
    );
    assert!(
        load_finalized_run(&recording.root.0, recording.run).is_err(),
        "even all observed WAVs and their checkpoint are not an operator-finalized marker"
    );
    assert_eq!(snapshot(&recording.root.0), after);

    save_finalized_run(recording.run, &recording.report)
        .expect("explicit operator finalization must still work beside capturing evidence");
    let recovered = load_finalized_run(&recording.root.0, recording.run).unwrap();
    assert_eq!(recovered.total_samples, recording.report.total_samples);
    assert_chunks(&recovered.chunks, &recording.report.chunks);
    assert_eq!(std::fs::read(recording.checkpoint()).unwrap(), bytes);
    let finalized = snapshot(&recording.root.0);
    save_finalized_run(recording.run, &recording.report).unwrap();
    assert_eq!(snapshot(&recording.root.0), finalized);
}

#[test]
fn checkpoint_appends_require_contiguous_matching_receipts_and_enforce_inclusive_limits() {
    let recording = Recording::new(2);
    let before = snapshot(&recording.root.0);
    assert!(
        checkpoint_chunk(
            &recording.root.0,
            recording.run,
            &recording.report.chunks[1],
            HASHES[1],
        )
        .is_err(),
        "a first receipt cannot skip sequence zero"
    );
    assert_eq!(snapshot(&recording.root.0), before);
    recording.append(0);
    for case in [
        "seq",
        "offset",
        "count",
        "wav-bytes",
        "digest",
        "malformed-digest",
        "conflict",
    ] {
        let mut chunk = recording.report.chunks[1].clone();
        let mut hash = HASHES[1].to_string();
        match case {
            "seq" => chunk.seq = 2,
            "offset" => chunk.start_sample += 1,
            "count" => chunk.sample_count = 0,
            "wav-bytes" => chunk.wav_bytes += 2,
            "digest" => hash = "0".repeat(64),
            "malformed-digest" => hash = "not-a-sha256".into(),
            "conflict" => {
                chunk = recording.report.chunks[0].clone();
                chunk.path = recording.directory().join("different.wav");
                write_private(
                    &chunk.path,
                    &std::fs::read(&recording.report.chunks[0].path).unwrap(),
                );
                hash = HASHES[0].into();
            }
            _ => unreachable!(),
        }
        let before = snapshot(&recording.root.0);
        assert!(
            checkpoint_chunk(&recording.root.0, recording.run, &chunk, &hash).is_err(),
            "accepted invalid {case}"
        );
        assert_eq!(
            snapshot(&recording.root.0),
            before,
            "{case} must preserve evidence"
        );
        assert_chunks(
            &load_capture_checkpoint(&recording.root.0, recording.run).unwrap(),
            &recording.report.chunks[..1],
        );
    }
    recording.append(1);

    let capped = Recording::new(19);
    for index in 0..18 {
        capped.append(index);
    }
    assert_chunks(
        &load_capture_checkpoint(&capped.root.0, capped.run).unwrap(),
        &capped.report.chunks[..18],
    );
    let before = snapshot(&capped.root.0);
    assert!(checkpoint_chunk(
        &capped.root.0,
        capped.run,
        &capped.report.chunks[18],
        HASHES[1]
    )
    .is_err());
    capped.append(17);
    assert_eq!(
        snapshot(&capped.root.0),
        before,
        "the eighteenth receipt is retryable, but no nineteenth may append"
    );

    let mut duration = Recording::new(18);
    for (index, chunk) in duration.report.chunks.iter_mut().enumerate() {
        chunk.start_sample = index as u64 * 9_600_000;
        chunk.sample_count = 9_600_000 + u64::from(index == 17);
        chunk.wav_bytes = 44 + 2 * chunk.sample_count;
        let mut header = wav(&[]);
        header[4..8].copy_from_slice(&(chunk.wav_bytes as u32 - 8).to_le_bytes());
        header[40..44].copy_from_slice(&(chunk.wav_bytes as u32 - 44).to_le_bytes());
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .open(&chunk.path)
            .unwrap();
        file.set_len(44).unwrap();
        file.set_len(chunk.wav_bytes).unwrap();
        file.write_all(&header).unwrap();
    }
    for index in 0..17 {
        duration.append(index);
    }
    let last = &duration.report.chunks[17];
    let before = snapshot(&duration.root.0);
    assert!(
        checkpoint_chunk(&duration.root.0, duration.run, last, &digest(&last.path)).is_err(),
        "one sample past three hours must reject even when every WAV fits its byte cap"
    );
    assert_eq!(snapshot(&duration.root.0), before);
    let last = &mut duration.report.chunks[17];
    last.sample_count -= 1;
    last.wav_bytes -= 2;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .open(&last.path)
        .unwrap();
    file.set_len(last.wav_bytes).unwrap();
    file.seek(SeekFrom::Start(4)).unwrap();
    file.write_all(&(last.wav_bytes as u32 - 8).to_le_bytes())
        .unwrap();
    file.seek(SeekFrom::Start(40)).unwrap();
    file.write_all(&(last.wav_bytes as u32 - 44).to_le_bytes())
        .unwrap();
    drop(file);
    duration.append(17);
    assert_chunks(
        &load_capture_checkpoint(&duration.root.0, duration.run).unwrap(),
        &duration.report.chunks,
    );
}

#[test]
fn corrupt_truncated_or_foreign_capture_checkpoints_are_rejected_without_deletion() {
    for case in [
        "pcm",
        "header",
        "truncated-wav",
        "missing-wav",
        "digest",
        "foreign-run",
        "truncated-json",
        "forged-json",
    ] {
        let recording = Recording::new(2);
        recording.append(0);
        recording.append(1);
        let second = &recording.report.chunks[1].path;
        match case {
            "pcm" | "header" => {
                let mut bytes = std::fs::read(second).unwrap();
                bytes[if case == "pcm" { 44 } else { 24 }] ^= 1;
                std::fs::write(second, bytes).unwrap();
            }
            "truncated-wav" => std::fs::OpenOptions::new()
                .write(true)
                .open(second)
                .unwrap()
                .set_len(45)
                .unwrap(),
            "missing-wav" => std::fs::remove_file(second).unwrap(),
            "digest" | "foreign-run" => {
                let original = std::fs::read_to_string(recording.checkpoint()).unwrap();
                let changed = if case == "digest" {
                    assert!(original.contains(HASHES[1]));
                    original.replace(HASHES[1], &"0".repeat(64))
                } else {
                    assert!(original.contains(&recording.run.to_string()));
                    original.replace(&recording.run.to_string(), &Uuid::new_v4().to_string())
                };
                std::fs::write(recording.checkpoint(), changed).unwrap();
            }
            "truncated-json" => std::fs::write(recording.checkpoint(), b"{\"version\":").unwrap(),
            "forged-json" => std::fs::write(recording.checkpoint(), b"{}").unwrap(),
            _ => unreachable!(),
        }
        let before = snapshot(&recording.root.0);
        assert!(
            load_capture_checkpoint(&recording.root.0, recording.run).is_err(),
            "recovered {case}"
        );
        assert!(load_finalized_run(&recording.root.0, recording.run).is_err());
        assert_eq!(
            snapshot(&recording.root.0),
            before,
            "{case} must remain for operator recovery"
        );
    }
}

#[test]
fn checkpoints_require_private_canonical_storage_and_never_follow_redirected_evidence() {
    for case in [
        "root-symlink",
        "parent-symlink",
        "dotdot-root",
        "run-symlink",
        "root-mode",
        "run-mode",
        "checkpoint-mode",
        "wav-mode",
        "checkpoint-symlink",
        "wav-symlink",
        "checkpoint-hardlink",
        "wav-hardlink",
    ] {
        let mut recording = Recording::new(2);
        recording.append(0);
        let aliases = TestDirectory::new();
        let mut root = recording.root.0.clone();
        let first = recording.report.chunks[0].path.clone();
        match case {
            "root-symlink" | "parent-symlink" => {
                let alias = aliases.0.join("alias");
                if case == "root-symlink" {
                    symlink(&root, &alias).unwrap();
                    root = alias;
                } else {
                    symlink(root.parent().unwrap(), &alias).unwrap();
                    root = alias.join(root.file_name().unwrap());
                }
            }
            "dotdot-root" => root = root.join("..").join(root.file_name().unwrap()),
            "run-symlink" => {
                let outside = aliases.0.join("run");
                std::fs::rename(recording.directory(), &outside).unwrap();
                symlink(&outside, recording.directory()).unwrap();
            }
            "root-mode" | "run-mode" | "checkpoint-mode" | "wav-mode" => {
                let path = match case {
                    "root-mode" => root.clone(),
                    "run-mode" => recording.directory(),
                    "checkpoint-mode" => recording.checkpoint(),
                    _ => first.clone(),
                };
                std::fs::set_permissions(
                    path,
                    std::fs::Permissions::from_mode(if case == "root-mode" || case == "run-mode" {
                        0o755
                    } else {
                        0o644
                    }),
                )
                .unwrap();
            }
            "checkpoint-symlink" | "wav-symlink" => {
                let path = if case == "checkpoint-symlink" {
                    recording.checkpoint()
                } else {
                    first.clone()
                };
                let outside = aliases.0.join("evidence");
                std::fs::rename(&path, &outside).unwrap();
                symlink(&outside, path).unwrap();
            }
            "checkpoint-hardlink" | "wav-hardlink" => {
                let path = if case == "checkpoint-hardlink" {
                    recording.checkpoint()
                } else {
                    first.clone()
                };
                std::fs::hard_link(path, aliases.0.join("evidence")).unwrap();
            }
            _ => unreachable!(),
        }
        recording.report.chunks[1].path = root.join(recording.run.to_string()).join("1.wav");
        let before = snapshot(&recording.root.0);
        let outside_before = snapshot(&aliases.0);
        assert!(
            load_capture_checkpoint(&root, recording.run).is_err(),
            "load accepted {case}"
        );
        assert!(
            checkpoint_chunk(&root, recording.run, &recording.report.chunks[1], HASHES[1]).is_err(),
            "append accepted {case}"
        );
        assert_eq!(
            snapshot(&recording.root.0),
            before,
            "{case} changed spool evidence"
        );
        assert_eq!(
            snapshot(&aliases.0),
            outside_before,
            "{case} changed redirected evidence"
        );
    }

    let recording = Recording::new(2);
    recording.append(0);
    for path in [
        recording.root.0.join("outside.wav"),
        recording
            .directory()
            .join("..")
            .join(recording.run.to_string())
            .join("1.wav"),
    ] {
        if !path.exists() {
            write_private(&path, &wav(&[0, 128]));
        }
        let mut chunk = recording.report.chunks[1].clone();
        chunk.path = path;
        let before = snapshot(&recording.root.0);
        assert!(checkpoint_chunk(&recording.root.0, recording.run, &chunk, HASHES[1]).is_err());
        assert_eq!(snapshot(&recording.root.0), before);
    }
}
