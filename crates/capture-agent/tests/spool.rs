use capture_agent::{
    segmented_recording::{RecordedChunk, SegmentedRecordingReport},
    spool::{admit_recording, load_finalized_run, save_finalized_run},
};
use std::{
    collections::BTreeMap,
    io::{Read, Seek, SeekFrom, Write},
    os::unix::fs::{symlink, DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};
use uuid::Uuid;

const MAX_WAV_BYTES: u64 = 20 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MAX_RESERVED_BYTES: u64 = 346 * 1024 * 1024;
const MAX_SPOOL_BYTES: u64 = 512 * 1024 * 1024;
// Full-WAV digests independently specified by the existing chunk-upload fixtures.
const HASHES: [&str; 2] = [
    "86d66e131692f31711dd84178d4e7b89bba4f6c7d0eae4ed66428b2a5c8718cd",
    "82fd262100e9c2d34ba3bc7d2678fb540497607ae800dcf7f7513a7b761aab9c",
];

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("capture-spool-test-{}", Uuid::new_v4()));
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

    fn manifest(&self) -> PathBuf {
        self.directory().join("finalized.json")
    }
}

fn resize_chunk(recording: &mut Recording, index: usize, sample_count: u64) {
    let chunk = &mut recording.report.chunks[index];
    chunk.sample_count = sample_count;
    chunk.wav_bytes = 44 + sample_count * 2;
    let mut header = wav(&[]);
    header[4..8].copy_from_slice(&(36 + sample_count as u32 * 2).to_le_bytes());
    header[40..44].copy_from_slice(&(sample_count as u32 * 2).to_le_bytes());
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .open(&chunk.path)
        .unwrap();
    file.set_len(44).unwrap();
    file.set_len(chunk.wav_bytes).unwrap();
    file.seek(SeekFrom::Start(0)).unwrap();
    file.write_all(&header).unwrap();
    let mut next = 0;
    for chunk in &mut recording.report.chunks {
        chunk.start_sample = next;
        next += chunk.sample_count;
    }
    recording.report.total_samples = next;
}

#[derive(Debug, PartialEq, Eq)]
struct Entry {
    mode: u32,
    len: u64,
    prefix: Vec<u8>,
    link: Option<PathBuf>,
}

// Sparse boundary fixtures are inspected without reading their zero-filled extent.
fn snapshot(root: &Path) -> BTreeMap<PathBuf, Entry> {
    fn visit(root: &Path, path: &Path, result: &mut BTreeMap<PathBuf, Entry>) {
        let metadata = std::fs::symlink_metadata(path).unwrap();
        let mut prefix = Vec::new();
        if metadata.is_file() {
            std::fs::File::open(path)
                .unwrap()
                .take(MAX_MANIFEST_BYTES + 1)
                .read_to_end(&mut prefix)
                .unwrap();
        }
        let link = metadata
            .is_symlink()
            .then(|| std::fs::read_link(path).unwrap());
        result.insert(
            path.strip_prefix(root).unwrap().to_path_buf(),
            Entry {
                mode: metadata.permissions().mode(),
                len: if metadata.is_file() {
                    metadata.len()
                } else {
                    0
                },
                prefix,
                link,
            },
        );
        if metadata.is_dir() {
            for entry in std::fs::read_dir(path).unwrap() {
                visit(root, &entry.unwrap().path(), result);
            }
        }
    }
    let mut result = BTreeMap::new();
    visit(root, root, &mut result);
    result
}

fn assert_report(actual: &SegmentedRecordingReport, expected: &SegmentedRecordingReport) {
    assert_eq!(actual.total_samples, expected.total_samples);
    assert_eq!(actual.chunks.len(), expected.chunks.len());
    for (actual, expected) in actual.chunks.iter().zip(&expected.chunks) {
        assert_eq!(actual.seq, expected.seq);
        assert_eq!(actual.start_sample, expected.start_sample);
        assert_eq!(actual.sample_count, expected.sample_count);
        assert_eq!(actual.wav_bytes, expected.wav_bytes);
        assert_eq!(actual.path, expected.path);
    }
}

