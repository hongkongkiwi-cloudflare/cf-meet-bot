use serde::Deserialize;
use subtle::ConstantTimeEq;

#[derive(Debug, PartialEq, Eq)]
pub enum PolicyError {
    InvalidMeetUrl,
    Unauthorized,
    ConsentRequired,
    AdmissionRequired,
    PermissionRequired,
    DevicesNotOff,
    AlreadyRunning,
    ModesDisabled,
    NotesDisabled,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CaptureModes {
    pub notes_enabled: bool,
    pub live_enabled: bool,
}
impl Default for CaptureModes {
    fn default() -> Self {
        Self {
            notes_enabled: true,
            live_enabled: false,
        }
    }
}
pub fn validate_modes(modes: &CaptureModes) -> Result<(), PolicyError> {
    if !modes.notes_enabled && !modes.live_enabled {
        return Err(PolicyError::ModesDisabled);
    }
    Ok(())
}
pub fn authorize_note_capture(
    modes: &CaptureModes,
    request: &CaptureRequest,
    admitted: bool,
    devices_off: bool,
) -> Result<(), PolicyError> {
    validate_modes(modes)?;
    if !modes.notes_enabled {
        return Err(PolicyError::NotesDisabled);
    }
    validate_capture(request, admitted, devices_off)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartRequest {
    pub meet_url: String,
    pub consent_acknowledged: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CaptureRequest {
    pub admitted_by_operator: bool,
    pub recording_permission_confirmed: bool,
}

pub fn validate_meet_url(url: &str) -> Result<String, PolicyError> {
    let code = url
        .strip_prefix("https://meet.google.com/")
        .ok_or(PolicyError::InvalidMeetUrl)?;
    if code.len() != 12
        || !code.bytes().enumerate().all(|(index, byte)| {
            if index == 3 || index == 8 {
                byte == b'-'
            } else {
                byte.is_ascii_lowercase()
            }
        })
    {
        return Err(PolicyError::InvalidMeetUrl);
    }
    Ok(url.to_owned())
}

pub fn authorize(expected_token: &str, authorization: Option<&str>) -> Result<(), PolicyError> {
    let token = authorization
        .and_then(|value| value.strip_prefix("Bearer "))
        .ok_or(PolicyError::Unauthorized)?;
    if expected_token.is_empty() || !bool::from(expected_token.as_bytes().ct_eq(token.as_bytes())) {
        return Err(PolicyError::Unauthorized);
    }
    Ok(())
}

pub fn validate_start(request: &StartRequest) -> Result<String, PolicyError> {
    if !request.consent_acknowledged {
        return Err(PolicyError::ConsentRequired);
    }
    validate_meet_url(&request.meet_url)
}

pub fn validate_capture(
    request: &CaptureRequest,
    admitted_in_browser: bool,
    devices_off_in_browser: bool,
) -> Result<(), PolicyError> {
    if !request.admitted_by_operator || !admitted_in_browser {
        return Err(PolicyError::AdmissionRequired);
    }
    if !request.recording_permission_confirmed {
        return Err(PolicyError::PermissionRequired);
    }
    if !devices_off_in_browser {
        return Err(PolicyError::DevicesNotOff);
    }
    Ok(())
}

#[derive(Default)]
pub struct RunGate {
    active: bool,
}

impl RunGate {
    pub fn try_start(&mut self) -> Result<(), PolicyError> {
        if self.active {
            return Err(PolicyError::AlreadyRunning);
        }
        self.active = true;
        Ok(())
    }

    pub fn finish(&mut self) {
        self.active = false;
    }

    pub fn is_active(&self) -> bool {
        self.active
    }
}
