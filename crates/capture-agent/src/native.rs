use crate::browser::Browser;
use anyhow::{bail, Context, Result};
use serde_json::Value;
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    process::{Child, Command},
    time::sleep,
};

// Children need runtime paths and PulseAudio settings only; supervisor credentials
// (auth, ingestion, provider keys) must not leak into browser or audio processes.
fn base_env(command: &mut Command) {
    command.env_clear();
    for key in [
        "HOME",
        "PATH",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "XDG_RUNTIME_DIR",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
}

pub struct Processes {
    children: Vec<Child>,
    groups: Vec<i32>,
    pub directory: PathBuf,
    pub pulse_server: String,
}

impl Processes {
    pub fn new(id: &str) -> Result<Self> {
        use std::os::unix::fs::DirBuilderExt;
        let directory = std::env::temp_dir().join(format!("meet-capture-{id}"));
        std::fs::DirBuilder::new().mode(0o700).create(&directory)?;
        let pulse_server = format!("unix:{}", directory.join("pulse.sock").display());
        Ok(Self {
            children: Vec::new(),
            groups: Vec::new(),
            directory,
            pulse_server,
        })
    }

    pub fn spawn(&mut self, command: &mut Command) -> Result<()> {
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .process_group(0);
        let child = command.spawn().context("native process launch failed")?;
        self.groups
            .push(child.id().context("missing child id")? as i32);
        self.children.push(child);
        Ok(())
    }

    pub fn alive(&mut self) -> bool {
        self.children
            .iter_mut()
            .all(|child| matches!(child.try_wait(), Ok(None)))
    }

    pub async fn launch(&mut self, meet_url: String) -> Result<Browser> {
        let socket = self.directory.join("pulse.sock");
        let mut pulse = Command::new("pulseaudio");
        base_env(&mut pulse);
        self.spawn(pulse.args([
            "--daemonize=no",
            "--exit-idle-time=-1",
            "--use-pid-file=no",
            "--disallow-exit=yes",
            "-n",
            &format!(
                "--load=module-native-protocol-unix socket={} auth-anonymous=1",
                socket.display()
            ),
            "--load=module-null-sink sink_name=meet_capture rate=16000 channels=1",
        ]))?;
        let mut pulse_ready = false;
        for _ in 0..50 {
            let mut probe = Command::new("pactl");
            base_env(&mut probe);
            let ready = probe
                .arg("info")
                .env("PULSE_SERVER", &self.pulse_server)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .status();
            if matches!(tokio::time::timeout(Duration::from_millis(500), ready).await, Ok(Ok(status)) if status.success())
            {
                pulse_ready = true;
                break;
            }
            if !self.alive() {
                bail!("PulseAudio exited");
            }
            sleep(Duration::from_millis(100)).await;
        }
        if !pulse_ready {
            bail!("PulseAudio not ready");
        }
        let profile = self.directory.join("chromium");
        let mut browser = Command::new("chromium");
        base_env(&mut browser);
        self.spawn(
            browser
                .args([
                    "--headless=new",
                    "--disable-gpu",
                    "--disable-dev-shm-usage",
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--remote-debugging-address=127.0.0.1",
                    "--remote-debugging-port=0",
                    "--window-size=1280,900",
                    "--lang=en-US",
                    "--autoplay-policy=no-user-gesture-required",
                    "--disable-background-networking",
                    "--disable-sync",
                    &format!("--user-data-dir={}", profile.display()),
                    "about:blank",
                ])
                .env("PULSE_SERVER", &self.pulse_server)
                .env("PULSE_SINK", "meet_capture"),
        )?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .build()?;
        for _ in 0..100 {
            if !self.alive() {
                bail!("browser exited");
            }
            if let Ok(contents) =
                tokio::fs::read_to_string(profile.join("DevToolsActivePort")).await
            {
                if let Some(port) = contents.lines().next().and_then(|v| v.parse::<u16>().ok()) {
                    if let Ok(response) = client
                        .get(format!("http://127.0.0.1:{port}/json/list"))
                        .send()
                        .await
                    {
                        if let Ok(targets) = response.json::<Vec<Value>>().await {
                            if let Some(target) =
                                targets.iter().find(|target| target["type"] == "page")
                            {
                                if let Some(websocket) = target["webSocketDebuggerUrl"].as_str() {
                                    let browser = Browser {
                                        websocket: websocket.to_owned(),
                                        meet_url,
                                    };
                                    browser.prepare().await?;
                                    return Ok(browser);
                                }
                            }
                        }
                    }
                }
            }
            sleep(Duration::from_millis(100)).await;
        }
        bail!("browser control not ready")
    }

    pub fn audio(&mut self) -> Result<tokio::process::ChildStdout> {
        let mut command = Command::new("ffmpeg");
        base_env(&mut command);
        command
            .args([
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "pulse",
                "-i",
                "meet_capture.monitor",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-acodec",
                "pcm_s16le",
                "-f",
                "s16le",
                "pipe:1",
            ])
            .env("PULSE_SERVER", &self.pulse_server)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .process_group(0);
        let mut child = command.spawn().context("audio process launch failed")?;
        let stdout = child.stdout.take().context("missing audio pipe")?;
        self.groups
            .push(child.id().context("missing audio child id")? as i32);
        self.children.push(child);
        Ok(stdout)
    }

    pub async fn cleanup(&mut self) {
        self.kill_groups();
        for child in &mut self.children {
            let _ = child.wait().await;
        }
        self.children.clear();
        let _ = tokio::fs::remove_dir_all(&self.directory).await;
    }

    fn kill_groups(&mut self) {
        for group in self.groups.drain(..) {
            // Keep group IDs after try_wait reaps a leader so its descendants are still stopped.
            unsafe {
                libc::kill(-group, libc::SIGKILL);
            }
        }
        for child in &mut self.children {
            let _ = child.start_kill();
        }
    }
}

impl Drop for Processes {
    fn drop(&mut self) {
        self.kill_groups();
    }
}
