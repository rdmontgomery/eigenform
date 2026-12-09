//! The outbox gate: what a session says to people waits for the operator.
//!
//! Every claude the daemon spawns gets a `PreToolUse` HTTP hook (`--settings`, beside
//! the turn hooks) that POSTs to `/api/hooks/outbound/<token>`. Three things happen
//! there:
//!
//! - **Submit.** A Bash call of `eigenform outbox submit <dir>` parks a snapshot of
//!   `<dir>`: its `outbox.json` names the exact tool calls the session wants to make,
//!   plus an optional brief for the operator. The hook rewrites the command into a
//!   `printf` of the receipt; run anywhere else, the subcommand fails and says why.
//! - **Gate.** A call that `~/.eigenform/outbound.json` says reaches people (a Slack
//!   send, a GitHub review) is denied, with instructions to submit an outbox, unless
//!   it exactly matches an item of an approved outbox whose files haven't changed
//!   since approval. Each approved item is allowed once.
//! - **Everything else** gets an empty answer: no opinion, Claude Code's own
//!   permission rules apply.
//!
//! The operator decides in the pane beside the session (`/api/outboxes/:id/decision`):
//! approve, send back with a note, or discard. The decision is typed into the
//! session's terminal as its next message, once its current turn has ended, so the
//! session never holds a hook open while the operator is away.
//!
//! This is a gate against a cooperating agent sending before the operator has read
//! it, not a sandbox: a session with a shell can reach a network some other way.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::host::PtyId;
use crate::AppState;

/// The Bash command that submits an outbox. Intercepted by the hook; never executed.
pub const SUBMIT: &str = "eigenform outbox submit";
/// The file in an outbox directory that lists the calls.
pub const OUTBOX_FILE: &str = "outbox.json";
const MAX_FILES: usize = 64;
const MAX_BYTES: usize = 4 * 1024 * 1024;
/// Input keys a session may add to an approved call without changing what it does.
const IGNORABLE_KEYS: [&str; 2] = ["description", "timeout"];
/// Gap between typing a wake message and pressing Enter, so the TUI doesn't take the
/// burst for a paste and the Enter for a newline.
const ENTER_DELAY: Duration = Duration::from_millis(300);

// ---------------------------------------------------------------------------
// Rules: which calls reach people
// ---------------------------------------------------------------------------

/// `~/.eigenform/outbound.json`.
#[derive(Debug, Default, Clone, Deserialize, PartialEq)]
pub struct Rules {
    /// Directory prefixes (`~` expanded) where the gate applies; empty = everywhere.
    #[serde(default)]
    pub scope: Vec<String>,
    #[serde(default)]
    pub gated: Vec<Rule>,
}

/// One kind of call that reaches people.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Rule {
    /// The exact tool name (`Bash`, `mcp__slack__send_message`).
    pub tool: String,
    /// The `tool_input` field the `contains` groups test; `command` for Bash.
    #[serde(default)]
    pub field: Option<String>,
    /// Every group must have at least one of its substrings in the field. Empty = the
    /// tool alone matches.
    #[serde(default)]
    pub contains: Vec<Vec<String>>,
}

impl Rule {
    pub fn matches(&self, tool: &str, input: &Value) -> bool {
        if tool != self.tool {
            return false;
        }
        if self.contains.is_empty() {
            return true;
        }
        let field = self.field.as_deref().unwrap_or("command");
        let Some(text) = input.get(field).and_then(Value::as_str) else {
            return false;
        };
        self.contains
            .iter()
            .all(|group| group.iter().any(|s| text.contains(s.as_str())))
    }
}

impl Rules {
    /// The rules file, or no rules when it is absent or unreadable (the gate is off).
    pub fn load(path: Option<&Path>) -> Result<Rules, String> {
        let Some(path) = path else {
            return Ok(Rules::default());
        };
        match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Rules::default()),
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    }

    pub fn in_scope(&self, cwd: &str) -> bool {
        self.scope.is_empty()
            || self.scope.iter().any(|s| {
                let prefix = crate::paths::expand_tilde(s);
                Path::new(cwd).starts_with(prefix)
            })
    }

    pub fn gates(&self, tool: &str, input: &Value) -> bool {
        self.gated.iter().any(|r| r.matches(tool, input))
    }
}