#[test]
fn explicit_finalization_round_trips_private_manifest_and_is_immutable_but_idempotent() {
    for count in [2, 18] {
        let recording = Recording::new(count);
        let before = snapshot(&recording.root.0);
        assert!(load_finalized_run(&recording.root.0, recording.run).is_err());
        assert_eq!(snapshot(&recording.root.0), before);
        save_finalized_run(recording.run, &recording.report)
            .expect("explicit operator-finalized audio must be durably saved");
        let manifest = recording.manifest();
        let metadata = std::fs::symlink_metadata(&manifest).unwrap();
        assert!(
            metadata.is_file(),
            "finalized evidence must be a regular file"
        );
        assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
        assert!(metadata.len() > 0 && metadata.len() <= MAX_MANIFEST_BYTES);
        let bytes = std::fs::read(&manifest).unwrap();
        serde_json::from_slice::<serde_json::Value>(&bytes).expect("manifest must be valid JSON");
        let text = std::str::from_utf8(&bytes).unwrap();
        for digest in HASHES {
            assert!(
                text.contains(digest),
                "manifest must retain the full-WAV digest"
            );
        }
        let after = snapshot(&recording.root.0);
        assert_eq!(after.len(), before.len() + 1, "no staging file may remain");
        for (path, entry) in &before {
            if !path.as_os_str().is_empty() && path != Path::new(&recording.run.to_string()) {
                assert_eq!(
                    after.get(path),
                    Some(entry),
                    "saving must preserve every WAV"
                );
            }
        }
        assert_report(
            &load_finalized_run(&recording.root.0, recording.run).unwrap(),
            &recording.report,
        );
        save_finalized_run(recording.run, &recording.report)
            .expect("repeating the identical finalization must succeed");
        assert_eq!(snapshot(&recording.root.0), after);
        let first = &recording.report.chunks[0];
        let changed = SegmentedRecordingReport {
            total_samples: first.sample_count,
            chunks: vec![RecordedChunk {
                seq: first.seq,
                start_sample: first.start_sample,
                sample_count: first.sample_count,
                wav_bytes: first.wav_bytes,
                path: first.path.clone(),
            }],
        };
        assert!(
            save_finalized_run(recording.run, &changed).is_err(),
            "a different valid report must not replace finalized evidence"
        );
        assert_eq!(snapshot(&recording.root.0), after);
        assert_report(
            &load_finalized_run(&recording.root.0, recording.run).unwrap(),
            &recording.report,
        );
    }
    let mut boundary = Recording::new(1);
    resize_chunk(&mut boundary, 0, (MAX_WAV_BYTES - 44) / 2);
    save_finalized_run(boundary.run, &boundary.report)
        .expect("a valid WAV exactly at 20 MiB must fit");
    assert_report(
        &load_finalized_run(&boundary.root.0, boundary.run).unwrap(),
        &boundary.report,
    );
}

