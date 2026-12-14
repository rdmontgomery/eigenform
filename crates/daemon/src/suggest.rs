//! Tab grouping by a headless Claude: `POST /api/tabs/suggest`.
//!
//! The app sends its open tabs (title, dir, facets, last prompt) and the operator's
//! guidance. The daemon adds each Claude session's last few prompts from its transcript,
//! asks `claude -p` with no tools for groups under a JSON schema, and answers with the
//! groups in terms of the app's tab ids. Every tab comes back in exactly one group,
//! whatever the model said: unknown and repeated handles are dropped, missing tabs go
//! in a final group.
//!
//! The instructions are a skill: `skills/group-tabs.md`, built in, replaced by
//! `~/.eigenform/skills/group-tabs.md` when that exists. Its frontmatter may name a
//! `model`. The run starts in the system temp dir and saves no session, so it never
//! shows up in the forest.

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::AppState;

/// The built-in grouping skill.
pub const BUILTIN_SKILL: &str = include_str!("skills/group-tabs.md");
const TIMEOUT: Duration = Duration::from_secs(180);
const PROMPTS_PER_TAB: usize = 3;
const PROMPT_CHARS: usize = 220;
const GUIDANCE_CHARS: usize = 2000;
const LEFTOVER_GROUP: &str = "Not placed";

/// How the daemon runs the grouper. None in [`crate::Config`] = the route is off.
#[derive(Clone, Debug)]
pub struct SuggestConfig {
    /// The claude binary (`claude`), or a stand-in in tests.
    pub program: String,
    /// The operator's own skill, used instead of the built-in one when it exists.
    pub skill_file: Option<PathBuf>,
    /// Set while a grouping runs: a second press is refused, not queued.
    busy: Arc<AtomicBool>,
}

impl SuggestConfig {
    pub fn new(program: impl Into<String>, skill_file: Option<PathBuf>) -> Self {
        Self {
            program: program.into(),
            skill_file,
            busy: Arc::default(),
        }
    }
}

/// One open tab, as the app describes it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabIn {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub uuid: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub last_prompt: Option<String>,
    #[serde(default)]
    pub facets: Vec<String>,
    #[serde(default)]
    pub kind: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SuggestRequest {
    pub tabs: Vec<TabIn>,
    #[serde(default)]
    pub guidance: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Group {
    pub name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub why: String,
    /// The app's tab ids, top to bottom.
    pub ids: Vec<String>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Suggestion {
    pub groups: Vec<Group>,
    pub note: String,
}

/// The schema `claude -p --json-schema` holds the answer to.
pub fn schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "groups": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string" },
                        "why": { "type": "string" },
                        "tabs": { "type": "array", "items": { "type": "string" } }
                    },
                    "required": ["name", "tabs"]
                }
            },
            "note": { "type": "string" }
        },
        "required": ["groups"]
    })
}

/// The skill text without its frontmatter, and the model the frontmatter names.
pub fn split_skill(text: &str) -> (&str, Option<&str>) {
    let Some(rest) = text.strip_prefix("---\n") else {
        return (text, None);
    };
    let Some(end) = rest.find("\n---\n") else {
        return (text, None);
    };
    let model = rest[..end].lines().find_map(|l| {
        l.strip_prefix("model:")
            .map(str::trim)
            .filter(|m| !m.is_empty())
    });
    (rest[end + 5..].trim_start(), model)
}

/// Shorten `s` to `n` characters on one line.
fn clip(s: &str, n: usize) -> String {
    let flat: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= n {
        flat
    } else {
        format!("{}…", flat.chars().take(n).collect::<String>())
    }
}

fn home_relative(path: &str) -> String {
    match std::env::var("HOME") {
        Ok(home) if !home.is_empty() && path.starts_with(&home) => {
            format!("~{}", &path[home.len()..])
        }
        _ => path.to_string(),
    }
}

/// The handle the model sees for the tab at `i`: short, and nothing it could mistake
/// for another tab's.
fn handle(i: usize) -> String {
    format!("t{}", i + 1)
}

