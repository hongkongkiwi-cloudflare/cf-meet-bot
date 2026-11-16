use capture_agent::policy::{
    authorize, validate_capture, validate_meet_url, validate_start, CaptureRequest, PolicyError,
    RunGate, StartRequest,
};
use serde_json::json;

const MEET_URL: &str = "https://meet.google.com/abc-defg-hij";
const TOKEN: &str = "phase0-test-token";

#[test]
fn accepts_only_canonical_meet_urls_without_changing_them() {
    for url in [
        MEET_URL,
        "https://meet.google.com/aaa-aaaa-aaa",
        "https://meet.google.com/zzz-zzzz-zzz",
    ] {
        assert_eq!(validate_meet_url(url), Ok(url.to_owned()), "{url:?}");
    }
}

#[test]
fn rejects_noncanonical_meet_urls() {
    for url in [
        "",
        "abc-defg-hij",
        "http://meet.google.com/abc-defg-hij",
        "HTTPS://meet.google.com/abc-defg-hij",
        "//meet.google.com/abc-defg-hij",
        "file:///abc-defg-hij",
        "https://MEET.google.com/abc-defg-hij",
        "https://meet.google.com./abc-defg-hij",
        "https://meet.google.com.evil.test/abc-defg-hij",
        "https://evil.test/abc-defg-hij",
        "https://meet.google.com@evil.test/abc-defg-hij",
        "https://user@meet.google.com/abc-defg-hij",
        "https://user:password@meet.google.com/abc-defg-hij",
        "https://@meet.google.com/abc-defg-hij",
        "https://meet.google.com:443/abc-defg-hij",
        "https://meet.google.com:8080/abc-defg-hij",
        "https://meet.google.com/",
        "https://meet.google.com/abc-defg-hi",
        "https://meet.google.com/abcd-defg-hij",
        "https://meet.google.com/abc-def-hij",
        "https://meet.google.com/abc-defgh-hij",
        "https://meet.google.com/abc-defg-hijk",
        "https://meet.google.com/Abc-defg-hij",
        "https://meet.google.com/abc-defg-hiJ",
        "https://meet.google.com/abc-d3fg-hij",
        "https://meet.google.com/abc_defg_hij",
        "https://meet.google.com/%61bc-defg-hij",
        "https://meet.google.com/abc-defg-hij/",
        "https://meet.google.com/abc-defg-hij/extra",
        "https://meet.google.com/other/abc-defg-hij",
        "https://meet.google.com/../abc-defg-hij",
        "https://meet.google.com//abc-defg-hij",
        "https://meet.google.com/abc-defg-hij?",
        "https://meet.google.com/abc-defg-hij?authuser=0",
        "https://meet.google.com/abc-defg-hij#",
        "https://meet.google.com/abc-defg-hij#fragment",
        " https://meet.google.com/abc-defg-hij",
        "https://meet.google.com/abc-defg-hij ",
        "\thttps://meet.google.com/abc-defg-hij",
        "https://meet.google.com/abc-defg-hij\n",
        "https://meet.google.com/abc-\tdefg-hij",
        "https://meet.google.com\\abc-defg-hij",
    ] {
        assert_eq!(
            validate_meet_url(url),
            Err(PolicyError::InvalidMeetUrl),
            "accepted noncanonical URL {url:?}"
        );
    }
}

#[test]
fn authorizes_an_exact_nonempty_bearer_token() {
    assert_eq!(authorize(TOKEN, Some("Bearer phase0-test-token")), Ok(()));
}

#[test]
fn rejects_missing_empty_or_inexact_bearer_authentication() {
    for header in [
        None,
        Some(""),
        Some(TOKEN),
        Some("Bearer"),
        Some("Bearer "),
        Some("Basic phase0-test-token"),
        Some("bearer phase0-test-token"),
        Some("BEARER phase0-test-token"),
        Some("Bearer other-token"),
        Some("Bearer phase0-test-toke"),
        Some("Bearer phase0-test-token-extra"),
        Some("Bearer  phase0-test-token"),
        Some("Bearer\tphase0-test-token"),
        Some(" Bearer phase0-test-token"),
        Some("Bearer phase0-test-token "),
        Some("Bearer phase0-test-token\n"),
    ] {
        assert_eq!(
            authorize(TOKEN, header),
            Err(PolicyError::Unauthorized),
            "authorization header {header:?}"
        );
    }
    for header in [None, Some(""), Some("Bearer "), Some("Bearer other-token")] {
        assert_eq!(
            authorize("", header),
            Err(PolicyError::Unauthorized),
            "empty configured token must fail closed for {header:?}"
        );
    }
}

