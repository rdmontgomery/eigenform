//! The name a session is messaged by, kept the same across every relaunch.
//!
//! Claude Code picks a session's messaging name itself: `<dir>-<2 random hex>` until the
//! session has an AI title, then the title, which a resume also adopts. So the address a
//! peer remembered stops resolving once the session relaunches (spike 19). A name set with
//! `--name` is recorded in the transcript as a `custom-title` row and wins over both, on
//! later turns and on later resumes. eigenform passes one on every launch and resume.

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::Path;

/// Longest slug kept from the directory name, so a long worktree name still leaves the
/// uuid part readable in a rail row.
const SLUG_MAX: usize = 32;
/// Hex digits of the uuid in an address. 24 bits: two sessions in one directory
/// collide with about a 1% chance only after some 600 have run there.
const UUID_DIGITS: usize = 6;

/// The address eigenform gives a session it launches: `<dir slug>-<uuid prefix>`, a pure
/// function of where it runs and its id, so a relaunch recomputes the same one.
pub fn peer_address(cwd: &Path, uuid: &str) -> String {
    let base = cwd
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let mut slug = String::new();
    for c in base.chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    slug.truncate(SLUG_MAX);
    let slug = slug.trim_end_matches('-');
    let slug = if slug.is_empty() { "session" } else { slug };
    let id: String = uuid
        .chars()
        .filter(char::is_ascii_hexdigit)
        .take(UUID_DIGITS)
        .collect::<String>()
        .to_lowercase();
    format!("{slug}-{id}")
}

/// The name a session was given with `--name` or `/rename`: its transcript's last
/// `custom-title`. Reads the whole file, so call it once per launch, not per poll.
pub fn pinned_name(transcript: &Path) -> Option<String> {
    let file = fs::File::open(transcript).ok()?;
    let mut name = None;
    for line in BufReader::new(file).lines() {
        let Ok(line) = line else { break };
        if !line.contains("\"custom-title\"") {
            continue;
        }
        if let Some(title) = custom_title(&line) {
            name = Some(title);
        }
    }
    name
}

/// The `customTitle` of a `custom-title` row, if `line` is one.
pub(crate) fn custom_title(line: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    if value.get("type").and_then(|t| t.as_str()) != Some("custom-title") {
        return None;
    }
    value
        .get("customTitle")
        .and_then(|t| t.as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
}

/// The name to launch or resume a session under: the one it was already given, else
/// [`peer_address`].
pub fn launch_name(cwd: &Path, uuid: &str, transcript: Option<&Path>) -> String {
    transcript
        .and_then(pinned_name)
        .unwrap_or_else(|| peer_address(cwd, uuid))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const ID: &str = "6267b769-0e36-4e12-8caa-29f9d9958f24";

    #[test]
    fn address_is_the_dir_slug_and_the_uuid_prefix() {
        assert_eq!(peer_address(Path::new("/w/app"), ID), "app-6267b7");
        assert_eq!(
            peer_address(Path::new("/w/feat-ABC-12 Experiment_runner"), ID),
            "feat-abc-12-experiment-runner-6267b7"
        );
    }

    #[test]
    fn address_stays_readable_for_long_and_odd_dirs() {
        let long = peer_address(
            Path::new("/w/a-very-long-worktree-name-that-keeps-going-on"),
            ID,
        );
        assert_eq!(long, "a-very-long-worktree-name-that-k-6267b7");
        assert_eq!(peer_address(Path::new("/"), ID), "session-6267b7");
        assert_eq!(peer_address(Path::new("/w/__"), ID), "session-6267b7");
        assert_eq!(peer_address(Path::new("/w/app-"), ID), "app-6267b7");
    }

    #[test]
    fn the_same_session_gets_the_same_address_every_time() {
        let cwd = Path::new("/w/app");
        assert_eq!(peer_address(cwd, ID), peer_address(cwd, ID));
        assert_ne!(
            peer_address(cwd, ID),
            peer_address(cwd, "45449623-937d-4361-a8b5-0614c90a8d12")
        );
    }

    #[test]
    fn a_pinned_name_is_the_last_custom_title() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(format!("{ID}.jsonl"));
        let mut f = fs::File::create(&path).unwrap();
        writeln!(f, r#"{{"type":"ai-title","aiTitle":"Single word reply"}}"#).unwrap();
        writeln!(f, r#"{{"type":"custom-title","customTitle":"app-6267b7"}}"#).unwrap();
        writeln!(
            f,
            r#"{{"type":"user","message":{{"content":"mentions \"custom-title\" in text"}}}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"type":"custom-title","customTitle":"renamed by hand"}}"#
        )
        .unwrap();
        drop(f);
        assert_eq!(pinned_name(&path).as_deref(), Some("renamed by hand"));
        assert_eq!(
            launch_name(Path::new("/w/app"), ID, Some(&path)),
            "renamed by hand"
        );
    }

    #[test]
    fn an_unpinned_session_launches_under_its_address() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(format!("{ID}.jsonl"));
        fs::write(&path, "{\"type\":\"ai-title\",\"aiTitle\":\"A title\"}\n").unwrap();
        assert_eq!(pinned_name(&path), None);
        assert_eq!(
            launch_name(Path::new("/w/app"), ID, Some(&path)),
            "app-6267b7"
        );
        assert_eq!(launch_name(Path::new("/w/app"), ID, None), "app-6267b7");
    }
}