/// The user message: guidance, then one line of JSON per tab.
pub fn build_prompt(tabs: &[TabIn], prompts: &[Vec<String>], guidance: &str) -> String {
    let guidance = clip(guidance, GUIDANCE_CHARS);
    let mut out = String::new();
    out.push_str("Operator's guidance: ");
    out.push_str(if guidance.is_empty() {
        "(none; use your judgment)"
    } else {
        &guidance
    });
    out.push_str("\n\nOpen tabs, in the strip's current order:\n");
    for (i, t) in tabs.iter().enumerate() {
        let mut o = serde_json::Map::new();
        o.insert("h".into(), json!(handle(i)));
        o.insert("title".into(), json!(clip(&t.title, 120)));
        if let Some(cwd) = &t.cwd {
            o.insert("dir".into(), json!(home_relative(cwd)));
        }
        let worked: Vec<&String> = t
            .facets
            .iter()
            .filter(|f| !f.starts_with("ref:"))
            .take(12)
            .collect();
        if !worked.is_empty() {
            o.insert("worked_on".into(), json!(worked));
        }
        if let Some(lp) = &t.last_prompt {
            o.insert("last_prompt".into(), json!(lp));
        }
        if let Some(s) = &t.state {
            o.insert("state".into(), json!(s));
        }
        if let Some(k) = t.kind.as_deref().filter(|k| *k != "claude") {
            o.insert("kind".into(), json!(k));
        }
        if let Some(p) = prompts.get(i).filter(|p| !p.is_empty()) {
            o.insert("recent_prompts".into(), json!(p));
        }
        out.push_str(&Value::Object(o).to_string());
        out.push('\n');
    }
    out
}

/// Map the model's answer back to tab ids: every tab exactly once, in the model's order,
/// with any it left out in a last group.
pub fn resolve(answer: &Value, tabs: &[TabIn]) -> Suggestion {
    let mut placed = vec![false; tabs.len()];
    let mut groups = Vec::new();
    for g in answer["groups"].as_array().into_iter().flatten() {
        let mut ids = Vec::new();
        for h in g["tabs"].as_array().into_iter().flatten() {
            let idx = h
                .as_str()
                .and_then(|h| h.strip_prefix('t'))
                .and_then(|n| n.parse::<usize>().ok())
                .and_then(|n| n.checked_sub(1))
                .filter(|&i| i < tabs.len());
            if let Some(i) = idx {
                if !placed[i] {
                    placed[i] = true;
                    ids.push(tabs[i].id.clone());
                }
            }
        }
        if !ids.is_empty() {
            groups.push(Group {
                name: clip(g["name"].as_str().unwrap_or("Group"), 40),
                why: clip(g["why"].as_str().unwrap_or(""), 160),
                ids,
            });
        }
    }
    let rest: Vec<String> = tabs
        .iter()
        .zip(&placed)
        .filter(|(_, p)| !**p)
        .map(|(t, _)| t.id.clone())
        .collect();
    if !rest.is_empty() {
        groups.push(Group {
            name: LEFTOVER_GROUP.into(),
            why: String::new(),
            ids: rest,
        });
    }
    Suggestion {
        groups,
        note: clip(answer["note"].as_str().unwrap_or(""), 300),
    }
}

/// Is this transcript line a prompt a person typed (not a tool result, a slash-command
/// echo or a system reminder)? Its text if so.
pub(crate) fn typed_prompt(entry: &Value) -> Option<String> {
    if entry["type"] != "user" || entry["isMeta"] == true || entry["isSidechain"] == true {
        return None;
    }
    let content = &entry["message"]["content"];
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => {
            if parts.iter().any(|p| p["type"] == "tool_result") {
                return None;
            }
            parts
                .iter()
                .filter(|p| p["type"] == "text")
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join(" ")
        }
        _ => return None,
    };
    let t = text.trim();
    if t.is_empty() || t.starts_with('<') || t.starts_with("Caveat:") {
        return None;
    }
    Some(clip(t, PROMPT_CHARS))
}

/// The last `n` typed prompts in a transcript, oldest first, from its tail.
pub fn recent_prompts_in(jsonl: &str, n: usize) -> Vec<String> {
    let mut found: Vec<String> = jsonl
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(|e| typed_prompt(&e))
        .take(n)
        .collect();
    found.reverse();
    found
}

fn recent_prompts(path: &Path) -> Vec<String> {
    last_prompts(path, PROMPTS_PER_TAB)
}

