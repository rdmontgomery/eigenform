//! AI titles for the sessions eigenform names.
//!
//! eigenform pins every session's messaging name with `--name` (`forest::address`), and
//! Claude Code doesn't generate an `ai-title` for a named session. So on a session's
//! turn hooks the daemon checks whether it has neither title, and if so asks a model
//! for one from the first prompt the person typed. The forest shows it in place of the
//! missing `ai-title` (`forest::titles`).

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::AppState;

const MODEL: &str = "haiku";
const TIMEOUT: Duration = Duration::from_secs(60);
/// How much of the first prompt the model sees.
const PROMPT_CHARS: usize = 2000;
/// How far into the transcript to look for the first prompt.
const HEAD_BYTES: u64 = 2 * 1024 * 1024;
/// Claude Code creates the transcript with the first prompt, after `UserPromptSubmit`
/// fires, so the first prompt's hook waits this long for the file.
const TRANSCRIPT_WAIT: Duration = Duration::from_secs(15);
const SYSTEM: &str = "You title Claude Code sessions for a list the user picks sessions \
from. Given the first message the user sent, give a title of 3 to 7 words, in sentence \
case, that says what the session is for. Keep product names, repo names and ticket keys \
as written. No quotes and no trailing period.";

/// Sessions with a title being generated right now, so overlapping hooks start one run.
static RUNNING: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// How the daemon runs the titling model.
#[derive(Clone, Debug)]
pub struct TitleConfig {
    /// The claude binary (`claude`), or a stand-in in tests.
    pub program: String,
}

/// A turn hook arrived (`UserPromptSubmit` or `Stop`): title its session in the
/// background if it needs one. Returns at once.
pub(crate) fn on_turn(state: &AppState, event: &Value) {
    let (Some(cfg), Some(state_dir)) =
        (state.config.titles.clone(), state.config.state_dir.clone())
    else {
        return;
    };
    let field = |k: &str| event.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let (Some(uuid), Some(transcript)) = (field("session_id"), field("transcript_path")) else {
        return;
    };
    let typed = field("prompt");
    if !claim(&uuid) {
        return;
    }
    let events = Arc::clone(&state.events);
    std::thread::spawn(move || {
        let transcript = PathBuf::from(transcript);
        wait_for(&transcript, TRANSCRIPT_WAIT);
        if eigenform_forest::needs_generated_title(&state_dir, &uuid, &transcript) {
            let prompt = first_prompt(&transcript).or(typed.filter(|p| is_titleable(p)));
            if let Some(prompt) = prompt {
                match generate(&cfg, &prompt).and_then(|t| {
                    eigenform_forest::save_title(&state_dir, &uuid, &t).map_err(|e| e.to_string())
                }) {
                    Ok(title) => {
                        events.record("title-generated", json!({ "uuid": uuid, "title": title }))
                    }
                    Err(reason) => {
                        events.record("title-failed", json!({ "uuid": uuid, "reason": reason }))
                    }
                };
            }
        }
        release(&uuid);
    });
}

fn wait_for(path: &Path, limit: Duration) {
    let start = std::time::Instant::now();
    while !path.exists() && start.elapsed() < limit {
        std::thread::sleep(Duration::from_millis(250));
    }
}

fn claim(uuid: &str) -> bool {
    let mut running = RUNNING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    running
        .get_or_insert_with(HashSet::new)
        .insert(uuid.to_string())
}

fn release(uuid: &str) {
    let mut running = RUNNING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(set) = running.as_mut() {
        set.remove(uuid);
    }
}

/// Not a slash command or an empty line.
fn is_titleable(prompt: &str) -> bool {
    let p = prompt.trim();
    !p.is_empty() && !p.starts_with('/')
}

/// The first prompt the person typed, from the head of the transcript.
fn first_prompt(transcript: &Path) -> Option<String> {
    use std::io::{BufRead, BufReader, Read};
    let file = std::fs::File::open(transcript).ok()?;
    BufReader::new(file.take(HEAD_BYTES))
        .lines()
        .map_while(Result::ok)
        .filter_map(|l| serde_json::from_str::<Value>(&l).ok())
        .filter_map(|e| crate::suggest::typed_prompt(&e))
        .find(|p| is_titleable(p))
}

fn schema() -> Value {
    json!({
        "type": "object",
        "properties": { "title": { "type": "string" } },
        "required": ["title"]
    })
}

fn generate(cfg: &TitleConfig, prompt: &str) -> Result<String, String> {
    let prompt: String = prompt.chars().take(PROMPT_CHARS).collect();
    let answer = crate::suggest::headless(
        &cfg.program,
        SYSTEM,
        Some(MODEL),
        &prompt,
        &schema(),
        TIMEOUT,
    )?;
    answer["title"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "the model answered without a title".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_typed_prompt_skips_slash_commands_and_injected_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        let rows = [
            r#"{"type":"custom-title","customTitle":"app-4544"}"#,
            r#"{"type":"user","isMeta":true,"message":{"content":"skill body"}}"#,
            r#"{"type":"user","message":{"content":"/clear"}}"#,
            r#"{"type":"user","message":{"content":[{"type":"text","text":"Fix the login redirect"}]}}"#,
            r#"{"type":"user","message":{"content":"and then the tests"}}"#,
        ];
        std::fs::write(&path, rows.join("\n") + "\n").unwrap();
        assert_eq!(
            first_prompt(&path).as_deref(),
            Some("Fix the login redirect")
        );
    }

    #[test]
    fn one_run_per_session_at_a_time() {
        assert!(claim("u-titles-test"));
        assert!(!claim("u-titles-test"));
        release("u-titles-test");
        assert!(claim("u-titles-test"));
        release("u-titles-test");
    }
}
