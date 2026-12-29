//! The stores that the helper changes. Every user can read them.

use super::State;
use crate::authority::{Authority, all_der};
use crate::{Result, bundle, files};
use serde_json::Value;
use std::path::Path;
use webstack_rpc::TrustState;

const POLICIES: [&str; 2] = [
    "/etc/firefox/policies/policies.json",
    "/etc/firefox-esr/policies/policies.json",
];

fn yes(trusted: bool) -> State {
    let state = if trusted {
        TrustState::Trusted
    } else {
        TrustState::NotTrusted
    };
    (state, None)
}

pub fn system_state(ca: &Authority) -> Result<State> {
    Ok(yes(bundle::system()?.is_some_and(|(_, roots)| {
        all_der(&roots).contains(&ca.der)
    })))
}

pub fn policy_state(ca: &Authority) -> Result<State> {
    for file in POLICIES {
        let Some(text) = files::read(Path::new(file))? else {
            continue;
        };
        for cert in installed(&text) {
            if let Ok(Some(pem)) = files::read(Path::new(&cert))
                && all_der(&pem).contains(&ca.der)
            {
                return Ok(yes(true));
            }
        }
    }
    Ok(yes(false))
}

/// The certificate files that a policy file names. Firefox also accepts names
/// without a folder. The helper does not use them.
fn installed(policies: &[u8]) -> Vec<String> {
    let Ok(v) = serde_json::from_slice::<Value>(policies) else {
        return Vec::new();
    };
    v["policies"]["Certificates"]["Install"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|p| p.starts_with('/'))
        .map(str::to_owned)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_policy() {
        let p = br#"{"policies":{"DisableTelemetry":true,"Certificates":{"ImportEnterpriseRoots":true,"Install":["x.crt","/etc/webstack/ca.crt"]}}}"#;
        assert_eq!(installed(p), ["/etc/webstack/ca.crt"]);
        assert!(installed(b"{}").is_empty());
        assert!(installed(b"not json").is_empty());
    }
}
