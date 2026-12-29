//! NSS databases: Chrome on Linux and the Firefox profiles.

use super::{State, failed, run};
use crate::Result;
use crate::authority::{Authority, NAME, all_der};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use webstack_rpc::{ErrorCode, RpcError, TrustState, TrustStore};

/// Trusted to sign certificates of servers.
const FLAGS: &str = "C,,";

/// `system`: Firefox trusts the CA through the store of the system.
pub fn state(
    ca: &Authority,
    certutil: Option<&Path>,
    store: TrustStore,
    system: bool,
) -> Result<State> {
    let home = home().unwrap_or_default();
    state_of(ca, certutil, store, &databases(store), |db| {
        !(system && uses_system(&home, db))
    })
}

/// `needed`: Firefox trusts the CA only if this profile does.
fn state_of(
    ca: &Authority,
    certutil: Option<&Path>,
    store: TrustStore,
    dbs: &[PathBuf],
    needed: impl Fn(&PathBuf) -> bool,
) -> Result<State> {
    if dbs.is_empty() && store == TrustStore::FirefoxProfiles {
        return Ok((TrustState::Unavailable, Some(none(store).into())));
    }
    let Some(tool) = certutil else {
        let state = if dbs.is_empty() || dbs.iter().any(&needed) {
            TrustState::NeedsCertutil
        } else {
            TrustState::NotNeeded
        };
        return Ok((state, None));
    };
    if dbs.is_empty() {
        // `install` makes the database.
        return Ok((TrustState::NotTrusted, Some(none(store).into())));
    }
    let total = dbs.len();
    let mut good = 0;
    let mut problem = None;
    let mut missing = false;
    for db in dbs {
        match trusted(tool, db, ca) {
            Ok(true) => {
                good += 1;
                continue;
            }
            Ok(false) => {
                // The CA of an earlier installation has the same name.
                if named(tool, db).is_ok_and(|certs| certs.is_some()) {
                    problem = Some("a profile has an old CA of Webstack".into());
                    missing = true;
                }
            }
            Err(e) => problem = e.data.detail,
        }
        missing |= needed(db);
    }
    if good == total {
        return Ok((TrustState::Trusted, None));
    }
    if !missing {
        return Ok((TrustState::NotNeeded, None));
    }
    let count = (good > 0).then(|| format!("{good} of {total} profiles trust the CA"));
    Ok((TrustState::NotTrusted, problem.or(count)))
}

pub fn install(ca: &Authority, certutil: Option<&Path>, store: TrustStore) -> Result<()> {
    let tool = certutil.ok_or_else(no_tool)?;
    let mut dbs = databases(store);
    if dbs.is_empty() {
        if store != TrustStore::NssChrome {
            return Err(RpcError::new(ErrorCode::NotFound, none(store), None));
        }
        // Chrome uses this database when it starts for the first time.
        dbs.push(new_chrome_database(tool)?);
    }
    each(&dbs, |db| {
        if trusted(tool, db, ca)? {
            return Ok(());
        }
        // An old CA has the same name.
        delete(tool, db)?;
        run(certutil_on(tool, db)
            .args(["-A", "-t", FLAGS, "-n", NAME, "-i"])
            .arg(&ca.cert_path))?;
        Ok(())
    })
}

pub fn remove(certutil: Option<&Path>, store: TrustStore) -> Result<()> {
    let dbs = databases(store);
    if dbs.is_empty() {
        return Ok(());
    }
    let tool = certutil.ok_or_else(no_tool)?;
    each(&dbs, |db| delete(tool, db))
}

/// Does the work for all databases, also when one of them fails.
fn each(dbs: &[PathBuf], work: impl Fn(&Path) -> Result<()>) -> Result<()> {
    let mut last = Ok(());
    for db in dbs {
        if let Err(mut e) = work(db) {
            let why = e.data.detail.unwrap_or_default();
            e.data.detail = Some(format!("{}: {why}", db.display()));
            last = Err(e);
        }
    }
    last
}