#[test]
fn starts_with_explicit_consent_and_a_canonical_meet_url() {
    let request = StartRequest {
        meet_url: MEET_URL.to_owned(),
        consent_acknowledged: true,
    };
    assert_eq!(validate_start(&request), Ok(MEET_URL.to_owned()));
}

#[test]
fn refuses_start_without_explicit_consent() {
    let request = StartRequest {
        meet_url: MEET_URL.to_owned(),
        consent_acknowledged: false,
    };
    assert_eq!(validate_start(&request), Err(PolicyError::ConsentRequired));
}

#[test]
fn consent_does_not_authorize_starting_an_invalid_meet_url() {
    let request = StartRequest {
        meet_url: format!("{MEET_URL}?authuser=0"),
        consent_acknowledged: true,
    };
    assert_eq!(validate_start(&request), Err(PolicyError::InvalidMeetUrl));
}

#[test]
fn activation_requires_every_independent_admission_permission_and_device_check() {
    for operator_admitted in [false, true] {
        for browser_in_call in [false, true] {
            for permission_confirmed in [false, true] {
                for devices_off in [false, true] {
                    let request = CaptureRequest {
                        admitted_by_operator: operator_admitted,
                        recording_permission_confirmed: permission_confirmed,
                    };
                    let result = validate_capture(&request, browser_in_call, devices_off);
                    let state = (
                        operator_admitted,
                        browser_in_call,
                        permission_confirmed,
                        devices_off,
                    );
                    match state {
                        (true, true, true, true) => assert_eq!(result, Ok(()), "{state:?}"),
                        (false, true, true, true) | (true, false, true, true) => {
                            assert_eq!(result, Err(PolicyError::AdmissionRequired), "{state:?}");
                        }
                        (true, true, false, true) => {
                            assert_eq!(result, Err(PolicyError::PermissionRequired), "{state:?}");
                        }
                        (true, true, true, false) => {
                            assert_eq!(result, Err(PolicyError::DevicesNotOff), "{state:?}");
                        }
                        _ => assert!(result.is_err(), "activated with missing checks: {state:?}"),
                    }
                }
            }
        }
    }
}

#[test]
fn run_gate_is_exclusive_and_can_be_reset_for_the_next_run() {
    let mut gate = RunGate::default();
    assert!(!gate.is_active());
    assert_eq!(gate.try_start(), Ok(()));
    assert!(gate.is_active());
    assert_eq!(gate.try_start(), Err(PolicyError::AlreadyRunning));
    assert!(
        gate.is_active(),
        "a rejected start must not release the active run"
    );
    gate.finish();
    assert!(!gate.is_active());
    assert_eq!(gate.try_start(), Ok(()));
    assert!(gate.is_active());
    gate.finish();
    assert!(!gate.is_active());
}

#[test]
fn start_json_requires_typed_explicit_fields_and_rejects_unknown_fields() {
    let valid = json!({"meet_url": MEET_URL, "consent_acknowledged": true});
    let request: StartRequest = serde_json::from_value(valid.clone()).unwrap();
    assert_eq!(request.meet_url, MEET_URL);
    assert!(request.consent_acknowledged);

    for invalid in [
        json!({"meet_url": MEET_URL}),
        json!({"consent_acknowledged": true}),
        json!({"meet_url": MEET_URL, "consent_acknowledged": "true"}),
        json!({"meet_url": MEET_URL, "consent_acknowledged": null}),
        json!({"meet_url": 123, "consent_acknowledged": true}),
        json!({"meet_url": MEET_URL, "consent_acknowledged": true, "extra": false}),
    ] {
        assert!(
            serde_json::from_value::<StartRequest>(invalid.clone()).is_err(),
            "accepted invalid start JSON {invalid}"
        );
    }
}

#[test]
fn capture_json_requires_typed_explicit_fields_and_rejects_unknown_fields() {
    let valid = json!({
        "admitted_by_operator": true,
        "recording_permission_confirmed": true,
    });
    let request: CaptureRequest = serde_json::from_value(valid).unwrap();
    assert!(request.admitted_by_operator);
    assert!(request.recording_permission_confirmed);

    for invalid in [
        json!({"admitted_by_operator": true}),
        json!({"recording_permission_confirmed": true}),
        json!({"admitted_by_operator": "true", "recording_permission_confirmed": true}),
        json!({"admitted_by_operator": true, "recording_permission_confirmed": 1}),
        json!({"admitted_by_operator": null, "recording_permission_confirmed": true}),
        json!({"admitted_by_operator": true, "recording_permission_confirmed": null}),
        json!({
            "admitted_by_operator": true,
            "recording_permission_confirmed": true,
            "admitted_in_browser": true,
        }),
    ] {
        assert!(
            serde_json::from_value::<CaptureRequest>(invalid.clone()).is_err(),
            "accepted invalid capture JSON {invalid}"
        );
    }
}
