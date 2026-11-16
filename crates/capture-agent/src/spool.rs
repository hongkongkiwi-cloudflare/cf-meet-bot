use crate::segmented_recording::{RecordedChunk, SegmentedRecordingReport};
use anyhow::{bail, ensure, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    ffi::{CString, OsStr},
    fs::{File, OpenOptions},
    io::{Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{
            ffi::OsStrExt,
            fs::{MetadataExt, OpenOptionsExt},
        },
    },
    path::{Component, Path},
};
use uuid::Uuid;

const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MAX_WAV_BYTES: u64 = 20 * 1024 * 1024;
const MAX_SAMPLES: u64 = 172_800_000;
const MAX_SPOOL_BYTES: u64 = 512 * 1024 * 1024;
const FINALIZED: &str = "finalized.json";

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u32,
    state: String,
    run_id: Uuid,
    total_samples: u64,
    chunks: Vec<Chunk>,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Chunk {
    seq: u32,
    start_sample: u64,
    sample_count: u64,
    wav_bytes: u64,
    filename: String,
    sha256: String,
}

fn valid_id(id: Uuid) -> Result<()> {
    ensure!(
        (1..=8).contains(&(id.as_bytes()[6] >> 4)) && id.as_bytes()[8] & 0xc0 == 0x80,
        "invalid recording UUID"
    );
    Ok(())
}

fn private_metadata(file: &File, directory: bool) -> Result<std::fs::Metadata> {
    let metadata = file.metadata()?;
    ensure!(
        metadata.uid() == unsafe { libc::geteuid() }
            && metadata.mode() & 0o7777 == if directory { 0o700 } else { 0o600 }
            && if directory {
                metadata.is_dir()
            } else {
                metadata.is_file() && metadata.nlink() == 1
            },
        "recording storage must be private and owned"
    );
    Ok(metadata)
}

fn open_root(root: &Path) -> Result<File> {
    ensure!(
        root.is_absolute()
            && !root
                .components()
                .any(|part| matches!(part, Component::ParentDir | Component::CurDir))
            && std::fs::canonicalize(root)? == root,
        "recording root must be canonical"
    );
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(root)?;
    private_metadata(&file, true)?;
    Ok(file)
}

fn open_child(directory: &File, name: &OsStr, is_directory: bool) -> Result<File> {
    ensure!(
        Path::new(name).components().count() == 1
            && matches!(
                Path::new(name).components().next(),
                Some(Component::Normal(_))
            ),
        "invalid recording filename"
    );
    let name = CString::new(name.as_bytes())?;
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY
                | libc::O_NOFOLLOW
                | libc::O_NONBLOCK
                | libc::O_CLOEXEC
                | if is_directory { libc::O_DIRECTORY } else { 0 },
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let file = unsafe { File::from_raw_fd(fd) };
    private_metadata(&file, is_directory)?;
    Ok(file)
}

fn wav_digest(directory: &File, chunk: &RecordedChunk) -> Result<String> {
    let mut file = open_child(
        directory,
        chunk
            .path
            .file_name()
            .ok_or_else(|| anyhow::anyhow!("missing chunk filename"))?,
        false,
    )?;
    ensure!(
        file.metadata()?.len() == chunk.wav_bytes,
        "WAV size changed"
    );
    let mut header = [0; 44];
    file.read_exact(&mut header)?;
    ensure!(
        &header[..4] == b"RIFF"
            && header[4..8] == (chunk.wav_bytes as u32 - 8).to_le_bytes()
            && &header[8..40]
                == b"WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data"
            && header[40..44] == (chunk.wav_bytes as u32 - 44).to_le_bytes(),
        "invalid PCM WAV header"
    );
    let mut digest = Sha256::new();
    digest.update(header);
    let mut bytes = 44u64;
    let mut buffer = [0; 8192];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        bytes += count as u64;
        ensure!(bytes <= chunk.wav_bytes, "WAV grew during validation");
        digest.update(&buffer[..count]);
    }
    ensure!(bytes == chunk.wav_bytes, "WAV truncated during validation");
    file.sync_all()?;
    Ok(format!("{:x}", digest.finalize()))
}

