//! AI titles eigenform keeps for the sessions it names.
//!
//! Claude Code generates a session's `ai-title` only while the session has no name, and
//! never revisits it. eigenform names every session it launches (`address`), so the
//! daemon titles those sessions itself and checks the title again as the work moves on.
//! It keeps one file per session under `<state_dir>/titles/`. The forest shows that
//! title when there is one (it is always newer than any `ai-title` the transcript
//! carries), then the `ai-title`, then the last prompt.

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// How far back to look for the session's title rows. Claude Code re-appends them as
/// the session runs, so they sit near the end.
const TITLE_WINDOW: u64 = 1024 * 1024;
/// Longest title kept, in chars.
const TITLE_MAX: usize = 80;

/// Serializes read-modify-write of the title files across hook threads.
static STORE: Mutex<()> = Mutex::new(());

#[derive(Debug, Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    title: Option<String>,
    /// Prompts typed since the title was last generated or checked.
    #[serde(default)]
    prompts: u32,
}

fn title_path(state_dir: &Path, uuid: &str) -> PathBuf {
    state_dir.join("titles").join(format!("{uuid}.json"))
}

fn load(state_dir: &Path, uuid: &str) -> Stored {
    fs::read_to_string(title_path(state_dir, uuid))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Written to a temp file and renamed, so a reader never sees half of one.
fn store(state_dir: &Path, uuid: &str, stored: &Stored) -> std::io::Result<()> {
    let path = title_path(state_dir, uuid);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec(stored)?)?;
    fs::rename(&tmp, &path)
}

/// The title eigenform generated for this session, if any.
pub fn generated_title(state_dir: &Path, uuid: &str) -> Option<String> {
    load(state_dir, uuid).title.filter(|t| !t.trim().is_empty())
}

/// Store a generated title and restart the prompt count. Returns the title as stored.
pub fn save_title(state_dir: &Path, uuid: &str, raw: &str) -> std::io::Result<String> {
    let title = clean_title(raw)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "empty title"))?;
    let _guard = STORE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    store(
        state_dir,
        uuid,
        &Stored {
            title: Some(title.clone()),
            prompts: 0,
        },
    )?;
    Ok(title)
}

/// Count one more prompt for this session; the count since its title was last set or
/// checked.
pub fn count_prompt(state_dir: &Path, uuid: &str) -> u32 {
    let _guard = STORE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut stored = load(state_dir, uuid);
    stored.prompts = stored.prompts.saturating_add(1);
    let _ = store(state_dir, uuid, &stored);
    stored.prompts
}

/// The title was checked and still fits (or the check failed): count afresh.
pub fn reset_prompt_count(state_dir: &Path, uuid: &str) {
    let _guard = STORE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut stored = load(state_dir, uuid);
    stored.prompts = 0;
    let _ = store(state_dir, uuid, &stored);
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

/// What the end of a transcript says about its title rows.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct TitleRows {
    /// It has a `custom-title`: a name, so Claude Code won't title it.
    pub named: bool,
    /// Its last `ai-title`.
    pub ai_title: Option<String>,
}

/// Read the title rows from the end of a transcript.
pub fn title_rows(transcript: &Path) -> TitleRows {
    let mut rows = TitleRows::default();
    let Ok(mut file) = fs::File::open(transcript) else {
        return rows;
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut buf = Vec::new();
    if file
        .seek(SeekFrom::Start(len.saturating_sub(TITLE_WINDOW)))
        .is_err()
        || file.read_to_end(&mut buf).is_err()
    {
        return rows;
    }
    for line in String::from_utf8_lossy(&buf).lines() {
        if !line.contains("-title\"") {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        match value.get("type").and_then(|t| t.as_str()) {
            Some("custom-title") => rows.named = true,
            Some("ai-title") => {
                if let Some(t) = value.get("aiTitle").and_then(|t| t.as_str()) {
                    rows.ai_title = Some(t.to_string());
                }
            }
            _ => {}
        }
    }
    rows
}

/// Whether eigenform should title this session now: it has a name, so Claude Code
/// won't, and neither Claude Code nor eigenform has titled it yet.
pub fn needs_generated_title(state_dir: &Path, uuid: &str, transcript: &Path) -> bool {
    if generated_title(state_dir, uuid).is_some() {
        return false;
    }
    let rows = title_rows(transcript);
    rows.named && rows.ai_title.is_none()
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
                r#"{"type":"custom-title","customTitle":"app-454496"}"#,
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
    fn claude_titles_unnamed_sessions_and_keeps_the_title_a_pinned_one_had() {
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
                r#"{"type":"custom-title","customTitle":"app-454496"}"#,
            ],
        );
        assert!(!needs_generated_title(&state, ID, &titled));
        assert_eq!(
            title_rows(&titled),
            TitleRows {
                named: true,
                ai_title: Some("Retrieval eval".into())
            }
        );
    }

    #[test]
    fn prompts_count_up_and_a_new_title_or_a_check_starts_them_over() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(count_prompt(dir.path(), ID), 1);
        assert_eq!(count_prompt(dir.path(), ID), 2);
        save_title(dir.path(), ID, "Fix the login redirect").unwrap();
        assert_eq!(count_prompt(dir.path(), ID), 1);
        reset_prompt_count(dir.path(), ID);
        assert_eq!(count_prompt(dir.path(), ID), 1);
        assert_eq!(
            generated_title(dir.path(), ID).as_deref(),
            Some("Fix the login redirect")
        );
    }

    #[test]
    fn a_blank_answer_is_not_stored() {
        let dir = tempfile::tempdir().unwrap();
        assert!(save_title(dir.path(), ID, "  \n\"\"\n").is_err());
        assert_eq!(generated_title(dir.path(), ID), None);
    }
}
