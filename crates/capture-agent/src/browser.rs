use anyhow::{bail, Context, Result};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use tokio_tungstenite::{connect_async, tungstenite::Message};

pub const BOT_NAME: &str = "Transcription bot (recording with permission)";

pub struct Browser {
    pub websocket: String,
    pub meet_url: String,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum OperatorAction {
    Click { x: f64, y: f64 },
    Type { text: String },
}

impl Browser {
    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        tokio::time::timeout(Duration::from_secs(5), async {
            let (mut ws, _) = connect_async(&self.websocket).await?;
            ws.send(Message::Text(
                json!({"id":1,"method":method,"params":params})
                    .to_string()
                    .into(),
            ))
            .await?;
            while let Some(message) = ws.next().await {
                if let Message::Text(text) = message? {
                    let value: Value = serde_json::from_str(&text)?;
                    if value["id"] == 1 {
                        if value.get("error").is_some() {
                            bail!("browser command rejected");
                        }
                        return Ok(value["result"].clone());
                    }
                }
            }
            bail!("browser disconnected")
        })
        .await
        .context("browser command timed out")?
    }

    pub async fn prepare(&self) -> Result<()> {
        // Permission denial is independent of Meet's mutable UI controls.
        for name in ["microphone", "camera"] {
            self.call("Browser.setPermission", json!({"permission":{"name":name},"setting":"denied","origin":"https://meet.google.com"})).await?;
        }
        self.call("Page.navigate", json!({"url":self.meet_url}))
            .await?;
        Ok(())
    }

    pub async fn evidence(&self) -> Result<(bool, bool)> {
        let expression = format!(
            r#"(() => {{
            const visible = e => !!(e.getClientRects().length) && getComputedStyle(e).visibility !== 'hidden';
            const controls = [...document.querySelectorAll('button,[role="button"]')].filter(visible);
            const label = e => (e.getAttribute('aria-label') || '').toLowerCase();
            const leave = controls.some(e => /^leave call(?:\s|$)/.test(label(e)));
            const micOff = controls.some(e => /^turn on microphone(?:\s|$)/.test(label(e)));
            const camOff = controls.some(e => /^turn on camera(?:\s|$)/.test(label(e)));
            const named = document.body.innerText.includes({});
            return {{url:location.href, admitted:leave && named, devices_off:micOff && camOff}};
        }})()"#,
            serde_json::to_string(BOT_NAME)?
        );
        let response = self
            .call(
                "Runtime.evaluate",
                json!({"expression":expression,"returnByValue":true}),
            )
            .await?;
        let value = &response["result"]["value"];
        if value["url"].as_str() != Some(self.meet_url.as_str()) {
            bail!("meeting navigation changed");
        }
        Ok((
            value["admitted"].as_bool().unwrap_or(false),
            value["devices_off"].as_bool().unwrap_or(false),
        ))
    }

    pub async fn screenshot(&self) -> Result<Vec<u8>> {
        let result = self
            .call("Page.captureScreenshot", json!({"format":"png"}))
            .await?;
        base64::engine::general_purpose::STANDARD
            .decode(result["data"].as_str().context("missing screenshot")?)
            .context("invalid screenshot")
    }

    pub async fn operator_action(&self, action: OperatorAction) -> Result<()> {
        match action {
            OperatorAction::Click { x, y } => {
                if !x.is_finite()
                    || !y.is_finite()
                    || !(0.0..1280.0).contains(&x)
                    || !(0.0..900.0).contains(&y)
                {
                    bail!("invalid coordinates");
                }
                for kind in ["mousePressed", "mouseReleased"] {
                    self.call(
                        "Input.dispatchMouseEvent",
                        json!({"type":kind,"x":x,"y":y,"button":"left","clickCount":1}),
                    )
                    .await?;
                }
            }
            OperatorAction::Type { text } => {
                if text != BOT_NAME {
                    bail!("only the disclosed bot name may be entered");
                }
                self.call("Input.insertText", json!({"text":text})).await?;
            }
        }
        Ok(())
    }
}
