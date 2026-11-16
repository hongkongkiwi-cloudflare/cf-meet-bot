use capture_agent::policy::{
    authorize_note_capture, validate_modes, CaptureModes, CaptureRequest, PolicyError,
};
use serde_json::json;

#[test]
fn modes_default_to_notes_only_and_json_requires_exact_boolean_fields() {
    let defaults = CaptureModes::default();
    assert!(defaults.notes_enabled);
    assert!(!defaults.live_enabled);

    for notes_enabled in [false, true] {
        for live_enabled in [false, true] {
            let modes: CaptureModes = serde_json::from_value(json!({
                "notes_enabled": notes_enabled,
                "live_enabled": live_enabled,
            }))
            .unwrap();
            assert_eq!(modes.notes_enabled, notes_enabled);
            assert_eq!(modes.live_enabled, live_enabled);
        }
    }

    for invalid in [
        json!({}),
        json!({"notes_enabled": true}),
        json!({"live_enabled": false}),
        json!({"notes_enabled": "true", "live_enabled": false}),
        json!({"notes_enabled": true, "live_enabled": "false"}),
        json!({"notes_enabled": 1, "live_enabled": false}),
        json!({"notes_enabled": true, "live_enabled": 0}),
        json!({"notes_enabled": null, "live_enabled": false}),
        json!({"notes_enabled": true, "live_enabled": null}),
        json!({"notes_enabled": true, "live_enabled": false, "extra": false}),
    ] {
        assert!(
            serde_json::from_value::<CaptureModes>(invalid.clone()).is_err(),
            "accepted invalid modes JSON {invalid}"
        );
    }
}

#[test]
fn modes_allow_notes_live_or_both_but_reject_both_disabled() {
    for notes_enabled in [false, true] {
        for live_enabled in [false, true] {
            let modes = CaptureModes {
                notes_enabled,
                live_enabled,
            };
            let expected = if notes_enabled || live_enabled {
                Ok(())
            } else {
                Err(PolicyError::ModesDisabled)
            };
            assert_eq!(validate_modes(&modes), expected, "{modes:?}");
        }
    }
}

#[test]
fn disabled_notes_cannot_authorize_audio_even_with_all_capture_checks_satisfied() {
    let request = CaptureRequest {
        admitted_by_operator: true,
        recording_permission_confirmed: true,
    };
    let live_only = CaptureModes {
        notes_enabled: false,
        live_enabled: true,
    };
    assert_eq!(
        authorize_note_capture(&live_only, &request, true, true),
        Err(PolicyError::NotesDisabled)
    );

    let disabled = CaptureModes {
        notes_enabled: false,
        live_enabled: false,
    };
    assert!(
        authorize_note_capture(&disabled, &request, true, true).is_err(),
        "both disabled must never authorize note audio"
    );
}

#[test]
fn enabled_notes_preserve_every_admission_permission_and_device_requirement() {
    for live_enabled in [false, true] {
        let modes = CaptureModes {
            notes_enabled: true,
            live_enabled,
        };
        for operator_admitted in [false, true] {
            for browser_admitted in [false, true] {
                for permission_confirmed in [false, true] {
                    for devices_off in [false, true] {
                        let request = CaptureRequest {
                            admitted_by_operator: operator_admitted,
                            recording_permission_confirmed: permission_confirmed,
                        };
                        let result =
                            authorize_note_capture(&modes, &request, browser_admitted, devices_off);
                        let state = (
                            live_enabled,
                            operator_admitted,
                            browser_admitted,
                            permission_confirmed,
                            devices_off,
                        );
                        match state {
                            (_, true, true, true, true) => {
                                assert_eq!(result, Ok(()), "{state:?}");
                            }
                            (_, false, true, true, true) | (_, true, false, true, true) => {
                                assert_eq!(
                                    result,
                                    Err(PolicyError::AdmissionRequired),
                                    "{state:?}"
                                );
                            }
                            (_, true, true, false, true) => {
                                assert_eq!(
                                    result,
                                    Err(PolicyError::PermissionRequired),
                                    "{state:?}"
                                );
                            }
                            (_, true, true, true, false) => {
                                assert_eq!(result, Err(PolicyError::DevicesNotOff), "{state:?}");
                            }
                            _ => {
                                assert!(result.is_err(), "activated with missing checks: {state:?}")
                            }
                        }
                    }
                }
            }
        }
    }
}
