//! AI titles for the sessions eigenform names, kept current as the work moves on.
//!
//! eigenform pins every session's messaging name with `--name` (`forest::address`), and
//! Claude Code doesn't generate an `ai-title` for a named session, nor revisit one. So
//! the daemon does both on the session's hooks:
//!
//! - first title: once the session has a name and no title, from the first prompt the
//!   person typed (`UserPromptSubmit`, and `Stop` in case the transcript wasn't there yet)
//! - drift check: every [`RETITLE_EVERY`] prompts, and after a compaction (`SessionStart`
//!   with `source: "compact"`), the model sees the title and the latest prompts and keeps
//!   the title or replaces it
//!
//! The forest shows the result over any `ai-title` (`forest::titles`); a name the user
//! types in the rail still wins over both.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::AppState;

const MODEL: &str = "haiku";
const TIMEOUT: Duration = Duration::from_secs(60);
/// Prompts between drift checks.
pub const RETITLE_EVERY: u32 = 10;
/// How many of the latest prompts a drift check sees.
const RECENT_PROMPTS: usize = 5;
/// How much of each prompt the model sees.
const PROMPT_CHARS: usize = 2000;
/// How far into the transcript to look for the first prompt.
const HEAD_BYTES: u64 = 2 * 1024 * 1024;
/// Claude Code creates the transcript with the first prompt, after `UserPromptSubmit`
/// fires, so the first prompt's hook waits this long for the file.
const TRANSCRIPT_WAIT: Duration = Duration::from_secs(15);

const STYLE: &str = "A title is 3 to 7 words, in sentence case, and says what the \
session is for. Keep product names, repo names and ticket keys as written. No quotes and \
no trailing period.";

const FIRST_SYSTEM: &str = "You title Claude Code sessions for a list the user picks \
sessions from. Given the first message the user sent, give the session a title.";

const DRIFT_SYSTEM: &str = "You keep the titles of Claude Code sessions current in a list \
the user picks sessions from. You get a session's current title and the user's latest \
messages, oldest first. If the title still says what the session is about, answer keep: \
true. If the session has moved on to a different subject, answer keep: false and give a \
new title. Keep the title when the session has only moved to the next step of the same \
work: a title that changes for no reason makes the session hard to find.";

/// Sessions with a title job running now, so overlapping hooks start one.
static RUNNING: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// How the daemon runs the titling model.
#[derive(Clone, Debug)]
pub struct TitleConfig {
    /// The claude binary (`claude`), or a stand-in in tests.
    pub program: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Job {
    /// Title it if it has no title yet.
    First,
    /// Title it if it has none, else check the title still fits.
    Check,
}

/// A hook arrived for a session eigenform runs: title it, or check its title, in the
/// background if this hook calls for it. Returns at once.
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
    let job = match field("hook_event_name").as_deref() {
        Some("UserPromptSubmit") => {
            if eigenform_forest::count_prompt(&state_dir, &uuid) >= RETITLE_EVERY {
                Job::Check
            } else {
                Job::First
            }
        }
        Some("Stop") => Job::First,
        Some("SessionStart") if field("source").as_deref() == Some("compact") => Job::Check,
        _ => return,
    };
    let typed = field("prompt");
    if !claim(&uuid) {
        return;
    }
    let events = Arc::clone(&state.events);
    std::thread::spawn(move || {
        let transcript = PathBuf::from(transcript);
        wait_for(&transcript, TRANSCRIPT_WAIT);
        let outcome = run(&cfg, &state_dir, &uuid, &transcript, job, typed);
        match outcome {
            Ok(Some(title)) => {
                events.record("title-generated", json!({ "uuid": uuid, "title": title }))
            }
            Ok(None) => return release(&uuid),
            Err(reason) => {
                // A failed check waits for the next round, not the next prompt.
                eigenform_forest::reset_prompt_count(&state_dir, &uuid);
                events.record("title-failed", json!({ "uuid": uuid, "reason": reason }))
            }
        };
        release(&uuid);
    });
}

/// Do `job`; the new title if one was stored.
fn run(
    cfg: &TitleConfig,
    state_dir: &Path,
    uuid: &str,
    transcript: &Path,
    job: Job,
    typed: Option<String>,
) -> Result<Option<String>, String> {
    let save = |title: &str| {
        eigenform_forest::save_title(state_dir, uuid, title)
            .map(Some)
            .map_err(|e| e.to_string())
    };
    if eigenform_forest::needs_generated_title(state_dir, uuid, transcript) {
        let Some(prompt) = first_prompt(transcript).or(typed.filter(|p| is_titleable(p))) else {
            return Ok(None);
        };
        return save(&first_title(cfg, &prompt)?);
    }
    if job != Job::Check {
        return Ok(None);
    }
    let rows = eigenform_forest::title_rows(transcript);
    if !rows.named {
        // Claude Code titles a session without a name itself.
        return Ok(None);
    }
    let current = eigenform_forest::generated_title(state_dir, uuid).or(rows.ai_title);
    let recent: Vec<String> = crate::suggest::last_prompts(transcript, RECENT_PROMPTS + 3)
        .into_iter()
        .filter(|p| is_titleable(p))
        .collect();
    let recent = &recent[recent.len().saturating_sub(RECENT_PROMPTS)..];
    let (Some(current), false) = (current, recent.is_empty()) else {
        eigenform_forest::reset_prompt_count(state_dir, uuid);
        return Ok(None);
    };
    match drift(cfg, &current, recent)? {
        Some(title) if title.trim() != current.trim() => save(&title),
        _ => {
            eigenform_forest::reset_prompt_count(state_dir, uuid);
            Ok(None)
        }
    }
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

fn clip(s: &str) -> String {
    s.chars().take(PROMPT_CHARS).collect()
}

fn first_title(cfg: &TitleConfig, prompt: &str) -> Result<String, String> {
    let schema = json!({
        "type": "object",
        "properties": { "title": { "type": "string" } },
        "required": ["title"]
    });
    let system = format!("{FIRST_SYSTEM} {STYLE}");
    let answer = crate::suggest::headless(
        &cfg.program,
        &system,
        Some(MODEL),
        &clip(prompt),
        &schema,
        TIMEOUT,
    )?;
    answer["title"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "the model answered without a title".to_string())
}

/// `Some(title)` when the session moved on, `None` when its title still fits.
fn drift(cfg: &TitleConfig, current: &str, recent: &[String]) -> Result<Option<String>, String> {
    let schema = json!({
        "type": "object",
        "properties": { "keep": { "type": "boolean" }, "title": { "type": "string" } },
        "required": ["keep"]
    });
    let system = format!("{DRIFT_SYSTEM} {STYLE}");
    let mut prompt = format!("Current title: {current}\n\nLatest messages, oldest first:\n");
    for (i, p) in recent.iter().enumerate() {
        prompt.push_str(&format!("{}. {}\n", i + 1, clip(p)));
    }
    let answer = crate::suggest::headless(
        &cfg.program,
        &system,
        Some(MODEL),
        &prompt,
        &schema,
        TIMEOUT,
    )?;
    if answer["keep"].as_bool() != Some(false) {
        return Ok(None);
    }
    answer["title"]
        .as_str()
        .filter(|t| !t.trim().is_empty())
        .map(|t| Some(t.to_string()))
        .ok_or_else(|| "the model said the title is stale but gave no new one".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_typed_prompt_skips_slash_commands_and_injected_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        let rows = [
            r#"{"type":"custom-title","customTitle":"app-454496"}"#,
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
