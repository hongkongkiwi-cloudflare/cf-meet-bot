#[path = "../src/chat.rs"]
mod chat;

use chat::{ChatKind, ChatMessage, SendOutcome};
use serde_json::{json, Value};

const MEET_URL: &str = "https://meet.google.com/abc-defg-hij";

// These are CDP return-value fixtures, not executable DOMs or real Meet selectors.
mod browser {
    use anyhow::{bail, Result};
    use serde_json::{json, Value};
    use std::cell::RefCell;

    pub const BOT_NAME: &str = "Transcription bot (recording with permission)";

    #[derive(Debug)]
    pub enum Event {
        Evidence,
        Read,
        Send(String),
    }

    pub struct Browser {
        pub meet_url: String,
        #[allow(dead_code)]
        pub websocket: String,
        before: Value,
        after: Value,
        reply_literal: Option<String>,
        events: RefCell<Vec<Event>>,
    }

    impl Browser {
        pub fn fixture(before: Value, after: Value, reply: Option<&str>) -> Self {
            Self {
                meet_url: super::MEET_URL.to_owned(),
                websocket: "fixture://no-network".to_owned(),
                before,
                after,
                reply_literal: reply.map(|text| serde_json::to_string(text).unwrap()),
                events: RefCell::new(Vec::new()),
            }
        }

        fn sent(&self) -> bool {
            self.events
                .borrow()
                .iter()
                .any(|event| matches!(event, Event::Send(_)))
        }

        pub async fn evidence(&self) -> Result<(bool, bool)> {
            self.events.borrow_mut().push(Event::Evidence);
            let value = if self.sent() {
                &self.after
            } else {
                &self.before
            };
            if value["url"].as_str() != Some(self.meet_url.as_str()) {
                bail!("meeting navigation changed");
            }
            Ok((
                value["admitted"].as_bool().unwrap_or(false),
                value["devices_off"].as_bool().unwrap_or(false),
            ))
        }

        pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
            assert_eq!(
                method, "Runtime.evaluate",
                "no other browser actions allowed"
            );
            assert_eq!(params["returnByValue"], true);
            let expression = params["expression"]
                .as_str()
                .expect("compiled expression required");
            let mutation = self
                .reply_literal
                .as_ref()
                .is_some_and(|literal| expression.contains(literal));
            let value = if mutation {
                // A complete JSON string literal must be the only caller-data interpolation.
                let literal = self.reply_literal.as_ref().unwrap();
                assert_eq!(expression.matches(literal).count(), 1);
                let result = self.before.clone();
                self.events
                    .borrow_mut()
                    .push(Event::Send(expression.replace(literal, "REPLY_JSON")));
                result
            } else {
                let result = if self.sent() {
                    self.after.clone()
                } else {
                    self.before.clone()
                };
                self.events.borrow_mut().push(Event::Read);
                result
            };
            Ok(json!({"result": {"type": "object", "value": value}}))
        }

        pub fn assert_no_send(&self) {
            assert!(!self.sent(), "unsafe evidence must never reach a send");
        }

        pub fn assert_single_verified_send(&self) -> String {
            let events = self.events.borrow();
            let sends: Vec<_> = events
                .iter()
                .enumerate()
                .filter_map(|(index, event)| match event {
                    Event::Send(template) => Some((index, template)),
                    _ => None,
                })
                .collect();
            assert_eq!(sends.len(), 1, "a reply must never be reposted: {events:?}");
            let (send_index, template) = sends[0];
            assert!(
                events[..send_index]
                    .iter()
                    .any(|event| matches!(event, Event::Evidence)),
                "send requires fresh Browser::evidence: {events:?}"
            );
            assert!(
                events[..send_index]
                    .iter()
                    .any(|event| matches!(event, Event::Read)),
                "composer identity must be checked before sending: {events:?}"
            );
            assert_eq!(
                events[send_index + 1..]
                    .iter()
                    .filter(|event| matches!(event, Event::Read))
                    .count(),
                1,
                "read back once, including an uncertain send: {events:?}"
            );
            template.clone()
        }
    }
}

fn message(id: &str, author: &str, text: &str, kind: &str) -> Value {
    json!({"id": id, "author": author, "text": text, "kind": kind})
}

fn snapshot(messages: Vec<Value>) -> Value {
    json!({
        "url": MEET_URL,
        "admitted": true,
        "devices_off": true,
        "chat_count": 1,
        "composer_count": 1,
        "send_button_count": 1,
        "messages": messages,
    })
}

fn unsafe_snapshots() -> Vec<Value> {
    let mut cases = Vec::new();
    for (field, values) in [
        (
            "url",
            vec![json!(format!("{MEET_URL}?other=1")), Value::Null],
        ),
        ("admitted", vec![json!(false), json!("true")]),
        ("devices_off", vec![json!(false), Value::Null]),
        ("chat_count", vec![json!(0), json!(2)]),
        ("composer_count", vec![json!(0), json!(2)]),
        ("send_button_count", vec![json!(0), json!(2)]),
        ("messages", vec![Value::Null, json!({})]),
    ] {
        for value in values {
            let mut changed = snapshot(vec![]);
            changed[field] = value;
            cases.push(changed);
        }
        let mut missing = snapshot(vec![]);
        missing.as_object_mut().unwrap().remove(field);
        cases.push(missing);
    }
    cases
}

