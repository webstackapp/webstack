//! The mail program of PHP in a project without Mailpit. It sends
//! nothing, so a test cannot send mail to real persons by accident.

use std::fs::OpenOptions;
use std::io::{Result, Write};
use std::path::Path;
use time::OffsetDateTime;
use time::macros::format_description;

const REASON: &str = "Webstack did not send this mail, because the project does not use Mailpit. \
                      Add Mailpit on the Services tab of the project.";

/// Refuses one mail. `mark` tells the app about it. `log` is the PHP log.
pub fn refuse(mark: &Path, log: &Path) {
    // PHP writes the complete mail before it asks for the result.
    let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
    eprintln!("{REASON}");
    for result in [std::fs::write(mark, ""), write_log(log)] {
        if let Err(e) = result {
            eprintln!("webstack: {e}");
        }
    }
}

/// One line in the format of PHP.
fn write_log(log: &Path) -> Result<()> {
    let format = format_description!("[day]-[month repr:short]-[year] [hour]:[minute]:[second]");
    let now = OffsetDateTime::now_utc()
        .format(format)
        .map_err(std::io::Error::other)?;
    let mut file = OpenOptions::new().create(true).append(true).open(log)?;
    file.write_all(format!("[{now} UTC] {REASON}\n").as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_the_reason_to_the_log() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("php-error.log");
        write_log(&log).unwrap();
        write_log(&log).unwrap();
        let text = std::fs::read_to_string(log).unwrap();
        assert_eq!(text.lines().count(), 2);
        assert!(text.starts_with('['));
        assert!(text.contains(" UTC] Webstack did not send this mail"));
    }
}