#[test]
fn invalid_reports_wavs_and_chunk_paths_cannot_publish_or_remove_evidence() {
    for case in [
        "riff",
        "riff-length",
        "format",
        "channels",
        "sample-rate",
        "byte-rate",
        "alignment",
        "bits",
        "data-length",
        "truncated",
        "empty-wav",
        "odd-pcm",
        "oversize",
        "seq",
        "offset",
        "count",
        "wav-bytes",
        "total",
        "duration",
        "overflow",
        "empty-report",
        "nineteen-chunks",
        "outside",
        "symlink",
        "directory",
        "nested",
        "dotdot",
        "wrong-run",
    ] {
        let mut recording = Recording::new(match case {
            "nineteen-chunks" => 19,
            "duration" => 18,
            _ => 2,
        });
        let second = recording.report.chunks[1].path.clone();
        match case {
            "riff" | "riff-length" | "format" | "channels" | "sample-rate" | "byte-rate"
            | "alignment" | "bits" | "data-length" => {
                let offset = match case {
                    "riff" => 0,
                    "riff-length" => 4,
                    "format" => 20,
                    "channels" => 22,
                    "sample-rate" => 24,
                    "byte-rate" => 28,
                    "alignment" => 32,
                    "bits" => 34,
                    _ => 40,
                };
                let mut bytes = std::fs::read(&second).unwrap();
                bytes[offset] ^= 1;
                std::fs::write(&second, bytes).unwrap();
            }
            "truncated" => std::fs::OpenOptions::new()
                .write(true)
                .open(&second)
                .unwrap()
                .set_len(45)
                .unwrap(),
            "empty-wav" | "odd-pcm" => {
                let bytes = wav(if case == "odd-pcm" { &[1] } else { &[] });
                std::fs::write(&second, &bytes).unwrap();
                recording.report.chunks[1].wav_bytes = bytes.len() as u64;
                recording.report.chunks[1].sample_count = 0;
                recording.report.total_samples = 2;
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
            "duration" => {
                for index in 0..18 {
                    resize_chunk(&mut recording, index, 9_600_000 + u64::from(index == 17));
                }
            }
            "overflow" => recording.report.chunks[1].sample_count = u64::MAX,
            "empty-report" => {
                recording.report.chunks.clear();
                recording.report.total_samples = 0;
            }
            "nineteen-chunks" => {}
            "outside" => {
                let outside = recording.root.0.join("outside.wav");
                write_private(&outside, &wav(&[0, 128]));
                recording.report.chunks[1].path = outside;
            }
            "symlink" => {
                let alias = recording.directory().join("alias.wav");
                symlink(&second, &alias).unwrap();
                recording.report.chunks[1].path = alias;
            }
            "directory" => recording.report.chunks[1].path = recording.directory(),
            "nested" => {
                let directory = recording.directory().join("nested");
                std::fs::create_dir(&directory).unwrap();
                let path = directory.join("1.wav");
                write_private(&path, &wav(&[0, 128]));
                recording.report.chunks[1].path = path;
            }
            "dotdot" => {
                recording.report.chunks[1].path = recording
                    .directory()
                    .join("..")
                    .join(recording.run.to_string())
                    .join("1.wav")
            }
            "wrong-run" => {
                let other = recording.root.0.join(Uuid::new_v4().to_string());
                std::fs::rename(recording.directory(), &other).unwrap();
                for chunk in &mut recording.report.chunks {
                    chunk.path = other.join(chunk.path.file_name().unwrap());
                }
            }
            _ => unreachable!(),
        }
        let before = snapshot(&recording.root.0);
        assert!(
            save_finalized_run(recording.run, &recording.report).is_err(),
            "accepted invalid {case}"
        );
        assert_eq!(
            snapshot(&recording.root.0),
            before,
            "{case} must not delete, overwrite, or publish anything"
        );
    }
}

#[test]
fn recovery_rejects_corrupt_forged_or_redirected_evidence_without_mutating_it() {
    for case in [
        "pcm",
        "header",
        "truncated-wav",
        "digest",
        "wrong-run",
        "forged",
        "truncated-manifest",
        "oversize-manifest",
        "wav-symlink",
        "missing-wav",
        "manifest-symlink",
        "manifest-directory",
    ] {
        let recording = Recording::new(2);
        save_finalized_run(recording.run, &recording.report)
            .expect("fixture must finalize before corruption");
        let manifest = recording.manifest();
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
            "digest" | "wrong-run" => {
                let original = std::fs::read_to_string(&manifest).unwrap();
                let changed = if case == "digest" {
                    assert!(original.contains(HASHES[1]));
                    original.replace(HASHES[1], &"0".repeat(64))
                } else {
                    assert!(original.contains(&recording.run.to_string()));
                    original.replace(&recording.run.to_string(), &Uuid::new_v4().to_string())
                };
                std::fs::write(&manifest, changed).unwrap();
            }
            "forged" => std::fs::write(&manifest, b"{}").unwrap(),
            "truncated-manifest" => std::fs::write(&manifest, b"{\"version\":").unwrap(),
            "oversize-manifest" => std::fs::OpenOptions::new()
                .write(true)
                .open(&manifest)
                .unwrap()
                .set_len(MAX_MANIFEST_BYTES + 1)
                .unwrap(),
            "wav-symlink" => {
                let outside = recording.root.0.join("outside.wav");
                std::fs::rename(second, &outside).unwrap();
                symlink(&outside, second).unwrap();
            }
            "missing-wav" => std::fs::remove_file(second).unwrap(),
            "manifest-symlink" => {
                let outside = recording.root.0.join("outside.json");
                std::fs::rename(&manifest, &outside).unwrap();
                symlink(&outside, &manifest).unwrap();
            }
            "manifest-directory" => {
                std::fs::remove_file(&manifest).unwrap();
                std::fs::create_dir(&manifest).unwrap();
            }
            _ => unreachable!(),
        }
        let before = snapshot(&recording.root.0);
        assert!(
            load_finalized_run(&recording.root.0, recording.run).is_err(),
            "recovered invalid {case}"
        );
        assert!(
            save_finalized_run(recording.run, &recording.report).is_err(),
            "save must not repair or replace {case}"
        );
        assert_eq!(
            snapshot(&recording.root.0),
            before,
            "{case} must remain untouched for operator recovery"
        );
    }
}