/// The last `n` prompts a person typed in a transcript, oldest first, from its tail.
pub(crate) fn last_prompts(path: &Path, n: usize) -> Vec<String> {
    const TAIL: u64 = 256 * 1024;
    let Ok(mut f) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if f.seek(SeekFrom::Start(len.saturating_sub(TAIL))).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    if f.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    recent_prompts_in(&String::from_utf8_lossy(&buf), n)
}

/// Run the grouper. Blocking.
fn run(
    cfg: &SuggestConfig,
    system: &str,
    model: Option<&str>,
    prompt: &str,
) -> Result<Value, String> {
    headless(&cfg.program, system, model, prompt, &schema(), TIMEOUT).map_err(|e| {
        if e.is_empty() {
            "claude answered without groups".into()
        } else {
            e
        }
    })
}

/// `program -p` with no tools, no MCP and no transcript, the prompt on stdin, and its
/// answer held to `schema`: the `structured_output`. Blocking. An empty error means it
/// answered, but not in that shape.
pub(crate) fn headless(
    program: &str,
    system: &str,
    model: Option<&str>,
    prompt: &str,
    schema: &Value,
    timeout: Duration,
) -> Result<Value, String> {
    let mut cmd = Command::new(program);
    cmd.args(["-p", "--output-format", "json", "--tools", ""])
        .args(["--no-session-persistence", "--strict-mcp-config"])
        .args(["--system-prompt", system])
        .args(["--json-schema", &schema.to_string()]);
    if let Some(m) = model {
        cmd.args(["--model", m]);
    }
    let mut child = cmd
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("couldn't start {program}: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(prompt.as_bytes());
    }
    // Drain both pipes on threads so a chatty child can't block on a full pipe.
    let mut out_pipe = child.stdout.take();
    let mut err_pipe = child.stderr.take();
    let out_t = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(p) = out_pipe.as_mut() {
            let _ = p.read_to_string(&mut s);
        }
        s
    });
    let err_t = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(p) = err_pipe.as_mut() {
            let _ = p.read_to_string(&mut s);
        }
        s
    });
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if start.elapsed() > timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("no answer within {}s", timeout.as_secs()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(e.to_string()),
        }
    };
    let stdout = out_t.join().unwrap_or_default();
    let stderr = err_t.join().unwrap_or_default();
    let parsed: Option<Value> = serde_json::from_str(stdout.trim()).ok();
    match parsed {
        Some(v) if v["is_error"] != true && v["structured_output"].is_object() => {
            Ok(v["structured_output"].clone())
        }
        Some(v) => Err(clip(v["result"].as_str().unwrap_or(""), 300)),
        None if !status.success() => Err(clip(
            if stderr.trim().is_empty() {
                &stdout
            } else {
                &stderr
            },
            300,
        )),
        None => Err("claude's answer wasn't JSON".into()),
    }
}

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