fn describe(
    run_id: Uuid,
    report: &SegmentedRecordingReport,
    parent: &Path,
    directory: &File,
) -> Result<Manifest> {
    valid_id(run_id)?;
    ensure!(
        (1..=18).contains(&report.chunks.len())
            && (1..=MAX_SAMPLES).contains(&report.total_samples),
        "invalid recording bounds"
    );
    let mut end = 0u64;
    let mut names = HashSet::new();
    let mut chunks = Vec::with_capacity(report.chunks.len());
    for (seq, chunk) in report.chunks.iter().enumerate() {
        ensure!(
            chunk.seq as usize == seq
                && chunk.start_sample == end
                && chunk.sample_count > 0
                && chunk
                    .sample_count
                    .checked_mul(2)
                    .and_then(|n| n.checked_add(44))
                    == Some(chunk.wav_bytes)
                && (46..=MAX_WAV_BYTES).contains(&chunk.wav_bytes)
                && chunk.path.parent() == Some(parent),
            "invalid chunk metadata"
        );
        let filename = chunk
            .path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| anyhow::anyhow!("invalid chunk filename"))?;
        ensure!(
            filename.ends_with(".wav") && names.insert(filename),
            "invalid or duplicate chunk filename"
        );
        end = end
            .checked_add(chunk.sample_count)
            .ok_or_else(|| anyhow::anyhow!("sample count overflow"))?;
        ensure!(end <= MAX_SAMPLES, "recording duration exceeded");
        chunks.push(Chunk {
            seq: chunk.seq,
            start_sample: chunk.start_sample,
            sample_count: chunk.sample_count,
            wav_bytes: chunk.wav_bytes,
            filename: filename.into(),
            sha256: wav_digest(directory, chunk)?,
        });
    }
    ensure!(end == report.total_samples, "recording total mismatch");
    Ok(Manifest {
        version: 1,
        state: "operator_finalized".into(),
        run_id,
        total_samples: end,
        chunks,
    })
}

fn read_manifest(directory: &File) -> Result<Manifest> {
    let file = open_child(directory, OsStr::new(FINALIZED), false)?;
    ensure!(
        (1..=MAX_MANIFEST_BYTES).contains(&file.metadata()?.len()),
        "invalid finalized manifest size"
    );
    let mut bytes = Vec::new();
    file.take(MAX_MANIFEST_BYTES + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_MANIFEST_BYTES,
        "finalized manifest grew"
    );
    Ok(serde_json::from_slice(&bytes)?)
}

pub fn save_finalized_run(run_id: Uuid, report: &SegmentedRecordingReport) -> Result<()> {
    valid_id(run_id)?;
    let parent = report
        .chunks
        .first()
        .and_then(|chunk| chunk.path.parent())
        .ok_or_else(|| anyhow::anyhow!("empty recording"))?;
    ensure!(
        parent.file_name().and_then(|name| name.to_str()) == Some(&run_id.to_string()),
        "recording UUID path mismatch"
    );
    let root = parent
        .parent()
        .ok_or_else(|| anyhow::anyhow!("missing recording root"))?;
    let root_file = open_root(root)?;
    let directory = open_child(&root_file, OsStr::new(&run_id.to_string()), true)?;
    let manifest = describe(run_id, report, parent, &directory)?;
    let bytes = serde_json::to_vec(&manifest)?;
    ensure!(
        bytes.len() as u64 <= MAX_MANIFEST_BYTES,
        "finalized manifest too large"
    );
    // Existing evidence is never repaired or replaced, even when corrupted.
    match std::fs::symlink_metadata(parent.join(FINALIZED)) {
        Ok(_) => {
            ensure!(
                read_manifest(&directory)? == manifest,
                "recording already finalized differently"
            );
            directory.sync_all()?;
            root_file.sync_all()?;
            return Ok(());
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let temporary = CString::new(format!(".finalized-{}.pending", Uuid::new_v4()))?;
    let destination = CString::new(FINALIZED)?;
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            temporary.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let mut file = unsafe { File::from_raw_fd(fd) };
    let result = (|| -> Result<()> {
        private_metadata(&file, false)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        // A hard-link installation is atomic and cannot overwrite a concurrent finalization.
        let linked = unsafe {
            libc::linkat(
                directory.as_raw_fd(),
                temporary.as_ptr(),
                directory.as_raw_fd(),
                destination.as_ptr(),
                0,
            )
        };
        if linked != 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(error.into());
            }
            ensure!(
                read_manifest(&directory)? == manifest,
                "recording already finalized differently"
            );
        }
        Ok(())
    })();
    let removed = unsafe { libc::unlinkat(directory.as_raw_fd(), temporary.as_ptr(), 0) };
    result?;
    ensure!(removed == 0, "manifest staging cleanup failed");
    directory.sync_all()?;
    root_file.sync_all()?;
    Ok(())
}