#[test]
fn unsafe_roots_and_run_symlinks_are_rejected_without_following_or_changing_them() {
    for case in [
        "root-symlink",
        "run-symlink",
        "readable-root",
        "writable-root",
        "readable-run",
        "writable-run",
        "parent-symlink",
    ] {
        let mut recording = Recording::new(2);
        save_finalized_run(recording.run, &recording.report)
            .expect("fixture must finalize before redirecting its path");
        let aliases = TestDirectory::new();
        let mut root = recording.root.0.clone();
        match case {
            "root-symlink" => {
                root = aliases.0.join("spool");
                symlink(&recording.root.0, &root).unwrap();
                for chunk in &mut recording.report.chunks {
                    chunk.path = root
                        .join(recording.run.to_string())
                        .join(chunk.path.file_name().unwrap());
                }
            }
            "run-symlink" => {
                let outside = aliases.0.join("run");
                std::fs::rename(recording.directory(), &outside).unwrap();
                symlink(&outside, recording.directory()).unwrap();
            }
            "readable-root" | "writable-root" => std::fs::set_permissions(
                &root,
                std::fs::Permissions::from_mode(if case == "readable-root" {
                    0o755
                } else {
                    0o777
                }),
            )
            .unwrap(),
            "readable-run" | "writable-run" => std::fs::set_permissions(
                recording.directory(),
                std::fs::Permissions::from_mode(if case == "readable-run" { 0o755 } else { 0o777 }),
            )
            .unwrap(),
            "parent-symlink" => {
                let alias = aliases.0.join("parent");
                symlink(recording.root.0.parent().unwrap(), &alias).unwrap();
                root = alias.join(recording.root.0.file_name().unwrap());
                for chunk in &mut recording.report.chunks {
                    chunk.path = root
                        .join(recording.run.to_string())
                        .join(chunk.path.file_name().unwrap());
                }
            }
            _ => unreachable!(),
        }
        let before = snapshot(&recording.root.0);
        let outside_before = snapshot(&aliases.0);
        assert!(
            save_finalized_run(recording.run, &recording.report).is_err(),
            "save accepted {case}"
        );
        assert!(
            load_finalized_run(&root, recording.run).is_err(),
            "recovery accepted {case}"
        );
        assert!(
            admit_recording(&root, 1).is_err(),
            "admission accepted {case}"
        );
        assert_eq!(snapshot(&recording.root.0), before);
        assert_eq!(snapshot(&aliases.0), outside_before);
    }
    let root = TestDirectory::new();
    let file = root.0.join("not-a-directory");
    write_private(&file, b"unrelated existing evidence");
    let before = snapshot(&root.0);
    assert!(admit_recording(&file, 1).is_err());
    assert!(load_finalized_run(&file, Uuid::new_v4()).is_err());
    assert_eq!(snapshot(&root.0), before);
}

#[test]
fn admission_counts_all_nested_file_bytes_at_the_inclusive_cap_and_never_evicts() {
    for reserved in [1, MAX_RESERVED_BYTES] {
        let root = TestDirectory::new();
        let empty = snapshot(&root.0);
        admit_recording(&root.0, reserved)
            .expect("a private empty spool has room for a valid reservation");
        for invalid in [0, MAX_RESERVED_BYTES + 1, u64::MAX] {
            assert!(
                admit_recording(&root.0, invalid).is_err(),
                "accepted invalid reservation {invalid}"
            );
            assert_eq!(snapshot(&root.0), empty);
        }
        let directory = root.0.join(Uuid::new_v4().to_string());
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory)
            .unwrap();
        let evidence = b"existing finalized evidence";
        write_private(&directory.join("finalized.json"), evidence);
        write_private(&root.0.join("unfinished.wav"), b"unfinished");
        let filler = directory.join("retained.wav");
        write_private(&filler, b"");
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(&filler)
            .unwrap();
        let filler_bytes = MAX_SPOOL_BYTES - reserved - evidence.len() as u64 - 10;
        file.set_len(filler_bytes).unwrap();
        let before = snapshot(&root.0);
        admit_recording(&root.0, reserved)
            .expect("existing file bytes plus reservation equal to 512 MiB must fit");
        assert_eq!(snapshot(&root.0), before);
        file.set_len(filler_bytes + 1).unwrap();
        let overflow = snapshot(&root.0);
        assert!(
            admit_recording(&root.0, reserved).is_err(),
            "one byte over the cap must reject before capture"
        );
        assert_eq!(
            snapshot(&root.0),
            overflow,
            "overflow must not evict any existing recording"
        );
        for invalid in [0, MAX_RESERVED_BYTES + 1, u64::MAX] {
            assert!(
                admit_recording(&root.0, invalid).is_err(),
                "accepted invalid reservation {invalid}"
            );
            assert_eq!(snapshot(&root.0), overflow);
        }
    }
}

#[test]
fn complete_wavs_or_unfinished_manifests_are_not_finalization_evidence() {
    let recording = Recording::new(2);
    write_private(&recording.directory().join("unfinished.wav"), &[0; 44]);
    write_private(
        &recording.directory().join("capture-progress.json"),
        b"{\"phase\":\"capturing\"}",
    );
    let before = snapshot(&recording.root.0);
    assert!(
        load_finalized_run(&recording.root.0, recording.run).is_err(),
        "complete WAVs alone must not authorize crash recovery"
    );
    assert_eq!(snapshot(&recording.root.0), before);
    save_finalized_run(recording.run, &recording.report)
        .expect("only an explicit finalized save may publish evidence");
    std::fs::rename(
        recording.manifest(),
        recording.directory().join("finalized.json.pending"),
    )
    .unwrap();
    let pending = snapshot(&recording.root.0);
    assert!(
        load_finalized_run(&recording.root.0, recording.run).is_err(),
        "a temporary manifest must not authorize recovery"
    );
    assert_eq!(snapshot(&recording.root.0), pending);
}