// ---------------------------------------------------------------------------
// The outbox document and its snapshot
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
struct OutboxDoc {
    title: String,
    #[serde(default)]
    brief: Option<String>,
    items: Vec<ItemDoc>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ItemDoc {
    /// One line for the operator: what this sends, to whom.
    pub label: String,
    pub call: Call,
    /// Files in the outbox directory this call sends (shown verbatim in the pane).
    #[serde(default)]
    pub files: Vec<String>,
}

/// A tool call, as the session will make it.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct Call {
    pub tool: String,
    pub input: Map<String, Value>,
}

impl Call {
    /// Does `tool`/`input` make this call? Every declared key must be equal; an
    /// undeclared key is allowed only when it can't change what the call does.
    pub fn matches(&self, tool: &str, input: &Value) -> bool {
        let Some(actual) = input.as_object() else {
            return false;
        };
        tool == self.tool
            && self.input.iter().all(|(k, v)| actual.get(k) == Some(v))
            && actual
                .keys()
                .all(|k| self.input.contains_key(k) || IGNORABLE_KEYS.contains(&k.as_str()))
    }
}

/// Read every regular file directly in `dir` (not recursive).
pub fn snapshot(dir: &Path) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let entries = std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let mut files = BTreeMap::new();
    let mut total = 0usize;
    for entry in entries.flatten() {
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if files.len() == MAX_FILES {
            return Err(format!("more than {MAX_FILES} files in {}", dir.display()));
        }
        let bytes = std::fs::read(entry.path()).map_err(|e| format!("{name}: {e}"))?;
        total += bytes.len();
        if total > MAX_BYTES {
            return Err(format!(
                "{} holds more than {MAX_BYTES} bytes",
                dir.display()
            ));
        }
        files.insert(name, bytes);
    }
    Ok(files)
}

/// A submitted outbox, validated against its own snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Parsed {
    pub title: String,
    pub brief: Option<String>,
    pub items: Vec<ItemDoc>,
    pub files: BTreeMap<String, Vec<u8>>,
}

pub fn parse(dir: &Path) -> Result<Parsed, String> {
    if !dir.is_absolute() {
        return Err(format!("{} is not an absolute path", dir.display()));
    }
    let files = snapshot(dir)?;
    let raw = files
        .get(OUTBOX_FILE)
        .ok_or_else(|| format!("no {OUTBOX_FILE} in {}", dir.display()))?;
    let doc: OutboxDoc = serde_json::from_slice(raw).map_err(|e| format!("{OUTBOX_FILE}: {e}"))?;
    if doc.title.trim().is_empty() {
        return Err(format!("{OUTBOX_FILE}: title is empty"));
    }
    if doc.items.is_empty() {
        return Err(format!("{OUTBOX_FILE}: no items"));
    }
    if let Some(b) = &doc.brief {
        if !files.contains_key(b) {
            return Err(format!(
                "{OUTBOX_FILE}: brief {b:?} is not a file in the outbox"
            ));
        }
    }
    for (i, item) in doc.items.iter().enumerate() {
        if item.label.trim().is_empty() || item.call.tool.trim().is_empty() {
            return Err(format!(
                "{OUTBOX_FILE}: item {i} needs a label and call.tool"
            ));
        }
        if let Some(f) = item.files.iter().find(|f| !files.contains_key(*f)) {
            return Err(format!(
                "{OUTBOX_FILE}: item {i} names {f:?}, not a file in the outbox"
            ));
        }
    }
    Ok(Parsed {
        title: doc.title,
        brief: doc.brief,
        items: doc.items,
        files,
    })
}

/// The directory a submit command names, resolved against the session's cwd.
pub fn submit_dir(command: &str, cwd: &str) -> Option<PathBuf> {
    let rest = command.trim().strip_prefix(SUBMIT)?;
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let arg = rest.trim().trim_matches(|c| c == '"' || c == '\'');
    let arg = if arg.is_empty() { "." } else { arg };
    let p = crate::paths::expand_tilde(arg);
    Some(if p.is_absolute() {
        p
    } else {
        Path::new(cwd).join(p)
    })
}

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    /// Waiting on the operator.
    Pending,
    /// Approved: its items may be sent, once each.
    Approved,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub token: String,
    pub pty: PtyId,
    pub session_id: Option<String>,
    pub cwd: String,
    pub dir: PathBuf,
    pub parsed: Parsed,
    pub sent: Vec<bool>,
    pub status: Status,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Decision {
    Approve,
    SendBack(String),
    Discard,
}

