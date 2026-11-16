use capture_agent::{
    segmented_recording::{RecordedChunk, SegmentedRecordingReport},
    spool::{discard_finalized_run, load_finalized_run, save_finalized_run},
};
use std::{
    collections::BTreeMap,
    io::Write,
    os::unix::fs::{symlink, DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};
use uuid::Uuid;

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("capture-discard-test-{}", Uuid::new_v4()));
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
    run: Uuid,
    directory: PathBuf,
    report: SegmentedRecordingReport,
}

impl Recording {
    fn new(root: &Path) -> Self {
        let run = Uuid::new_v4();
        let directory = root.join(run.to_string());
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory)
            .unwrap();
        let chunks = (0..2)
            .map(|seq| {
                let path = directory.join(format!("{seq}.wav"));
                let bytes = wav(&[seq as u8, 0]);
                write_private(&path, &bytes);
                RecordedChunk {
                    seq,
                    start_sample: u64::from(seq),
                    sample_count: 1,
                    wav_bytes: bytes.len() as u64,
                    path,
                }
            })
            .collect();
        Self {
            run,
            directory,
            report: SegmentedRecordingReport {
                total_samples: 2,
                chunks,
            },
        }
    }

    fn finalize(&self, root: &Path) {
        save_finalized_run(self.run, &self.report).expect("fixture must finalize real valid WAVs");
        load_finalized_run(root, self.run).expect("fixture must be recoverable before discard");
    }

    fn manifest(&self) -> PathBuf {
        self.directory.join("finalized.json")
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Entry {
    mode: u32,
    bytes: Option<Vec<u8>>,
    link: Option<PathBuf>,
}

fn snapshot(root: &Path) -> BTreeMap<PathBuf, Entry> {
    fn visit(root: &Path, path: &Path, result: &mut BTreeMap<PathBuf, Entry>) {
        let metadata = std::fs::symlink_metadata(path).unwrap();
        result.insert(
            path.strip_prefix(root).unwrap().to_path_buf(),
            Entry {
                mode: metadata.permissions().mode(),
                bytes: metadata.is_file().then(|| std::fs::read(path).unwrap()),
                link: metadata
                    .is_symlink()
                    .then(|| std::fs::read_link(path).unwrap()),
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

#[test]
fn explicit_discard_removes_only_the_finalized_run_and_missing_run_is_idempotent() {
    let root = TestDirectory::new();
    let recording = Recording::new(&root.0);
    let sibling = Recording::new(&root.0);
    recording.finalize(&root.0);
    sibling.finalize(&root.0);
    write_private(
        &root.0.join("operator-evidence.txt"),
        b"retain this evidence",
    );
    let before = snapshot(&root.0);
    let selected = PathBuf::from(recording.run.to_string());
    let expected = before
        .into_iter()
        .filter(|(path, _)| !path.starts_with(&selected))
        .collect::<BTreeMap<_, _>>();

    discard_finalized_run(&root.0, recording.run)
        .expect("explicit discard must remove a validated finalized run");
    assert!(
        std::fs::symlink_metadata(&recording.directory).is_err(),
        "the selected run directory must be removed"
    );
    assert_eq!(
        snapshot(&root.0),
        expected,
        "siblings must remain unchanged"
    );
    load_finalized_run(&root.0, sibling.run).expect("sibling recording must remain recoverable");

    for run in [recording.run, Uuid::new_v4()] {
        discard_finalized_run(&root.0, run)
            .expect("an absent valid run must allow retry after a lost discard response");
        assert_eq!(snapshot(&root.0), expected);
    }
}

#[test]
fn invalid_or_changed_evidence_is_rejected_before_any_file_is_removed() {
    for case in [
        "nil-id",
        "no-marker",
        "pending-marker",
        "invalid-marker",
        "wrong-run",
        "changed-pcm",
        "invalid-wav",
        "missing-wav",
        "readable-root",
        "writable-root",
        "readable-run",
        "writable-run",
        "readable-manifest",
        "writable-wav",
        "hardlinked-wav",
    ] {
        let root = TestDirectory::new();
        let recording = Recording::new(&root.0);
        let sibling = Recording::new(&root.0);
        recording.finalize(&root.0);
        sibling.finalize(&root.0);
        let mut run = recording.run;
        let last = &recording.report.chunks[1].path;
        match case {
            "nil-id" => run = Uuid::nil(),
            "no-marker" => std::fs::remove_file(recording.manifest()).unwrap(),
            "pending-marker" => std::fs::rename(
                recording.manifest(),
                recording.directory.join("finalized.json.pending"),
            )
            .unwrap(),
            "invalid-marker" => std::fs::write(recording.manifest(), b"{}").unwrap(),
            "wrong-run" => {
                let text = std::fs::read_to_string(recording.manifest()).unwrap();
                assert!(text.contains(&recording.run.to_string()));
                std::fs::write(
                    recording.manifest(),
                    text.replace(&recording.run.to_string(), &Uuid::new_v4().to_string()),
                )
                .unwrap();
            }
            "changed-pcm" | "invalid-wav" => {
                let mut bytes = std::fs::read(last).unwrap();
                bytes[if case == "changed-pcm" { 44 } else { 0 }] ^= 1;
                std::fs::write(last, bytes).unwrap();
            }
            "missing-wav" => std::fs::remove_file(last).unwrap(),
            "readable-root" | "writable-root" | "readable-run" | "writable-run"
            | "readable-manifest" | "writable-wav" => {
                let path = match case {
                    "readable-root" | "writable-root" => root.0.clone(),
                    "readable-run" | "writable-run" => recording.directory.clone(),
                    "readable-manifest" => recording.manifest(),
                    _ => last.clone(),
                };
                let mode = match case {
                    "readable-root" | "readable-run" => 0o755,
                    "writable-root" | "writable-run" => 0o777,
                    "readable-manifest" => 0o644,
                    _ => 0o666,
                };
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
            }
            "hardlinked-wav" => {
                std::fs::hard_link(last, root.0.join("retained.wav")).unwrap();
            }
            _ => unreachable!(),
        }
        let before = snapshot(&root.0);
        assert!(
            load_finalized_run(&root.0, run).is_err(),
            "fixture {case} must fail the existing finalized-run validation"
        );
        assert!(
            discard_finalized_run(&root.0, run).is_err(),
            "discard accepted {case}"
        );
        if matches!(case, "readable-root" | "writable-root") {
            assert!(
                discard_finalized_run(&root.0, Uuid::new_v4()).is_err(),
                "missing-run idempotency must not bypass {case} validation"
            );
        }
        assert_eq!(
            snapshot(&root.0),
            before,
            "{case} must preserve all evidence, including earlier valid chunks and siblings"
        );
    }
}

#[test]
fn symlinks_and_noncanonical_roots_cannot_redirect_discard_or_remove_evidence() {
    for case in [
        "root-symlink",
        "parent-symlink",
        "noncanonical-root",
        "missing-root",
        "root-file",
        "run-symlink",
        "manifest-symlink",
        "chunk-symlink",
    ] {
        let root = TestDirectory::new();
        let outside = TestDirectory::new();
        let recording = Recording::new(&root.0);
        let sibling = Recording::new(&root.0);
        recording.finalize(&root.0);
        sibling.finalize(&root.0);
        write_private(
            &outside.0.join("sentinel"),
            b"outside evidence must survive",
        );
        let mut selected_root = root.0.clone();
        match case {
            "root-symlink" => {
                selected_root = outside.0.join("spool");
                symlink(&root.0, &selected_root).unwrap();
            }
            "parent-symlink" => {
                let alias = outside.0.join("parent");
                symlink(root.0.parent().unwrap(), &alias).unwrap();
                selected_root = alias.join(root.0.file_name().unwrap());
            }
            "noncanonical-root" => {
                selected_root = root.0.join("..").join(root.0.file_name().unwrap());
            }
            "missing-root" => selected_root = outside.0.join("absent-spool"),
            "root-file" => selected_root = outside.0.join("sentinel"),
            "run-symlink" => {
                let target = outside.0.join("run");
                std::fs::rename(&recording.directory, &target).unwrap();
                symlink(&target, &recording.directory).unwrap();
            }
            "manifest-symlink" | "chunk-symlink" => {
                let path = if case == "manifest-symlink" {
                    recording.manifest()
                } else {
                    recording.report.chunks[1].path.clone()
                };
                let target = outside.0.join(path.file_name().unwrap());
                std::fs::rename(&path, &target).unwrap();
                symlink(&target, &path).unwrap();
            }
            _ => unreachable!(),
        }
        let before = snapshot(&root.0);
        let outside_before = snapshot(&outside.0);
        assert!(
            load_finalized_run(&selected_root, recording.run).is_err(),
            "fixture {case} must fail the existing finalized-run validation"
        );
        assert!(
            discard_finalized_run(&selected_root, recording.run).is_err(),
            "discard accepted {case}"
        );
        if matches!(
            case,
            "root-symlink" | "parent-symlink" | "noncanonical-root" | "missing-root" | "root-file"
        ) {
            assert!(
                discard_finalized_run(&selected_root, Uuid::new_v4()).is_err(),
                "missing-run idempotency must not bypass {case} validation"
            );
        }
        assert_eq!(snapshot(&root.0), before, "{case} changed spool evidence");
        assert_eq!(
            snapshot(&outside.0),
            outside_before,
            "{case} changed evidence outside the selected run"
        );
    }
}
