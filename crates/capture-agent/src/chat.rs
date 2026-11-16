use crate::browser::Browser;
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

#[derive(Debug, PartialEq, Eq)]
pub enum ChatKind {
    Question,
    Mention,
    Other,
}

#[derive(Debug, PartialEq, Eq)]
pub struct ChatMessage {
    pub id: String,
    pub author: String,
    pub text: String,
    pub kind: ChatKind,
}

#[derive(Debug, PartialEq, Eq)]
pub enum SendOutcome {
    Delivered,
    Ambiguous,
}

// Unknown or changed DOM structure must not become an inferred chat surface.
const CHAT_SNAPSHOT: &str = r#"(() => {
    const visible = e => !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
    const controls = [...document.querySelectorAll('button,[role="button"]')].filter(visible);
    const label = e => (e.getAttribute('aria-label') || '').toLowerCase();
    const leave = controls.some(e => /^leave call(?:\s|$)/.test(label(e)));
    const micOff = controls.some(e => /^turn on microphone(?:\s|$)/.test(label(e)));
    const camOff = controls.some(e => /^turn on camera(?:\s|$)/.test(label(e)));
    const named = document.body.innerText.includes('Transcription bot (recording with permission)');
    const chats = [...document.querySelectorAll('[role="log"][aria-label="In-call messages"]')].filter(visible);
    const composers = [...document.querySelectorAll('textarea[aria-label="Send a message to everyone"]')].filter(visible);
    const buttons = controls.filter(e => label(e) === 'send a message');
    const messages = chats.length === 1 ? [...chats[0].querySelectorAll('[data-message-id]')].map(e => ({
        id: e.getAttribute('data-message-id'),
        author: e.getAttribute('data-sender-name'),
        text: e.querySelector('[data-message-text]')?.textContent,
        kind: e.getAttribute('data-chat-kind')
    })) : [];
    return {url:location.href, admitted:leave && named, devices_off:micOff && camOff,
        chat_count:chats.length, composer_count:composers.length, send_button_count:buttons.length, messages};
})()"#;

async fn snapshot(browser: &Browser) -> Result<Value> {
    let response = browser
        .call(
            "Runtime.evaluate",
            json!({"expression": CHAT_SNAPSHOT, "returnByValue": true}),
        )
        .await?;
    if response.get("exceptionDetails").is_some() {
        bail!("chat snapshot evaluation failed");
    }
    Ok(response["result"]["value"].clone())
}

fn messages<'a>(browser: &Browser, value: &'a Value) -> Result<&'a Vec<Value>> {
    if value["url"].as_str() != Some(browser.meet_url.as_str())
        || value["admitted"].as_bool() != Some(true)
        || value["devices_off"].as_bool() != Some(true)
        || value["chat_count"].as_u64() != Some(1)
        || value["composer_count"].as_u64() != Some(1)
        || value["send_button_count"].as_u64() != Some(1)
    {
        bail!("untrusted chat snapshot");
    }
    let messages = value["messages"]
        .as_array()
        .context("missing chat messages")?;
    if messages.len() > 200 {
        bail!("chat snapshot exceeds message limit");
    }
    Ok(messages)
}

fn attributed_message(value: &Value) -> Option<ChatMessage> {
    let id = value["id"].as_str().filter(|s| !s.trim().is_empty())?;
    let author = value["author"].as_str().filter(|s| !s.trim().is_empty())?;
    let text = value["text"].as_str().filter(|s| !s.trim().is_empty())?;
    let kind = match value["kind"].as_str()? {
        "question" => ChatKind::Question,
        "mention" => ChatKind::Mention,
        "other" => ChatKind::Other,
        _ => return None,
    };
    Some(ChatMessage {
        id: id.to_owned(),
        author: author.to_owned(),
        text: text.to_owned(),
        kind,
    })
}

pub async fn read_chat(_browser: &Browser) -> Result<Vec<ChatMessage>> {
    let value = snapshot(_browser).await?;
    Ok(messages(_browser, &value)?
        .iter()
        .filter_map(attributed_message)
        .collect())
}

pub async fn send_chat_reply(_browser: &Browser, _text: &str) -> Result<SendOutcome> {
    if _text.trim().is_empty()
        || _text.chars().count() > 2000
        || _text
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        bail!("invalid chat reply text");
    }
    let encoded = serde_json::to_string(_text)?;
    let (admitted, devices_off) = _browser.evidence().await?;
    if !admitted || !devices_off {
        bail!("meeting is not safe for chat");
    }
    let before = snapshot(_browser).await?;
    let previous = messages(_browser, &before)?;
    let previous_ids: std::collections::HashSet<_> = previous
        .iter()
        .filter_map(|message| message["id"].as_str())
        .collect();
    let expression = format!(
        r#"(() => {{
            const state = {CHAT_SNAPSHOT};
            const text = {encoded};
            if (!state.admitted || !state.devices_off || state.chat_count !== 1 ||
                state.composer_count !== 1 || state.send_button_count !== 1) return false;
            const visible = e => !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
            const composer = [...document.querySelectorAll('textarea[aria-label="Send a message to everyone"]')].filter(visible)[0];
            const button = [...document.querySelectorAll('button,[role="button"]')].filter(visible)
                .find(e => (e.getAttribute('aria-label') || '').toLowerCase() === 'send a message');
            if (composer.disabled || composer.readOnly || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(composer, text);
            composer.dispatchEvent(new Event('input', {{bubbles:true}}));
            if (button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
            button.click();
            return true;
        }})()"#
    );
    // A transport failure may occur after the click. Read back once, never repost.
    let sent = _browser
        .call(
            "Runtime.evaluate",
            json!({"expression": expression, "returnByValue": true}),
        )
        .await;
    let after = snapshot(_browser).await;
    let Ok(after) = after else {
        return Ok(SendOutcome::Ambiguous);
    };
    let Ok(current) = messages(_browser, &after) else {
        return Ok(SendOutcome::Ambiguous);
    };
    if sent.is_err()
        || sent.as_ref().is_ok_and(|response| {
            response.get("exceptionDetails").is_some()
                || response["result"]["value"].as_bool() == Some(false)
        })
    {
        return Ok(SendOutcome::Ambiguous);
    }
    let candidates: Vec<_> = current
        .iter()
        .filter(|message| {
            message["text"].as_str() == Some(_text)
                && !message["id"]
                    .as_str()
                    .is_some_and(|id| previous_ids.contains(id))
        })
        .collect();
    if candidates.len() == 1
        && attributed_message(candidates[0])
            .is_some_and(|message| message.author == crate::browser::BOT_NAME)
    {
        Ok(SendOutcome::Delivered)
    } else {
        Ok(SendOutcome::Ambiguous)
    }
}