/// What the gate says about one tool call.
#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    /// No opinion: Claude Code's own rules apply.
    Pass,
    Allow,
    /// Allow with a replaced input (the submit receipt).
    Rewrite(Value),
    Deny(String),
}

#[derive(Default)]
pub struct OutboxGate {
    entries: Mutex<Vec<Entry>>,
    /// Messages waiting for a session's turn to end, by hook token.
    wakes: Mutex<HashMap<String, Vec<String>>>,
    next: std::sync::atomic::AtomicU64,
}

/// Everything an [`OutboxGate`] holds, as one daemon hands it to the next.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Carried {
    pub entries: Vec<Entry>,
    pub wakes: HashMap<String, Vec<String>>,
    pub next: u64,
}

impl OutboxGate {
    /// A copy of the parked outboxes and queued messages, for a hand-off.
    pub fn export(&self) -> Carried {
        Carried {
            entries: self.list(),
            wakes: self
                .wakes
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone(),
            next: self.next.load(std::sync::atomic::Ordering::Relaxed),
        }
    }

    /// Take over what the previous daemon held.
    pub fn import(&self, carried: Carried) {
        *self.entries.lock().unwrap_or_else(PoisonError::into_inner) = carried.entries;
        *self.wakes.lock().unwrap_or_else(PoisonError::into_inner) = carried.wakes;
        self.next
            .fetch_max(carried.next, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn list(&self) -> Vec<Entry> {
        self.entries
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    pub fn get(&self, id: &str) -> Option<Entry> {
        self.list().into_iter().find(|e| e.id == id)
    }

    /// Park a submitted outbox, replacing any earlier one from the same session.
    pub fn submit(
        &self,
        token: &str,
        pty: PtyId,
        session_id: Option<String>,
        cwd: &str,
        dir: PathBuf,
        parsed: Parsed,
    ) -> Entry {
        let n = self.next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let entry = Entry {
            id: format!("ob{n}-{}", chrono::Utc::now().timestamp_millis()),
            token: token.to_string(),
            pty,
            session_id,
            cwd: cwd.to_string(),
            dir,
            sent: vec![false; parsed.items.len()],
            parsed,
            status: Status::Pending,
            created_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        };
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        entries.retain(|e| e.token != token);
        entries.push(entry.clone());
        entry
    }

    /// When the call is an approved, unsent item of this session's outbox: allow it and
    /// count it sent, or refuse it if the files changed since approval. None otherwise.
    /// Consulted before the rules, so an approved outbox finishes even when an item's
    /// call isn't one the rules gate.
    pub fn take_approved(&self, token: &str, tool: &str, input: &Value) -> Option<Verdict> {
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        let pos = entries
            .iter()
            .position(|e| e.token == token && e.status == Status::Approved)?;
        let entry = &mut entries[pos];
        let i = (0..entry.parsed.items.len())
            .find(|&i| !entry.sent[i] && entry.parsed.items[i].call.matches(tool, input))?;
        match snapshot(&entry.dir) {
            Ok(now) if now == entry.parsed.files => {}
            _ => {
                return Some(Verdict::Deny(format!(
                    "The files in {} changed after the human approved them. Submit the \
                     outbox again.",
                    entry.dir.display()
                )))
            }
        }
        entry.sent[i] = true;
        if entry.sent.iter().all(|s| *s) {
            entries.remove(pos);
        }
        Some(Verdict::Allow)
    }

    /// The gate's verdict on a call the rules say reaches people.
    pub fn check_gated(&self, token: &str, tool: &str, input: &Value) -> Verdict {
        if let Some(v) = self.take_approved(token, tool, input) {
            return v;
        }
        let entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(entry) = entries.iter().find(|e| e.token == token) else {
            return Verdict::Deny(needs_outbox());
        };
        if entry.status == Status::Pending {
            return Verdict::Deny(format!(
                "\"{}\" is waiting on the human's decision. End your turn now; their \
                 decision arrives as your next message.",
                entry.parsed.title
            ));
        }
        Verdict::Deny(format!(
            "This call isn't one of the approved, unsent items of \"{}\". Make the \
             approved calls exactly as written in {}, or submit a new outbox for \
             anything else.",
            entry.parsed.title,
            entry.dir.join(OUTBOX_FILE).display()
        ))
    }

    /// Apply the operator's decision. Answers the message to type into the session, or
    /// None when no such outbox is waiting.
    pub fn decide(&self, id: &str, d: &Decision) -> Option<(Entry, String)> {
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        let pos = entries
            .iter()
            .position(|e| e.id == id && e.status == Status::Pending)?;
        let file = entries[pos].dir.join(OUTBOX_FILE);
        let title = entries[pos].parsed.title.clone();
        let message = match d {
            Decision::Approve => {
                entries[pos].status = Status::Approved;
                format!(
                    "[eigenform] Approved: \"{title}\". Make each call listed in {} now, \
                     exactly as written, one per item, then say what was posted.",
                    file.display()
                )
            }
            Decision::SendBack(note) => format!(
                "[eigenform] Sent back: \"{title}\". {} Revise the outbox and submit it again.",
                one_line(note)
            ),
            Decision::Discard => {
                format!("[eigenform] Discarded: \"{title}\". Post none of it, and stop.")
            }
        };
        let entry = if *d == Decision::Approve {
            entries[pos].clone()
        } else {
            entries.remove(pos)
        };
        Some((entry, message))
    }

    /// Queue `message` for the session behind `token`.
    pub fn queue_wake(&self, token: &str, message: String) {
        self.wakes
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(token.to_string())
            .or_default()
            .push(message);
    }

    /// Take the queued messages for `token`.
    pub fn take_wakes(&self, token: &str) -> Vec<String> {
        self.wakes
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(token)
            .unwrap_or_default()
    }

    /// Drop outboxes whose session's pty is gone.
    pub fn prune(&self, alive: impl Fn(PtyId) -> bool) {
        self.entries
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retain(|e| alive(e.pty));
    }
}

fn needs_outbox() -> String {
    format!(
        "This call reaches people, so the human approves it first. Write the exact \
         calls to {OUTBOX_FILE} in a directory of their own, as {{\"title\": …, \
         \"brief\": \"<file in that directory, optional>\", \"items\": [{{\"label\": …, \
         \"call\": {{\"tool\": <tool name>, \"input\": <the exact tool input>}}, \
         \"files\": [<files in the directory this call sends>]}}]}}, then run `{SUBMIT} \
         <directory>` and end your turn. Their decision arrives as your next message."
    )
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `'…'` with embedded quotes escaped, for a `printf` the shell runs.
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

// ---------------------------------------------------------------------------
// The hook
// ---------------------------------------------------------------------------

/// Decide one `PreToolUse` payload from the session behind `token`.
pub fn evaluate(state: &AppState, token: &str, input: &Value) -> Verdict {
    let Some(pty) = state.turns.pty_of(token) else {
        return Verdict::Pass;
    };
    let tool = input["tool_name"].as_str().unwrap_or("");
    let tool_input = &input["tool_input"];
    let cwd = input["cwd"].as_str().unwrap_or("");

    if tool == "Bash" {
        let command = tool_input["command"].as_str().unwrap_or("");
        if submit_dir(command, cwd).is_none() && command.contains(SUBMIT) {
            return Verdict::Deny(format!(
                "Run `{SUBMIT} <absolute directory>` as a command of its own, with nothing \
                 before or after it."
            ));
        }
        if let Some(dir) = submit_dir(command, cwd) {
            return match parse(&dir) {
                Err(e) => Verdict::Deny(format!("The outbox wasn't submitted: {e}")),
                Ok(parsed) => {
                    let entry = state.outbox.submit(
                        token,
                        pty,
                        input["session_id"].as_str().map(str::to_string),
                        cwd,
                        dir,
                        parsed,
                    );
                    state.events.record(
                        "outbox-submitted",
                        json!({ "id": entry.id, "ptyId": pty.to_string(), "items": entry.sent.len() }),
                    );
                    let receipt = format!(
                        "Submitted \"{}\" ({} item(s)) for the human's approval. End your \
                         turn now; their decision arrives as your next message.",
                        entry.parsed.title,
                        entry.sent.len()
                    );
                    let mut replaced = tool_input.as_object().cloned().unwrap_or_default();
                    replaced.insert(
                        "command".into(),
                        Value::String(format!("printf '%s\\n' {}", shell_quote(&receipt))),
                    );
                    Verdict::Rewrite(Value::Object(replaced))
                }
            };
        }
    }

    if let Some(verdict) = state.outbox.take_approved(token, tool, tool_input) {
        state.events.record(
            if verdict == Verdict::Allow {
                "outbound-allowed"
            } else {
                "outbound-held"
            },
            json!({ "ptyId": pty.to_string(), "tool": tool }),
        );
        return verdict;
    }

    let rules = match Rules::load(state.config.outbound_file.as_deref()) {
        Ok(r) => r,
        Err(e) => {
            state
                .events
                .record("outbound-rules-unreadable", json!({ "error": e }));
            return Verdict::Pass;
        }
    };
    if !rules.in_scope(cwd) || !rules.gates(tool, tool_input) {
        return Verdict::Pass;
    }
    let verdict = state.outbox.check_gated(token, tool, tool_input);
    state.events.record(
        if verdict == Verdict::Allow {
            "outbound-allowed"
        } else {
            "outbound-held"
        },
        json!({ "ptyId": pty.to_string(), "tool": tool }),
    );
    verdict
}

/// The hook's response body for a verdict ("" = no opinion).
pub fn response_body(v: &Verdict) -> String {
    let out = match v {
        Verdict::Pass => return String::new(),
        Verdict::Allow => json!({
            "hookEventName": "PreToolUse",
            "permissionDecision": "allow",
            "permissionDecisionReason": "approved by the human in eigenform",
        }),
        Verdict::Rewrite(input) => json!({
            "hookEventName": "PreToolUse",
            "permissionDecision": "allow",
            "permissionDecisionReason": "outbox submitted to eigenform",
            "updatedInput": input,
        }),
        Verdict::Deny(reason) => json!({
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }),
    };
    json!({ "hookSpecificOutput": out }).to_string()
}

/// The `PreToolUse` entry for one spawn's `--settings` (see `turns::settings_arg`).
pub fn hook_settings(port: u16, token: &str) -> Value {
    json!([{
        "matcher": "Bash|mcp__.*",
        "hooks": [{
            "type": "http",
            "url": format!("http://127.0.0.1:{port}/api/hooks/outbound/{token}"),
            "timeout": 10
        }]
    }])
}

/// `POST /api/hooks/outbound/:token` — the `PreToolUse` hook of a spawned claude.
pub(crate) async fn outbound_hook_route(
    AxumPath(token): AxumPath<String>,
    State(state): State<AppState>,
    body: axum::body::Bytes,
) -> Response {
    let verdict = match serde_json::from_slice::<Value>(&body) {
        Ok(input) => evaluate(&state, &token, &input),
        Err(_) => Verdict::Pass,
    };
    (
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        response_body(&verdict),
    )
        .into_response()
}

/// Type `message` into the session's terminal now if its turn is over, else when it
/// ends (`turns::turn_hook_route` calls [`deliver_wakes`] on `Stop`).
fn wake(state: &AppState, entry: &Entry, message: String) {
    state.outbox.queue_wake(&entry.token, message);
    // `turn_open` counts an Esc'd turn as over: an interrupt fires no `Stop` to deliver on.
    if state.turns.turn_open(entry.pty, true) == Some(false) {
        deliver_wakes(state, &entry.token);
    }
}

/// Send the messages queued for `token` to its pty, one per Enter.
pub fn deliver_wakes(state: &AppState, token: &str) {
    let messages = state.outbox.take_wakes(token);
    if messages.is_empty() {
        return;
    }
    let Some(live) = state.turns.pty_of(token).and_then(|p| state.host.get(p)) else {
        return;
    };
    let text = messages.join(" ");
    tokio::spawn(async move {
        let _ = live.write_input(text.as_bytes());
        tokio::time::sleep(ENTER_DELAY).await;
        let _ = live.write_input(b"\r");
    });
}

fn entry_json(e: &Entry, live: bool) -> Value {
    json!({
        "id": e.id,
        "title": e.parsed.title,
        "status": e.status,
        "sessionId": e.session_id,
        "ptyId": e.pty.to_string(),
        "cwd": e.cwd,
        "dir": e.dir.display().to_string(),
        "brief": e.parsed.brief,
        "createdAt": e.created_at,
        "live": live,
        "files": e.parsed.files.keys().collect::<Vec<_>>(),
        "items": e.parsed.items.iter().zip(&e.sent).map(|(i, sent)| json!({
            "label": i.label,
            "tool": i.call.tool,
            "input": i.call.input,
            "files": i.files,
            "sent": sent,
        })).collect::<Vec<_>>(),
    })
}

/// `GET /api/outboxes` — submitted outboxes, oldest first, with their items.
pub(crate) async fn outboxes_route(State(state): State<AppState>) -> Response {
    state.outbox.prune(|p| state.host.get(p).is_some());
    let rows: Vec<Value> = state
        .outbox
        .list()
        .iter()
        .map(|e| entry_json(e, state.host.get(e.pty).is_some()))
        .collect();
    axum::Json(rows).into_response()
}

/// `GET /api/outboxes/:id/file/:name` — a file from the snapshot the operator approves,
/// not from disk. HTML runs scripts under an opaque-origin sandbox; anything else is
/// served as plain text.
pub(crate) async fn outbox_file_route(
    AxumPath((id, name)): AxumPath<(String, String)>,
    State(state): State<AppState>,
) -> Response {
    let Some(bytes) = state
        .outbox
        .get(&id)
        .and_then(|e| e.parsed.files.get(&name).cloned())
    else {
        return (StatusCode::NOT_FOUND, "no such file").into_response();
    };
    let html = name.ends_with(".html") || name.ends_with(".htm");
    let (ctype, csp) = if html {
        (
            "text/html; charset=utf-8",
            "sandbox allow-scripts allow-popups; default-src 'none'; style-src 'unsafe-inline'; \
             script-src 'unsafe-inline'; img-src data:",
        )
    } else {
        ("text/plain; charset=utf-8", "sandbox; default-src 'none'")
    };
    (
        [
            (axum::http::header::CONTENT_TYPE, ctype),
            (axum::http::header::CONTENT_SECURITY_POLICY, csp),
            (axum::http::header::CACHE_CONTROL, "no-store"),
        ],
        bytes,
    )
        .into_response()
}

#[derive(Deserialize)]
pub(crate) struct DecisionBody {
    /// `approve` | `send_back` | `discard`
    decision: String,
    #[serde(default)]
    message: String,
}

/// `POST /api/outboxes/:id/decision` — the operator's decision, from the pane. Local
/// origin and a JSON content type, as for the plan gate.
pub(crate) async fn outbox_decision_route(
    AxumPath(id): AxumPath<String>,
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let json_ct = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.starts_with("application/json"));
    if !crate::pty::origin_is_local(&headers) || !json_ct {
        return (StatusCode::FORBIDDEN, "local JSON requests only").into_response();
    }
    let Ok(b) = serde_json::from_slice::<DecisionBody>(&body) else {
        return (StatusCode::BAD_REQUEST, "bad decision body").into_response();
    };
    let d = match b.decision.as_str() {
        "approve" => Decision::Approve,
        "send_back" if !b.message.trim().is_empty() => Decision::SendBack(b.message),
        "discard" => Decision::Discard,
        _ => return (StatusCode::BAD_REQUEST, "unknown decision").into_response(),
    };
    if let Some(e) = state.outbox.get(&id) {
        if state.host.get(e.pty).is_none() {
            return (StatusCode::GONE, "the session behind this outbox has ended").into_response();
        }
    }
    let Some((entry, message)) = state.outbox.decide(&id, &d) else {
        return (StatusCode::CONFLICT, "outbox no longer pending").into_response();
    };
    state.events.record(
        "outbox-decided",
        json!({
            "id": entry.id,
            "decision": b.decision,
        }),
    );
    wake(&state, &entry, message);
    StatusCode::NO_CONTENT.into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_outbox(dir: &Path, doc: Value) {
        std::fs::write(dir.join(OUTBOX_FILE), doc.to_string()).unwrap();
    }

    fn slack_call(text: &str) -> Value {
        json!({ "tool": "mcp__slack__send_message", "input": { "channel_id": "C1", "message": text } })
    }

    fn sample(dir: &Path) -> Parsed {
        std::fs::write(dir.join("brief.html"), "<h1>why</h1>").unwrap();
        std::fs::write(dir.join("review.json"), r#"{"event":"COMMENT"}"#).unwrap();
        write_outbox(
            dir,
            json!({
                "title": "Review of acme/app#12",
                "brief": "brief.html",
                "items": [
                    { "label": "GitHub review", "files": ["review.json"], "call": { "tool": "Bash",
                      "input": { "command": "gh api repos/acme/app/pulls/12/reviews --input review.json" } } },
                    { "label": "Slack reply", "call": slack_call("posted the review") }
                ]
            }),
        );
        parse(dir).unwrap()
    }

    fn gate_with(dir: &Path) -> (OutboxGate, String) {
        let gate = OutboxGate::default();
        let e = gate.submit(
            "tok",
            7,
            Some("s1".into()),
            "/w",
            dir.to_path_buf(),
            sample(dir),
        );
        (gate, e.id)
    }

    #[test]
    fn rules_match_tool_and_every_substring_group() {
        let rule: Rule = serde_json::from_value(json!({
            "tool": "Bash",
            "contains": [["gh api"], ["/reviews", "/comments"], ["-X POST", "--input", "-f "]]
        }))
        .unwrap();
        let cmd = |c: &str| json!({ "command": c });
        assert!(rule.matches(
            "Bash",
            &cmd("gh api repos/a/b/pulls/1/reviews --input r.json")
        ));
        assert!(!rule.matches("Bash", &cmd("gh api --paginate repos/a/b/pulls/1/comments")));
        assert!(!rule.matches("Bash", &cmd("gh-bot-reply a/b 1 99 body.md")));
        assert!(!rule.matches("Read", &cmd("gh api x/reviews --input r")));
        let any: Rule =
            serde_json::from_value(json!({ "tool": "mcp__slack__send_message" })).unwrap();
        assert!(any.matches("mcp__slack__send_message", &json!({})));
    }

    #[test]
    fn scope_is_a_directory_prefix() {
        let r = Rules {
            scope: vec!["/home/x/reviews".into()],
            gated: vec![],
        };
        assert!(r.in_scope("/home/x/reviews/app-12"));
        assert!(!r.in_scope("/home/x/reviewsish"));
        assert!(Rules::default().in_scope("/anywhere"));
    }

    #[test]
    fn submit_dir_parses_only_the_submit_command() {
        assert_eq!(
            submit_dir("eigenform outbox submit .outbox", "/w"),
            Some(PathBuf::from("/w/.outbox"))
        );
        assert_eq!(
            submit_dir("  eigenform outbox submit '/a b'", "/w"),
            Some(PathBuf::from("/a b"))
        );
        assert_eq!(
            submit_dir("eigenform outbox submit", "/w"),
            Some(PathBuf::from("/w/."))
        );
        assert_eq!(submit_dir("eigenform outbox submitted x", "/w"), None);
        assert_eq!(submit_dir("echo eigenform outbox submit x", "/w"), None);
    }

    #[test]
    fn parse_refuses_what_the_operator_couldnt_read() {
        let dir = tempfile::tempdir().unwrap();
        assert!(parse(Path::new("rel")).unwrap_err().contains("absolute"));
        assert!(parse(dir.path()).unwrap_err().contains("no outbox.json"));
        write_outbox(
            dir.path(),
            json!({ "title": "t", "items": [
            { "label": "x", "files": ["missing.json"], "call": slack_call("hi") } ] }),
        );
        assert!(parse(dir.path()).unwrap_err().contains("missing.json"));
        write_outbox(
            dir.path(),
            json!({ "title": "t", "brief": "nope.html", "items": [
            { "label": "x", "call": slack_call("hi") } ] }),
        );
        assert!(parse(dir.path()).unwrap_err().contains("brief"));
        let p = sample(dir.path());
        assert_eq!(p.items.len(), 2);
        assert!(p.files.contains_key("brief.html"));
    }

    #[test]
    fn calls_match_exactly_apart_from_harmless_keys() {
        let call: Call =
            serde_json::from_value(json!({ "tool": "Bash", "input": { "command": "gh x" } }))
                .unwrap();
        assert!(call.matches("Bash", &json!({ "command": "gh x", "description": "post" })));
        assert!(!call.matches("Bash", &json!({ "command": "gh x " })));
        assert!(!call.matches(
            "Bash",
            &json!({ "command": "gh x", "run_in_background": true })
        ));
        let slack: Call = serde_json::from_value(slack_call("hi")).unwrap();
        assert!(!slack.matches(
            "mcp__slack__send_message",
            &json!({ "channel_id": "C1", "message": "hi", "thread_ts": "1.2" })
        ));
    }

    #[test]
    fn pending_denies_then_approval_allows_each_item_once() {
        let dir = tempfile::tempdir().unwrap();
        let (gate, id) = gate_with(dir.path());
        let slack = json!({ "channel_id": "C1", "message": "posted the review" });
        let tool = "mcp__slack__send_message";
        assert!(
            matches!(gate.check_gated("tok", tool, &slack), Verdict::Deny(m) if m.contains("waiting"))
        );
        assert!(
            matches!(gate.check_gated("other", tool, &slack), Verdict::Deny(m) if m.contains("eigenform outbox submit"))
        );

        let (_, msg) = gate.decide(&id, &Decision::Approve).unwrap();
        assert!(msg.starts_with("[eigenform] Approved"));
        assert!(
            gate.decide(&id, &Decision::Approve).is_none(),
            "decided once"
        );

        let edited = json!({ "channel_id": "C1", "message": "something else" });
        assert!(matches!(
            gate.check_gated("tok", tool, &edited),
            Verdict::Deny(_)
        ));
        assert_eq!(gate.check_gated("tok", tool, &slack), Verdict::Allow);
        assert!(
            matches!(gate.check_gated("tok", tool, &slack), Verdict::Deny(_)),
            "once only"
        );

        let gh = json!({ "command": "gh api repos/acme/app/pulls/12/reviews --input review.json" });
        assert_eq!(gate.check_gated("tok", "Bash", &gh), Verdict::Allow);
        assert!(
            gate.list().is_empty(),
            "all items sent → the outbox is done"
        );
    }

    #[test]
    fn take_approved_ignores_pending_and_unknown_calls() {
        let dir = tempfile::tempdir().unwrap();
        let (gate, id) = gate_with(dir.path());
        let gh = json!({ "command": "gh api repos/acme/app/pulls/12/reviews --input review.json" });
        assert_eq!(gate.take_approved("tok", "Bash", &gh), None, "pending");
        gate.decide(&id, &Decision::Approve).unwrap();
        assert_eq!(
            gate.take_approved("tok", "Bash", &json!({ "command": "ls" })),
            None
        );
        assert_eq!(gate.take_approved("tok", "Bash", &gh), Some(Verdict::Allow));
        assert_eq!(gate.take_approved("tok", "Bash", &gh), None, "already sent");
    }

    #[test]
    fn a_file_changed_after_approval_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (gate, id) = gate_with(dir.path());
        gate.decide(&id, &Decision::Approve).unwrap();
        std::fs::write(dir.path().join("review.json"), r#"{"event":"APPROVE"}"#).unwrap();
        let gh = json!({ "command": "gh api repos/acme/app/pulls/12/reviews --input review.json" });
        assert!(
            matches!(gate.check_gated("tok", "Bash", &gh), Verdict::Deny(m) if m.contains("changed"))
        );
    }

    #[test]
    fn send_back_and_discard_close_the_outbox() {
        let dir = tempfile::tempdir().unwrap();
        let (gate, id) = gate_with(dir.path());
        let (_, msg) = gate
            .decide(&id, &Decision::SendBack("drop the\nsecond point".into()))
            .unwrap();
        assert!(msg.contains("drop the second point"));
        assert!(gate.list().is_empty());
        let (gate, id) = gate_with(dir.path());
        assert!(gate
            .decide(&id, &Decision::Discard)
            .unwrap()
            .1
            .contains("Post none"));
        assert!(gate.list().is_empty());
    }

    #[test]
    fn resubmitting_replaces_the_sessions_outbox() {
        let dir = tempfile::tempdir().unwrap();
        let (gate, first) = gate_with(dir.path());
        let second = gate
            .submit(
                "tok",
                7,
                None,
                "/w",
                dir.path().to_path_buf(),
                sample(dir.path()),
            )
            .id;
        let ids: Vec<String> = gate.list().into_iter().map(|e| e.id).collect();
        assert_eq!(ids, vec![second]);
        assert!(gate.decide(&first, &Decision::Approve).is_none());
    }

    #[test]
    fn wakes_queue_per_token() {
        let gate = OutboxGate::default();
        gate.queue_wake("a", "one".into());
        gate.queue_wake("a", "two".into());
        assert_eq!(gate.take_wakes("a"), vec!["one", "two"]);
        assert!(gate.take_wakes("a").is_empty());
    }

    #[test]
    fn response_bodies_follow_the_pretooluse_shape() {
        assert_eq!(response_body(&Verdict::Pass), "");
        let v: Value = serde_json::from_str(&response_body(&Verdict::Deny("no".into()))).unwrap();
        assert_eq!(v["hookSpecificOutput"]["hookEventName"], "PreToolUse");
        assert_eq!(v["hookSpecificOutput"]["permissionDecision"], "deny");
        let r: Value = serde_json::from_str(&response_body(&Verdict::Rewrite(
            json!({ "command": "printf x" }),
        )))
        .unwrap();
        assert_eq!(
            r["hookSpecificOutput"]["updatedInput"]["command"],
            "printf x"
        );
    }

    #[test]
    fn shell_quote_survives_quotes() {
        assert_eq!(shell_quote("it's"), r"'it'\''s'");
    }
}
