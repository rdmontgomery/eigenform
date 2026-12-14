//! AI titles eigenform writes for the sessions Claude Code won't title.
//!
//! Claude Code generates a session's `ai-title` only while the session has no name, and
//! eigenform names every session it launches (`address`). So for those sessions the
//! daemon asks a model for a title itself and keeps it here, one file per session under
//! `<state_dir>/titles/`. The forest shows Claude Code's own `ai-title` when there is
//! one, then this, then the last prompt.

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// How far back to look for the session's title rows. Claude Code re-appends them as
/// the session runs, so they sit near the end.
const TITLE_WINDOW: u64 = 1024 * 1024;
/// Longest title kept, in chars.
const TITLE_MAX: usize = 80;

fn title_path(state_dir: &Path, uuid: &str) -> PathBuf {
    state_dir.join("titles").join(format!("{uuid}.txt"))
}

/// The title eigenform generated for this session, if any.
pub fn generated_title(state_dir: &Path, uuid: &str) -> Option<String> {
    let text = fs::read_to_string(title_path(state_dir, uuid)).ok()?;
    let title = text.trim();
    (!title.is_empty()).then(|| title.to_string())
}

/// Store a generated title. Written to a temp file and renamed, so a reader never sees
/// half of one. Returns the title as stored.
pub fn save_title(state_dir: &Path, uuid: &str, raw: &str) -> std::io::Result<String> {
    let title = clean_title(raw)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "empty title"))?;
    let path = title_path(state_dir, uuid);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("txt.tmp");
    fs::write(&tmp, format!("{title}\n"))?;
    fs::rename(&tmp, &path)?;
    Ok(title)
}

/// One line, no wrapping quotes or trailing period, at most [`TITLE_MAX`] chars.
fn clean_title(raw: &str) -> Option<String> {
    let line = raw.lines().map(str::trim).find(|l| !l.is_empty())?;
    let line = line
        .trim_matches(|c| matches!(c, '"' | '\'' | '`' | '*'))
        .trim_end_matches('.')
        .trim();
    let title: String = line.chars().take(TITLE_MAX).collect();
    let title = title.trim().to_string();
    (!title.is_empty()).then_some(title)
}

/// Whether eigenform should title this session: it has a name (`custom-title`), so
/// Claude Code won't, and neither Claude Code nor eigenform has titled it yet.
pub fn needs_generated_title(state_dir: &Path, uuid: &str, transcript: &Path) -> bool {
    if generated_title(state_dir, uuid).is_some() {
        return false;
    }
    let Ok(mut file) = fs::File::open(transcript) else {
        return false;
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut buf = Vec::new();
    if file
        .seek(SeekFrom::Start(len.saturating_sub(TITLE_WINDOW)))
        .is_err()
        || file.read_to_end(&mut buf).is_err()
    {
        return false;
    }
    let text = String::from_utf8_lossy(&buf);
    let mut named = false;
    for line in text.lines() {
        if line.contains("\"ai-title\"") && row_type(line) == Some("ai-title") {
            return false;
        }
        if line.contains("\"custom-title\"") && row_type(line) == Some("custom-title") {
            named = true;
        }
    }
    named
}

fn row_type(line: &str) -> Option<&'static str> {
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    match value.get("type")?.as_str()? {
        "ai-title" => Some("ai-title"),
        "custom-title" => Some("custom-title"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "45449623-937d-4361-a8b5-0614c90a8d12";

    fn transcript(dir: &Path, rows: &[&str]) -> PathBuf {
        let path = dir.join(format!("{ID}.jsonl"));
        fs::write(&path, rows.join("\n") + "\n").unwrap();
        path
    }

    #[test]
    fn a_named_untitled_session_needs_a_title_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = transcript(
            dir.path(),
            &[
                r#"{"type":"custom-title","customTitle":"app-4544"}"#,
                r#"{"type":"user","message":{"content":"fix the login"}}"#,
            ],
        );
        let state = dir.path().join("state");
        assert!(needs_generated_title(&state, ID, &path));
        assert_eq!(
            save_title(&state, ID, "\"Fix the login redirect.\"\n").unwrap(),
            "Fix the login redirect"
        );
        assert_eq!(
            generated_title(&state, ID).as_deref(),
            Some("Fix the login redirect")
        );
        assert!(!needs_generated_title(&state, ID, &path));
    }

    #[test]
    fn claude_titles_unnamed_and_already_titled_sessions_itself() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let unnamed = transcript(
            dir.path(),
            &[r#"{"type":"user","message":{"content":"hi"}}"#],
        );
        assert!(!needs_generated_title(&state, ID, &unnamed));
        let titled = transcript(
            dir.path(),
            &[
                r#"{"type":"ai-title","aiTitle":"Retrieval eval"}"#,
                r#"{"type":"custom-title","customTitle":"app-4544"}"#,
            ],
        );
        assert!(!needs_generated_title(&state, ID, &titled));
    }

    #[test]
    fn a_blank_answer_is_not_stored() {
        let dir = tempfile::tempdir().unwrap();
        assert!(save_title(dir.path(), ID, "  \n\"\"\n").is_err());
        assert_eq!(generated_title(dir.path(), ID), None);
    }
}