fn trusted(tool: &Path, db: &Path, ca: &Authority) -> Result<bool> {
    let Some(certs) = named(tool, db)? else {
        return Ok(false);
    };
    // `-V -u L` checks the trust flags: "SSL CA".
    Ok(certs == [ca.der.as_slice()]
        && run(certutil_on(tool, db).args(["-V", "-u", "L", "-n", NAME])).is_ok())
}

/// The certificates with our name, `None` if there are none.
fn named(tool: &Path, db: &Path) -> Result<Option<Vec<Vec<u8>>>> {
    // The list shows if the database is readable. A missing name is an error
    // of the second call.
    run(certutil_on(tool, db).arg("-L"))?;
    match run(certutil_on(tool, db).args(["-L", "-a", "-n", NAME])) {
        Ok(out) => Ok(Some(all_der(&out.stdout)).filter(|c| !c.is_empty())),
        Err(_) => Ok(None),
    }
}

fn delete(tool: &Path, db: &Path) -> Result<()> {
    // Each call removes one certificate.
    for _ in 0..20 {
        if named(tool, db)?.is_none() {
            return Ok(());
        }
        run(certutil_on(tool, db).args(["-D", "-n", NAME]))?;
    }
    Err(failed("certutil", "the old CA is still there".into()))
}

fn certutil_on(tool: &Path, db: &Path) -> Command {
    let mut arg = std::ffi::OsString::from("sql:");
    arg.push(db);
    let mut c = Command::new(tool);
    c.arg("-d").arg(arg);
    c
}

fn none(store: TrustStore) -> &'static str {
    match store {
        TrustStore::NssChrome => "Chrome has no certificate database",
        _ => "there is no Firefox profile",
    }
}

fn no_tool() -> RpcError {
    RpcError::new(
        ErrorCode::NotFound,
        "certutil is not installed",
        Some("certutil is not installed".into()),
    )
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|h| h.is_absolute())
}

fn databases(store: TrustStore) -> Vec<PathBuf> {
    let Some(home) = home() else {
        return Vec::new();
    };
    let mut dbs = match store {
        TrustStore::NssChrome => chrome(&home, &data_home(&home)),
        _ => firefox(&home),
    };
    dbs.retain(|d| d.join("cert9.db").is_file());
    dbs.sort();
    dbs.dedup();
    dbs
}

fn data_home(home: &Path) -> PathBuf {
    std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(".local/share"))
}

/// Chrome uses only the old folder when it exists.
fn chrome(home: &Path, data_home: &Path) -> Vec<PathBuf> {
    let old = home.join(".pki/nssdb");
    let main = if old.is_dir() {
        old
    } else {
        data_home.join("pki/nssdb")
    };
    vec![main, home.join("snap/chromium/current/.pki/nssdb")]
}

fn new_chrome_database(tool: &Path) -> Result<PathBuf> {
    let home = home()
        .ok_or_else(|| RpcError::new(ErrorCode::NotFound, "the home folder is not known", None))?;
    let db = chrome(&home, &data_home(&home)).swap_remove(0);
    crate::files::private_dir(&db)?;
    run(certutil_on(tool, &db).args(["-N", "--empty-password"]))?;
    Ok(db)
}

/// Firefox reads the Firefox policy (Linux) or the login keychain (macOS,
/// `security.enterprise_roots.enabled`). In a Snap or a Flatpak it cannot
/// read the policy or the certificate file of the policy.
fn uses_system(home: &Path, db: &Path) -> bool {
    !SANDBOXES.iter().any(|s| db.starts_with(home.join(s)))
}

const SANDBOXES: [&str; 2] = ["snap", ".var/app"];

fn firefox(home: &Path) -> Vec<PathBuf> {
    let roots: &[&str] = if cfg!(target_os = "macos") {
        &["Library/Application Support/Firefox"]
    } else {
        &[
            ".mozilla/firefox",
            ".config/mozilla/firefox",
            "snap/firefox/common/.mozilla/firefox",
            ".var/app/org.mozilla.firefox/.mozilla/firefox",
        ]
    };
    roots
        .iter()
        .map(|r| home.join(r))
        .filter_map(|r| Some((fs::read_to_string(r.join("profiles.ini")).ok()?, r)))
        .flat_map(|(ini, root)| profiles(&ini, &root))
        .collect()
}