#[tokio::test]
async fn attributed_chat_reads_preserve_explicit_kinds_and_skip_malformed_entries() {
    let value = snapshot(vec![
        message(
            "q1",
            "Participant A",
            "Explicit submitted question",
            "question",
        ),
        message("m1", "Participant B", "@bot summarize this", "mention"),
        message("o1", "Participant A", "Should we meet tomorrow?", "other"),
        Value::Null,
        json!({"id": "missing-author", "text": "Never inherit a previous author", "kind": "question"}),
        message("empty-author", "", "Unattributed", "question"),
        message("empty-text", "Participant A", "", "question"),
        json!({"id": "wrong-type", "author": ["Participant A", "Participant B"], "text": "Ambiguous", "kind": "mention"}),
        message("unknown-kind", "Participant A", "Unknown", "speech"),
    ]);
    let browser = browser::Browser::fixture(value.clone(), value, None);
    let messages = chat::read_chat(&browser)
        .await
        .expect("well-formed attributed fixture messages must be readable");
    assert_eq!(
        messages,
        vec![
            ChatMessage {
                id: "q1".to_owned(),
                author: "Participant A".to_owned(),
                text: "Explicit submitted question".to_owned(),
                kind: ChatKind::Question,
            },
            ChatMessage {
                id: "m1".to_owned(),
                author: "Participant B".to_owned(),
                text: "@bot summarize this".to_owned(),
                kind: ChatKind::Mention,
            },
            ChatMessage {
                id: "o1".to_owned(),
                author: "Participant A".to_owned(),
                text: "Should we meet tomorrow?".to_owned(),
                kind: ChatKind::Other,
            },
        ]
    );
    browser.assert_no_send();

    let value = snapshot(vec![]);
    let browser = browser::Browser::fixture(value.clone(), value, None);
    assert!(chat::read_chat(&browser).await.unwrap().is_empty());
    browser.assert_no_send();
}

#[tokio::test]
async fn untrusted_chat_envelopes_and_more_than_200_messages_fail_closed() {
    let mut cases = unsafe_snapshots();
    cases.push(snapshot(
        (0..201)
            .map(|index| message(&format!("id-{index}"), "Participant A", "Text", "other"))
            .collect(),
    ));
    for (index, value) in cases.into_iter().enumerate() {
        let browser = browser::Browser::fixture(value.clone(), value, None);
        assert!(
            chat::read_chat(&browser).await.is_err(),
            "unsafe read fixture {index} must fail closed"
        );
        browser.assert_no_send();
    }
}

#[tokio::test]
async fn verified_reply_uses_one_fixed_template_with_json_text_and_one_readback() {
    let mut template = None;
    for text in [
        "Reply with a \"quote\", a backslash \\, and a newline\nnext line",
        "\"); globalThis.__fixtureInjected = true; // </script> \u{2028} Unicode \u{96ea}",
    ] {
        let browser = browser::Browser::fixture(
            snapshot(vec![]),
            snapshot(vec![message("sent-1", browser::BOT_NAME, text, "other")]),
            Some(text),
        );
        assert_eq!(
            chat::send_chat_reply(&browser, text)
                .await
                .expect("a uniquely attributed readback must deliver the reply"),
            SendOutcome::Delivered
        );
        let observed = browser.assert_single_verified_send();
        if let Some(expected) = &template {
            assert_eq!(&observed, expected, "reply text must not alter compiled JS");
        } else {
            template = Some(observed);
        }
    }
}

#[tokio::test]
async fn unsafe_composers_do_not_send_and_ambiguous_delivery_never_reposts() {
    let text = "Requested answer";
    for (index, value) in unsafe_snapshots().into_iter().enumerate() {
        let browser = browser::Browser::fixture(value.clone(), value, Some(text));
        assert!(
            chat::send_chat_reply(&browser, text).await.is_err(),
            "unsafe send fixture {index} must be rejected before posting"
        );
        browser.assert_no_send();
    }
    for messages in [
        vec![],
        vec![message("not-bot", "Participant A", text, "other")],
        vec![message("unattributed", "", text, "other")],
        vec![message(
            "different",
            browser::BOT_NAME,
            "Different text",
            "other",
        )],
        vec![
            message("duplicate-1", browser::BOT_NAME, text, "other"),
            message("duplicate-2", browser::BOT_NAME, text, "other"),
        ],
    ] {
        let browser = browser::Browser::fixture(snapshot(vec![]), snapshot(messages), Some(text));
        assert_eq!(
            chat::send_chat_reply(&browser, text)
                .await
                .expect("uncertain delivery must have an explicit nonretry outcome"),
            SendOutcome::Ambiguous
        );
        browser.assert_single_verified_send();
    }
}