/// `POST /api/tabs/suggest` `{tabs, guidance}` → `{groups: [{name, why?, ids}], note}`.
pub(crate) async fn suggest_route(
    State(state): State<AppState>,
    Json(req): Json<SuggestRequest>,
) -> Response {
    let Some(cfg) = state.config.suggest.clone() else {
        return err(
            StatusCode::SERVICE_UNAVAILABLE,
            "tab grouping is off in this daemon",
        );
    };
    if req.tabs.is_empty() {
        return Json(Suggestion {
            groups: vec![],
            note: String::new(),
        })
        .into_response();
    }
    let busy = cfg.busy.clone();
    if busy.swap(true, Ordering::SeqCst) {
        return err(StatusCode::CONFLICT, "a grouping is already running");
    }
    let projects = state.config.projects_dir.clone();
    let res = tokio::task::spawn_blocking(move || {
        let prompts: Vec<Vec<String>> = req
            .tabs
            .iter()
            .map(|t| match (&projects, &t.uuid) {
                (Some(dir), Some(uuid)) => eigenform_forest::resolve_stub(dir, uuid)
                    .map(|s| recent_prompts(&s.path))
                    .unwrap_or_default(),
                _ => Vec::new(),
            })
            .collect();
        let custom = cfg
            .skill_file
            .as_deref()
            .and_then(|p| std::fs::read_to_string(p).ok());
        let skill = custom.as_deref().unwrap_or(BUILTIN_SKILL);
        let (system, model) = split_skill(skill);
        let prompt = build_prompt(&req.tabs, &prompts, &req.guidance);
        run(&cfg, system, model, &prompt).map(|answer| resolve(&answer, &req.tabs))
    })
    .await;
    busy.store(false, Ordering::SeqCst);
    match res {
        Ok(Ok(s)) => Json(s).into_response(),
        Ok(Err(e)) => err(StatusCode::BAD_GATEWAY, e),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(id: &str) -> TabIn {
        TabIn {
            id: id.into(),
            title: format!("title {id}"),
            cwd: Some("/w/app".into()),
            uuid: None,
            state: Some("idle".into()),
            last_prompt: Some("2h ago".into()),
            facets: vec!["repo:me/app".into(), "ref:me/app#3".into()],
            kind: None,
        }
    }

    #[test]
    fn every_tab_lands_once_whatever_the_model_says() {
        let tabs = [tab("a"), tab("b"), tab("c"), tab("d")];
        let answer = json!({
            "groups": [
                { "name": "first", "tabs": ["t3", "t1", "t3", "t9", "x"] },
                { "name": "empty", "tabs": ["t99"] },
                { "name": "second", "why": "because", "tabs": ["t1", "t2"] }
            ],
            "note": "ok"
        });
        let s = resolve(&answer, &tabs);
        assert_eq!(
            s.groups,
            vec![
                Group {
                    name: "first".into(),
                    why: String::new(),
                    ids: vec!["c".into(), "a".into()]
                },
                Group {
                    name: "second".into(),
                    why: "because".into(),
                    ids: vec!["b".into()]
                },
                Group {
                    name: LEFTOVER_GROUP.into(),
                    why: String::new(),
                    ids: vec!["d".into()]
                },
            ]
        );
        assert_eq!(s.note, "ok");
    }

    #[test]
    fn a_missing_answer_still_places_every_tab() {
        let tabs = [tab("a"), tab("b")];
        let s = resolve(&json!({}), &tabs);
        assert_eq!(s.groups.len(), 1);
        assert_eq!(s.groups[0].ids, vec!["a", "b"]);
    }

    #[test]
    fn the_prompt_carries_guidance_handles_and_worked_on_but_not_mentions() {
        let p = build_prompt(
            &[tab("a"), tab("b")],
            &[vec!["fix the login".into()], vec![]],
            "focus on app",
        );
        assert!(p.starts_with("Operator's guidance: focus on app\n"));
        assert!(p.contains(r#""h":"t1""#) && p.contains(r#""h":"t2""#));
        assert!(p.contains(r#""worked_on":["repo:me/app"]"#));
        assert!(!p.contains("ref:"));
        assert!(p.contains(r#""recent_prompts":["fix the login"]"#));
        assert!(
            !p.contains(r#""id":"#),
            "the app's ids never reach the model"
        );
        let none = build_prompt(&[tab("a")], &[], "  ");
        assert!(none.contains("(none; use your judgment)"));
    }

    #[test]
    fn typed_prompts_skip_tool_results_meta_and_command_echoes() {
        let jsonl = [
            r#"{"type":"user","message":{"content":"first thing"}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"x"}]}}"#,
            r#"{"type":"user","isMeta":true,"message":{"content":"reminder"}}"#,
            r#"{"type":"user","message":{"content":"<command-name>/clear</command-name>"}}"#,
            r#"{"type":"user","message":{"content":[{"type":"text","text":"second\nthing"}]}}"#,
            r#"{"type":"user","message":{"content":"third"}}"#,
            r#"{"type":"user","message":{"content":"fourth"}}"#,
        ]
        .join("\n");
        assert_eq!(
            recent_prompts_in(&jsonl, 3),
            vec!["second thing", "third", "fourth"]
        );
    }

    #[test]
    fn skill_frontmatter_names_the_model() {
        let (body, model) = split_skill(BUILTIN_SKILL);
        assert_eq!(model, Some("sonnet"));
        assert!(body.starts_with("You arrange"));
        assert_eq!(split_skill("plain"), ("plain", None));
        assert_eq!(split_skill("---\nx: 1\n---\nbody").1, None);
    }
}