/// The profile folders of a `profiles.ini`.
fn profiles(ini: &str, root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut in_profile = false;
    for line in ini.lines().map(str::trim) {
        if line.starts_with('[') {
            in_profile = line.starts_with("[Profile");
        } else if in_profile && let Some(path) = line.strip_prefix("Path=") {
            // An absolute path replaces the root.
            out.push(root.join(path));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_profiles_ini() {
        let ini = "[Install4F96D1932A9F858E]\nDefault=Profiles/b.default-release\nLocked=1\n\n\
                   [Profile1]\r\nName=default\r\nIsRelative=1\r\nPath=Profiles/a.default\r\n\n\
                   [Profile0]\nName=x\nIsRelative=0\nPath=/other/place\n\n[General]\nVersion=2\n";
        assert_eq!(
            profiles(ini, Path::new("/ff")),
            [
                Path::new("/ff/Profiles/a.default"),
                Path::new("/other/place")
            ]
        );
    }

    #[test]
    fn a_profile_can_use_the_system() {
        let uses = |db: &str| uses_system(Path::new("/h"), Path::new(db));
        assert!(uses("/h/.mozilla/firefox/a.default"));
        assert!(uses("/h/.config/mozilla/firefox/a.default"));
        assert!(!uses("/h/snap/firefox/common/.mozilla/firefox/a.default"));
        assert!(!uses("/h/.var/app/org.mozilla.firefox/.mozilla/firefox/a"));
    }

    #[test]
    fn a_profile_needs_no_ca_when_firefox_has_it_from_the_system() {
        let dir = tempfile::tempdir().unwrap();
        let ca = Authority::ensure(&dir.path().join("ca")).unwrap().0;
        let store = TrustStore::FirefoxProfiles;
        let dbs = [dir.path().join("a"), dir.path().join("b")];
        let state =
            |tool, needed: &dyn Fn(&PathBuf) -> bool| state_of(&ca, tool, store, &dbs, needed);
        assert_eq!(
            state(None, &|_| false).unwrap(),
            (TrustState::NotNeeded, None)
        );
        assert_eq!(
            state(None, &|db| db.ends_with("b")).unwrap(),
            (TrustState::NeedsCertutil, None)
        );
        let Some(tool) = super::super::find_certutil() else {
            return;
        };
        for db in &dbs {
            fs::create_dir(db).unwrap();
            run(certutil_on(&tool, db).args(["-N", "--empty-password"])).unwrap();
        }
        let get = |needed: &dyn Fn(&PathBuf) -> bool| state(Some(&tool), needed).unwrap().0;
        assert_eq!(get(&|_| false), TrustState::NotNeeded);
        assert_eq!(get(&|db| db.ends_with("b")), TrustState::NotTrusted);
        let add = |db| {
            run(certutil_on(&tool, db)
                .args(["-A", "-t", FLAGS, "-n", NAME, "-i"])
                .arg(&ca.cert_path))
            .unwrap()
        };
        add(&dbs[1]);
        assert_eq!(get(&|db| db.ends_with("b")), TrustState::NotNeeded);
        assert_eq!(get(&|_| true), TrustState::NotTrusted);
        // The user can remove this one.
        add(&dbs[0]);
        assert_eq!(get(&|_| false), TrustState::Trusted);
        // A new installation has a new CA with the same name.
        let ca = Authority::ensure(&dir.path().join("new")).unwrap().0;
        let old = state_of(&ca, Some(&tool), store, &dbs, |_| false).unwrap();
        assert_eq!(old.0, TrustState::NotTrusted);
        assert!(old.1.unwrap().contains("old CA"));
    }

    #[test]
    fn chrome_folder() {
        let home = tempfile::tempdir().unwrap();
        let data = home.path().join(".local/share");
        assert_eq!(chrome(home.path(), &data)[0], data.join("pki/nssdb"));
        fs::create_dir_all(home.path().join(".pki/nssdb")).unwrap();
        assert_eq!(
            chrome(home.path(), &data)[0],
            home.path().join(".pki/nssdb")
        );
    }
}
