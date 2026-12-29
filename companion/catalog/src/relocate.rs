//! conda placeholder replacement (catalog.md 5 `relocate`).

use crate::model::{RelocateEntry, RelocateMode};
use crate::{Error, Result};
use std::fs;
use std::path::{Component, Path};

/// Replaces each placeholder with `prefix` (the final build folder path).
/// Runs in the temporary folder `dir`, before the rename into place.
pub fn relocate(dir: &Path, prefix: &str, entries: &[RelocateEntry]) -> Result<()> {
    replace(dir, None, prefix, entries)
}

/// The same for a build that has the path `old` in place of the placeholder.
pub fn relocate_again(
    dir: &Path,
    old: &str,
    prefix: &str,
    entries: &[RelocateEntry],
) -> Result<()> {
    replace(dir, Some(old), prefix, entries)
}

fn replace(dir: &Path, old: Option<&str>, prefix: &str, entries: &[RelocateEntry]) -> Result<()> {
    for e in entries {
        let rel = Path::new(&e.path);
        if !rel
            .components()
            .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
        {
            return Err(Error::Relocate(format!(
                "path outside the build folder: {}",
                e.path
            )));
        }
        let file = dir.join(rel);
        let meta = fs::symlink_metadata(&file)?;
        if !meta.is_file() {
            return Err(Error::Relocate(format!("not a plain file: {}", e.path)));
        }
        let data = fs::read(&file)?;
        let old = old.unwrap_or(&e.placeholder).as_bytes();
        let out = match e.mode {
            RelocateMode::Text => replace_text(&data, old, prefix.as_bytes()),
            RelocateMode::Binary => {
                replace_binary(&data, old, prefix.as_bytes(), e.placeholder.len())
                    .map_err(|m| Error::Relocate(format!("{}: {m}", e.path)))?
            }
        };
        if out != data {
            let perms = meta.permissions();
            fs::write(&file, out)?;
            fs::set_permissions(&file, perms)?;
        }
    }
    Ok(())
}

fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from >= hay.len() {
        return None;
    }
    hay[from..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| p + from)
}

/// Plain replace of every placeholder.
pub fn replace_text(data: &[u8], placeholder: &[u8], prefix: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut pos = 0;
    while let Some(i) = find(data, placeholder, pos) {
        out.extend_from_slice(&data[pos..i]);
        out.extend_from_slice(prefix);
        pos = i + placeholder.len();
    }
    out.extend_from_slice(&data[pos..]);
    out
}

/// In each C string that contains `old`, replace it and pad the end of the
/// string with NUL bytes, so the length stays the same (as conda does).
/// `room` is the length of the placeholder, for which the string was made. The
/// prefix must not be longer.
pub fn replace_binary(
    data: &[u8],
    old: &[u8],
    prefix: &[u8],
    room: usize,
) -> std::result::Result<Vec<u8>, String> {
    if prefix.len() > room {
        return Err(format!(
            "the build folder path has {} characters; the maximum is {room}",
            prefix.len(),
        ));
    }
    let mut out = data.to_vec();
    let mut pos = 0;
    while let Some(start) = find(data, old, pos) {
        // The C string runs from `start` to the next NUL (or end of data).
        let end = data[start..]
            .iter()
            .position(|&b| b == 0)
            .map_or(data.len(), |p| start + p);
        let s = &data[start..end];
        let replaced = replace_text(s, old, prefix);
        // An earlier replacement padded the string with NUL bytes.
        let new_end = end.max(start + replaced.len());
        if data
            .get(end..new_end)
            .is_none_or(|pad| pad.iter().any(|&b| b != 0))
        {
            return Err("the file has no room for the build folder path".into());
        }
        out[start..start + replaced.len()].copy_from_slice(&replaced);
        for b in &mut out[start + replaced.len()..new_end] {
            *b = 0;
        }
        pos = new_end;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text() {
        assert_eq!(
            replace_text(b"a=/PH/lib b=/PH", b"/PH", b"/opt/x"),
            b"a=/opt/x/lib b=/opt/x"
        );
    }

    #[test]
    fn binary_keeps_length() {
        let ph = b"/placeholder_placeholder";
        let mut data = b"\x7fELF\0".to_vec();
        data.extend_from_slice(ph);
        data.extend_from_slice(b"/lib:");
        data.extend_from_slice(ph);
        data.extend_from_slice(b"/share\0tail");
        let out = replace_binary(&data, ph, b"/opt/b", ph.len()).unwrap();
        assert_eq!(out.len(), data.len());
        let s = &out[5..];
        let end = s.iter().position(|&b| b == 0).unwrap();
        assert_eq!(&s[..end], b"/opt/b/lib:/opt/b/share");
        assert!(out.ends_with(b"\0tail"));
    }

    #[test]
    fn binary_too_long() {
        assert!(replace_binary(b"/ph\0", b"/ph", b"/longer", 3).is_err());
    }

    #[test]
    fn binary_again() {
        let ph = b"/placeholder_placeholder";
        let data = [b"a\0", &ph[..], b"/lib:", ph, b"/share\0tail"].concat();
        let direct = |prefix: &[u8]| replace_binary(&data, ph, prefix, ph.len()).unwrap();
        let first = direct(b"/opt/b");
        for new in [&b"/a/longer/path"[..], b"/b", b"/placeholder_placeholdeX"] {
            let again = replace_binary(&first, b"/opt/b", new, ph.len()).unwrap();
            assert_eq!(again, direct(new));
        }
        let too_long = [&ph[..], b"x"].concat();
        assert!(replace_binary(&first, b"/opt/b", &too_long, ph.len()).is_err());
        // Not the text after the string.
        assert!(replace_binary(b"/b\0\0tail", b"/b", b"/long", 9).is_err());
    }
}