pub fn load_finalized_run(root: &Path, run_id: Uuid) -> Result<SegmentedRecordingReport> {
    valid_id(run_id)?;
    let root_file = open_root(root)?;
    let directory = open_child(&root_file, OsStr::new(&run_id.to_string()), true)?;
    let manifest = read_manifest(&directory)?;
    ensure!(
        manifest.version == 1
            && manifest.state == "operator_finalized"
            && manifest.run_id == run_id,
        "recording is not operator-finalized"
    );
    let parent = root.join(run_id.to_string());
    let report = SegmentedRecordingReport {
        total_samples: manifest.total_samples,
        chunks: manifest
            .chunks
            .iter()
            .map(|chunk| RecordedChunk {
                seq: chunk.seq,
                start_sample: chunk.start_sample,
                sample_count: chunk.sample_count,
                wav_bytes: chunk.wav_bytes,
                path: parent.join(&chunk.filename),
            })
            .collect(),
    };
    ensure!(
        describe(run_id, &report, &parent, &directory)? == manifest,
        "finalized recording changed"
    );
    Ok(report)
}

pub fn discard_finalized_run(root: &Path, run_id: Uuid) -> Result<()> {
    valid_id(run_id)?;
    let root_file = open_root(root)?;
    let run_name = run_id.to_string();
    let directory = match open_child(&root_file, OsStr::new(&run_name), true) {
        Ok(directory) => directory,
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
        {
            return Ok(())
        }
        Err(error) => return Err(error),
    };
    let report = load_finalized_run(root, run_id)?;
    let expected: HashSet<_> = report
        .chunks
        .iter()
        .map(|chunk| chunk.path.file_name().unwrap().to_os_string())
        .chain(std::iter::once(OsStr::new(FINALIZED).to_os_string()))
        .collect();
    for entry in std::fs::read_dir(root.join(&run_name))? {
        ensure!(
            expected.contains(&entry?.file_name()),
            "unexpected recording evidence"
        );
    }
    let remove = |name: &OsStr, flags| -> Result<()> {
        let name = CString::new(name.as_bytes())?;
        let result = unsafe { libc::unlinkat(directory.as_raw_fd(), name.as_ptr(), flags) };
        if result != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(())
    };
    for chunk in report.chunks {
        remove(chunk.path.file_name().unwrap(), 0)?;
    }
    remove(OsStr::new(FINALIZED), 0)?;
    directory.sync_all()?;
    let name = CString::new(run_name)?;
    if unsafe { libc::unlinkat(root_file.as_raw_fd(), name.as_ptr(), libc::AT_REMOVEDIR) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    root_file.sync_all()?;
    Ok(())
}

pub fn checkpoint_chunk(
    _root: &Path,
    _run_id: Uuid,
    _chunk: &RecordedChunk,
    _sha256: &str,
) -> Result<()> {
    let (root, run_id, chunk, sha256) = (_root, _run_id, _chunk, _sha256);
    valid_id(run_id)?;
    ensure!(
        !root
            .as_os_str()
            .as_bytes()
            .split(|byte| *byte == b'/')
            .any(|part| part == b"." || part == b"..")
            && !chunk
                .path
                .as_os_str()
                .as_bytes()
                .split(|byte| *byte == b'/')
                .any(|part| part == b"." || part == b".."),
        "recording paths must be canonical"
    );
    ensure!(
        sha256.len() == 64
            && sha256
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "invalid chunk digest"
    );
    let root_file = open_root(root)?;
    let parent = root.join(run_id.to_string());
    let directory = open_child(&root_file, OsStr::new(&run_id.to_string()), true)?;
    let finalized = CString::new(FINALIZED)?;
    let require_capturing = || -> Result<()> {
        let mut metadata = std::mem::MaybeUninit::<libc::stat>::uninit();
        let status = unsafe {
            libc::fstatat(
                directory.as_raw_fd(),
                finalized.as_ptr(),
                metadata.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        ensure!(status != 0, "recording is already finalized");
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::NotFound {
            return Err(error.into());
        }
        Ok(())
    };
    require_capturing()?;
    let mut manifest = match open_child(&directory, OsStr::new("capturing.json"), false) {
        Ok(file) => {
            ensure!(
                (1..=MAX_MANIFEST_BYTES).contains(&file.metadata()?.len()),
                "invalid capture checkpoint size"
            );
            let mut bytes = Vec::new();
            file.take(MAX_MANIFEST_BYTES + 1).read_to_end(&mut bytes)?;
            ensure!(
                bytes.len() as u64 <= MAX_MANIFEST_BYTES,
                "capture checkpoint grew"
            );
            let manifest: Manifest = serde_json::from_slice(&bytes)?;
            ensure!(
                manifest.version == 1 && manifest.state == "capturing" && manifest.run_id == run_id,
                "invalid capture checkpoint"
            );
            manifest
        }
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
        {
            Manifest {
                version: 1,
                state: "capturing".into(),
                run_id,
                total_samples: 0,
                chunks: Vec::new(),
            }
        }
        Err(error) => return Err(error),
    };
    let mut report = SegmentedRecordingReport {
        total_samples: manifest.total_samples,
        chunks: manifest
            .chunks
            .iter()
            .map(|receipt| RecordedChunk {
                seq: receipt.seq,
                start_sample: receipt.start_sample,
                sample_count: receipt.sample_count,
                wav_bytes: receipt.wav_bytes,
                path: parent.join(&receipt.filename),
            })
            .collect(),
    };
    if !manifest.chunks.is_empty() {
        let mut observed = describe(run_id, &report, &parent, &directory)?;
        observed.state = "capturing".into();
        ensure!(observed == manifest, "capture checkpoint changed");
    } else {
        ensure!(manifest.total_samples == 0, "recording total mismatch");
    }
    ensure!(
        chunk.path.parent() == Some(parent.as_path()),
        "invalid chunk path"
    );
    if let Some(receipt) = manifest.chunks.get(chunk.seq as usize) {
        ensure!(
            chunk.start_sample == receipt.start_sample
                && chunk.sample_count == receipt.sample_count
                && chunk.wav_bytes == receipt.wav_bytes
                && chunk.path == parent.join(&receipt.filename)
                && sha256 == receipt.sha256,
            "conflicting capture receipt"
        );
        return Ok(());
    }
    ensure!(
        chunk.seq as usize == report.chunks.len(),
        "noncontiguous capture receipt"
    );
    report.total_samples = report
        .total_samples
        .checked_add(chunk.sample_count)
        .ok_or_else(|| anyhow::anyhow!("sample count overflow"))?;
    report.chunks.push(chunk.clone());
    manifest = describe(run_id, &report, &parent, &directory)?;
    ensure!(
        manifest
            .chunks
            .last()
            .is_some_and(|receipt| receipt.sha256 == sha256),
        "chunk digest mismatch"
    );
    manifest.state = "capturing".into();
    let bytes = serde_json::to_vec(&manifest)?;
    ensure!(
        bytes.len() as u64 <= MAX_MANIFEST_BYTES,
        "capture checkpoint too large"
    );
    let temporary = CString::new(format!(".capturing-{}.pending", Uuid::new_v4()))?;
    let destination = CString::new("capturing.json")?;
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            temporary.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let mut file = unsafe { File::from_raw_fd(fd) };
    let result = (|| -> Result<()> {
        private_metadata(&file, false)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        require_capturing()?;
        if unsafe {
            libc::renameat(
                directory.as_raw_fd(),
                temporary.as_ptr(),
                directory.as_raw_fd(),
                destination.as_ptr(),
            )
        } != 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(())
    })();
    if result.is_err() {
        unsafe { libc::unlinkat(directory.as_raw_fd(), temporary.as_ptr(), 0) };
    }
    result?;
    directory.sync_all()?;
    root_file.sync_all()?;
    Ok(())
}

pub fn load_capture_checkpoint(_root: &Path, _run_id: Uuid) -> Result<Vec<RecordedChunk>> {
    let (root, run_id) = (_root, _run_id);
    valid_id(run_id)?;
    ensure!(
        !root
            .as_os_str()
            .as_bytes()
            .split(|byte| *byte == b'/')
            .any(|part| part == b"." || part == b".."),
        "recording root must be canonical"
    );
    let root_file = open_root(root)?;
    let directory = open_child(&root_file, OsStr::new(&run_id.to_string()), true)?;
    let file = match open_child(&directory, OsStr::new("capturing.json"), false) {
        Ok(file) => file,
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
        {
            return Ok(Vec::new());
        }
        Err(error) => return Err(error),
    };
    ensure!(
        (1..=MAX_MANIFEST_BYTES).contains(&file.metadata()?.len()),
        "invalid capture checkpoint size"
    );
    let mut bytes = Vec::new();
    file.take(MAX_MANIFEST_BYTES + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_MANIFEST_BYTES,
        "capture checkpoint grew"
    );
    let manifest: Manifest = serde_json::from_slice(&bytes)?;
    ensure!(
        manifest.version == 1 && manifest.state == "capturing" && manifest.run_id == run_id,
        "invalid capture checkpoint"
    );
    let parent = root.join(run_id.to_string());
    let report = SegmentedRecordingReport {
        total_samples: manifest.total_samples,
        chunks: manifest
            .chunks
            .iter()
            .map(|chunk| RecordedChunk {
                seq: chunk.seq,
                start_sample: chunk.start_sample,
                sample_count: chunk.sample_count,
                wav_bytes: chunk.wav_bytes,
                path: parent.join(&chunk.filename),
            })
            .collect(),
    };
    let mut observed = describe(run_id, &report, &parent, &directory)?;
    observed.state = "capturing".into();
    ensure!(observed == manifest, "capture checkpoint changed");
    Ok(report.chunks)
}

pub fn admit_recording(root: &Path, reserved_bytes: u64) -> Result<()> {
    ensure!(
        (1..=346 * 1024 * 1024).contains(&reserved_bytes),
        "invalid recording reservation"
    );
    let directory = open_root(root)?;
    fn count(path: &Path, directory: &File, total: &mut u64) -> Result<()> {
        for entry in std::fs::read_dir(path)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            ensure!(
                kind.is_dir() || kind.is_file(),
                "unsafe recording spool entry"
            );
            let file = open_child(directory, &entry.file_name(), kind.is_dir())?;
            if kind.is_dir() {
                count(&entry.path(), &file, total)?;
            } else {
                *total = total
                    .checked_add(file.metadata()?.len())
                    .ok_or_else(|| anyhow::anyhow!("spool size overflow"))?;
                ensure!(*total <= MAX_SPOOL_BYTES, "recording spool is full");
            }
        }
        Ok(())
    }
    let mut total = reserved_bytes;
    count(root, &directory, &mut total)?;
    if total > MAX_SPOOL_BYTES {
        bail!("recording spool is full");
    }
    Ok(())
}
