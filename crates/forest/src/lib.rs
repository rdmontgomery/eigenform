//! eigenform-forest: discover and resolve Claude Code sessions across projects.
//!
//! v0.1 kills path-pasting: resolve a session by uuid (or unique prefix) machine-wide,
//! and list recent sessions per project. See
//! `docs/plans/2026-06-03-forest-crate-design.md`.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use chrono::{DateTime, Utc};
use thiserror::Error;

pub mod address;
pub mod digest;
pub mod titles;
pub use address::{launch_name, peer_address, pinned_name};
pub use digest::{cached_digest, session_digest, Digest, Facets, PeerMessage};
pub use titles::{generated_title, needs_generated_title, save_title};

/// First tail window read; doubles on escalation up to the whole file.
const TAIL_WINDOW: u64 = 64 * 1024;
/// How far back a live session's tail read widens to find the person's last prompt,
/// which a long run of tool output can push past [`TAIL_WINDOW`].
const PROMPT_WINDOW: u64 = 8 * 1024 * 1024;
/// Max chars kept from a last-prompt fallback title.
const TITLE_SNIPPET: usize = 60;

/// A session enriched with its recency and title (requires a tail read).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionRef {
    pub uuid: String,
    pub path: PathBuf,
    pub cwd: PathBuf,
    /// Last conversational timestamp, else the file's mtime.
    pub recency: DateTime<Utc>,
    /// Last `ai-title`, else a snippet of the last `last-prompt`.
    pub title: Option<String>,
    /// Whether `title` is Claude Code's `ai-title` rather than a prompt snippet.
    pub ai_titled: bool,
    /// The name it was given with `--name` or `/rename`, if the tail still records it:
    /// what peers message it by once it runs again.
    pub name: Option<String>,
}

/// A cheaply-enumerated session: filename uuid, path, and owning project cwd. No file
/// contents are read to build a stub.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionStub {
    pub uuid: String,
    pub path: PathBuf,
    pub cwd: PathBuf,
}

#[derive(Debug, Error)]
pub enum Error {
    #[error("io error reading {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Error)]
pub enum ResolveError {
    #[error("no session matches `{0}`")]
    NotFound(String),
    #[error("ambiguous: {} sessions match", .0.len())]
    Ambiguous(Vec<SessionStub>),
    #[error(transparent)]
    Enumerate(#[from] Error),
}

/// Enumerate every session under `projects_dir/<project>/<uuid>.jsonl`, attaching each
/// project's recovered cwd. Reads no session contents.
pub fn enumerate_session_stubs(projects_dir: &Path) -> Result<Vec<SessionStub>> {
    let cwd_by_dir: HashMap<String, PathBuf> = eigenform_projects::enumerate_projects(projects_dir)
        .map(|projects| projects.into_iter().map(|p| (p.dir_name, p.cwd)).collect())
        .unwrap_or_default();

    let entries = fs::read_dir(projects_dir).map_err(|e| Error::Io {
        path: projects_dir.to_path_buf(),
        source: e,
    })?;

    let mut out = Vec::new();
    for project in entries.flatten() {
        let pdir = project.path();
        if !pdir.is_dir() {
            continue;
        }
        let dir_name = match pdir.file_name().and_then(|n| n.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        let cwd = cwd_by_dir
            .get(&dir_name)
            .cloned()
            .unwrap_or_else(|| decode_dir_name(&dir_name));

        let files = fs::read_dir(&pdir).map_err(|e| Error::Io {
            path: pdir.clone(),
            source: e,
        })?;
        for f in files.flatten() {
            let path = f.path();
            if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                continue;
            }
            if let Some(uuid) = path.file_stem().and_then(|s| s.to_str()) {
                out.push(SessionStub {
                    uuid: uuid.to_string(),
                    path: path.clone(),
                    cwd: cwd.clone(),
                });
            }
        }
    }
    Ok(out)
}

/// A discovered async subagent transcript, spawned from a parent session via the Agent
/// tool. `agent_type`/`description` come from the sibling `.meta.json` when present and
/// parseable — their absence degrades gracefully rather than hiding the transcript.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubagentStub {
    pub agent_id: String,
    pub path: PathBuf,
    pub agent_type: Option<String>,
    pub description: Option<String>,
}

/// Enumerate the subagent transcripts a session spawned, from
/// `<session_path stem>/subagents/agent-<id>.jsonl` (+ sibling `.meta.json`). Reads no
/// jsonl contents. Returns empty if the subagents dir doesn't exist.
pub fn enumerate_subagents(session_path: &Path) -> Vec<SubagentStub> {
    let Some(stem) = session_path.file_stem().and_then(|s| s.to_str()) else {
        return Vec::new();
    };
    let subagents_dir = session_path.with_file_name(stem).join("subagents");
    let Ok(entries) = fs::read_dir(&subagents_dir) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
            continue;
        }
        let Some(file_stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(agent_id) = file_stem.strip_prefix("agent-") else {
            continue;
        };

        let meta_path = subagents_dir.join(format!("agent-{agent_id}.meta.json"));
        let meta: Option<serde_json::Value> = fs::read_to_string(&meta_path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok());

        out.push(SubagentStub {
            agent_id: agent_id.to_string(),
            path,
            agent_type: meta
                .as_ref()
                .and_then(|m| m.get("agentType"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            description: meta
                .as_ref()
                .and_then(|m| m.get("description"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
        });
    }
    out
}

/// Resolve a session `query` (full uuid or unique prefix) to its path, machine-wide.
pub fn resolve(projects_dir: &Path, query: &str) -> std::result::Result<PathBuf, ResolveError> {
    Ok(resolve_stub(projects_dir, query)?.path)
}

/// Like [`resolve`], but returns the full [`SessionStub`] (uuid, path, and cwd).
pub fn resolve_stub(
    projects_dir: &Path,
    query: &str,
) -> std::result::Result<SessionStub, ResolveError> {
    let stubs = enumerate_session_stubs(projects_dir)?;

    if let Some(exact) = stubs.iter().find(|s| s.uuid == query) {
        return Ok(exact.clone());
    }
    let matches: Vec<SessionStub> = stubs
        .into_iter()
        .filter(|s| s.uuid.starts_with(query))
        .collect();
    match matches.len() {
        0 => Err(ResolveError::NotFound(query.to_string())),
        1 => Ok(matches.into_iter().next().unwrap()),
        _ => Err(ResolveError::Ambiguous(matches)),
    }
}

/// Which sessions `list` considers.
#[derive(Debug, Clone)]
pub enum Scope {
    /// Only sessions belonging to the project at this cwd.
    Project(PathBuf),
    /// Every session on the machine.
    AllProjects,
}

/// List sessions, scoped and windowed, sorted recent-first.
pub fn list(
    projects_dir: &Path,
    scope: Scope,
    since: Option<chrono::Duration>,
    now: DateTime<Utc>,
) -> Result<Vec<SessionRef>> {
    let stubs = enumerate_session_stubs(projects_dir)?;
    let cutoff = since.map(|d| now - d);

    let mut refs: Vec<SessionRef> = stubs
        .iter()
        .filter(|s| match &scope {
            Scope::AllProjects => true,
            Scope::Project(cwd) => &s.cwd == cwd,
        })
        .map(session_ref)
        .filter(|r| cutoff.is_none_or(|c| r.recency >= c))
        .collect();

    // Recent-first; the CLI/render emits newest-at-bottom by reversing.
    refs.sort_by_key(|b| std::cmp::Reverse(b.recency));
    Ok(refs)
}

/// Enrich a stub by tail-peeking its file for recency and title.
pub fn session_ref(stub: &SessionStub) -> SessionRef {
    let tail = peek_tail(&stub.path);
    let recency = tail
        .last_timestamp
        .as_deref()
        .and_then(parse_ts)
        .unwrap_or_else(|| mtime_of(&stub.path));
    SessionRef {
        uuid: stub.uuid.clone(),
        path: stub.path.clone(),
        cwd: stub.cwd.clone(),
        recency,
        title: tail.title,
        ai_titled: tail.ai_titled,
        name: tail.custom_title,
    }
}

/// A session's process state, corroborated from disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionState {
    /// Live process, a turn in flight (last prompt not yet closed).
    Working,
    /// Live process, last turn complete — awaiting your input.
    Ready,
    /// No live process; history.
    Recent,
}

impl SessionState {
    pub fn as_str(self) -> &'static str {
        match self {
            SessionState::Working => "working",
            SessionState::Ready => "ready",
            SessionState::Recent => "recent",
        }
    }
    fn rank(self) -> u8 {
        match self {
            SessionState::Ready => 0,
            SessionState::Working => 1,
            SessionState::Recent => 2,
        }
    }
}

/// A Forest row: a session enriched with liveness, process state, and activity spark.
#[derive(Debug, Clone)]
pub struct LiveSession {
    pub uuid: String,
    pub title: Option<String>,
    pub cwd: PathBuf,
    pub recency: DateTime<Utc>,
    pub live: bool,
    pub state: SessionState,
    /// Per-turn output-token counts (the activity sparkline). Empty until metrics exist.
    pub spark: Vec<u32>,
    /// Launched non-interactively (`claude -p`, an Agent SDK host) — see [`is_headless`].
    pub headless: bool,
    /// The live process's pid, from its session claim. None for dead sessions.
    pub pid: Option<u32>,
    /// The name other sessions message this one by (`app-6267`): a live session's
    /// claim, else the name it was pinned to, which a resume from eigenform keeps.
    pub peer: Option<String>,
    /// When the prompt cache was last touched, for live sessions only — see [`CacheMark`].
    pub cache: Option<CacheMark>,
    /// When a person last sent this session a prompt, for live sessions only. None when
    /// none was found within [`PROMPT_WINDOW`] of the end.
    pub last_prompt: Option<DateTime<Utc>>,
    /// Repos, PRs, issues and branches the session worked on or mentioned.
    pub facets: Facets,
    /// Messages other sessions sent this one (see [`PeerMessage`]).
    pub peers: Vec<PeerMessage>,
}

/// The session's prompt-cache clock. The last real assistant row is the last API
/// response, so `at` is when the cache was last read or written (within the length of
/// that response's generation); `ttl_secs` is the TTL Claude Code wrote at, from the
/// latest `usage.cache_creation` split (3600 for `ephemeral_1h`, 300 for `ephemeral_5m`),
/// None when no row in the tail window created cache.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CacheMark {
    pub at: DateTime<Utc>,
    pub ttl_secs: Option<u32>,
}

/// Is a process alive? `/proc/<pid>` on Linux; `kill(pid, 0)` elsewhere on Unix, where
/// EPERM still means the process exists (it belongs to another user).
#[cfg(target_os = "linux")]
pub fn is_pid_alive(pid: u32) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

#[cfg(all(unix, not(target_os = "linux")))]
pub fn is_pid_alive(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    if pid <= 0 {
        return false;
    }
    // SAFETY: signal 0 performs only the existence and permission checks.
    if unsafe { libc::kill(pid, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(not(unix))]
pub fn is_pid_alive(_pid: u32) -> bool {
    false
}

/// A process's start time in the form Claude Code records as `procStart` in its session
/// claim. None when the process is gone or the platform isn't supported.
///
/// Linux: clock ticks since boot, `/proc/<pid>/stat` field 22.
#[cfg(target_os = "linux")]
pub fn proc_start_of(pid: u32) -> Option<String> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // `comm` (field 2) is parenthesised and may contain spaces; fields resume after the
    // last ')' at field 3, so starttime (22) is the 20th token of the remainder.
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(19).map(str::to_string)
}

/// macOS: `ps -o lstart` in UTC (`Wed Nov 11 16:24:43 2026`), read from the kernel's
/// process info instead of spawning `ps`.
#[cfg(target_os = "macos")]
pub fn proc_start_of(pid: u32) -> Option<String> {
    let pid = libc::c_int::try_from(pid).ok()?;
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: `info` is a properly sized, writable proc_bsdinfo for PROC_PIDTBSDINFO.
    let n = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            size,
        )
    };
    if n != size {
        return None;
    }
    let secs = i64::try_from(info.pbi_start_tvsec).ok()?;
    let start = DateTime::<Utc>::from_timestamp(secs, 0)?;
    Some(start.format("%a %b %e %H:%M:%S %Y").to_string())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn proc_start_of(_pid: u32) -> Option<String> {
    None
}

/// `ps` pads a one-digit day with a second space; compare start times word by word.
fn same_start(a: &str, b: &str) -> bool {
    a.split_whitespace().eq(b.split_whitespace())
}

/// Is this entrypoint a non-interactive launch? `claude -p` writes `sdk-cli`; the Agent
/// SDKs write `sdk-ts` / `sdk-py`. The interactive TUI writes `cli`.
pub fn is_headless(entrypoint: &str) -> bool {
    entrypoint.starts_with("sdk-")
}

/// How much to trust a `sessions/<pid>.json` claim that a session is running.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaimHealth {
    /// The pid is alive and (where recorded) its start time matches the claim.
    Alive,
    /// No such process — Claude exited without cleaning up its claim.
    Dead,
    /// The pid is alive but belongs to a different, later process (pid reuse): the claim
    /// is a ghost that a bare pid check would wrongly report as live.
    Reused,
}

impl ClaimHealth {
    pub fn as_str(self) -> &'static str {
        match self {
            ClaimHealth::Alive => "alive",
            ClaimHealth::Dead => "dead",
            ClaimHealth::Reused => "reused",
        }
    }
}

/// One `~/.claude/sessions/<pid>.json`: Claude Code's own claim that a session is running.
#[derive(Debug, Clone)]
pub struct Claim {
    pub pid: u32,
    pub session_id: String,
    pub cwd: Option<PathBuf>,
    /// Epoch milliseconds.
    pub started_at: Option<i64>,
    pub kind: Option<String>,
    pub entrypoint: Option<String>,
    /// Claude's own busy/idle status, when it records one.
    pub status: Option<String>,
    pub name: Option<String>,
    pub path: PathBuf,
    pub health: ClaimHealth,
}

/// Read every session claim, judging each against the real process table.
pub fn read_claims(sessions_dir: &Path) -> Vec<Claim> {
    read_claims_with(sessions_dir, is_pid_alive, proc_start_of)
}

/// [`read_claims`] with injected liveness + start-time probes (for deterministic tests).
/// A claim without a recorded `procStart`, or whose process start can't be read, is
/// judged on the pid alone.
pub fn read_claims_with(
    sessions_dir: &Path,
    alive: impl Fn(u32) -> bool,
    start_of: impl Fn(u32) -> Option<String>,
) -> Vec<Claim> {
    let Ok(entries) = fs::read_dir(sessions_dir) else {
        return Vec::new();
    };
    let str_of =
        |v: &serde_json::Value, k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_string);
    let mut out = Vec::new();
    for e in entries.flatten() {
        let p = e.path();
        if p.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        let Some(pid) = v.get("pid").and_then(|x| x.as_u64()).map(|x| x as u32) else {
            continue;
        };
        let Some(session_id) = str_of(&v, "sessionId") else {
            continue;
        };
        let health = if !alive(pid) {
            ClaimHealth::Dead
        } else {
            match (str_of(&v, "procStart"), start_of(pid)) {
                (Some(claimed), Some(actual)) if !same_start(&claimed, &actual) => {
                    ClaimHealth::Reused
                }
                _ => ClaimHealth::Alive,
            }
        };
        out.push(Claim {
            pid,
            session_id,
            cwd: str_of(&v, "cwd").map(PathBuf::from),
            started_at: v.get("startedAt").and_then(|x| x.as_i64()),
            kind: str_of(&v, "kind"),
            entrypoint: str_of(&v, "entrypoint"),
            status: str_of(&v, "status"),
            name: str_of(&v, "name"),
            path: p,
            health,
        });
    }
    out.sort_by_key(|c| std::cmp::Reverse(c.started_at.unwrap_or(0)));
    out
}

/// The `entrypoint` a session transcript was written under (`cli`, `sdk-cli`, …), from
/// the first rows that carry one. Reads only the head of the file, and only when the file
/// changed since the last read, so the forest's 3s tick doesn't re-read heads.
pub fn session_entrypoint(path: &Path) -> Option<String> {
    static MEMO: StampMemo<PathBuf, Option<String>> = StampMemo::new();
    MEMO.get(path.to_path_buf(), path, || read_entrypoint(path))
}

fn read_entrypoint(path: &Path) -> Option<String> {
    let mut buf = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(TAIL_WINDOW)
        .read_to_end(&mut buf)
        .ok()?;
    String::from_utf8_lossy(&buf).lines().find_map(|line| {
        let v = serde_json::from_str::<serde_json::Value>(line).ok()?;
        v.get("entrypoint")
            .and_then(|x| x.as_str())
            .map(str::to_string)
    })
}

/// Whether a session's last turn has closed (ready) vs is in flight (working), from a
/// cheap tail-peek. Used to badge live sessions.
pub fn session_complete(path: &Path) -> bool {
    peek_tail(path).complete
}

/// The activity sparkline: `output_tokens` summed per completed turn (assistant messages
/// accumulate; a `turn_duration` system row closes a turn and pushes its total). Requires
/// a full read — use [`cached_spark`] for the persisted, parse-on-change form.
pub fn session_spark(jsonl_path: &Path) -> Vec<u32> {
    session_digest(jsonl_path).spark
}

/// A per-process memo of what a file's content determines, keyed by path and checked
/// against its (mtime, len): an unchanged transcript costs one `stat`, not a read and a
/// parse. The forest rescans thousands of transcripts every few seconds, nearly all idle.
type Stamped<K, T> = HashMap<K, ((i64, u64), T)>;

pub(crate) struct StampMemo<K, T>(OnceLock<Mutex<Stamped<K, T>>>);

impl<K: std::hash::Hash + Eq, T: Clone> StampMemo<K, T> {
    pub(crate) const fn new() -> Self {
        StampMemo(OnceLock::new())
    }

    /// `compute()`, or its remembered answer while `source` is unchanged. The stamp is
    /// taken first, so a write during `compute` leaves a stale stamp that misses next time.
    pub(crate) fn get(&self, key: K, source: &Path, compute: impl FnOnce() -> T) -> T {
        let Some(stamp) = mtime_millis(source) else {
            return compute();
        };
        let map = self.0.get_or_init(Default::default);
        if let Some((s, v)) = map.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
            if *s == stamp {
                return v.clone();
            }
        }
        let v = compute();
        map.lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, (stamp, v.clone()));
        v
    }
}

fn mtime_millis(path: &Path) -> Option<(i64, u64)> {
    let m = fs::metadata(path).ok()?;
    let millis = m
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some((millis, m.len()))
}

/// [`session_spark`] from the persisted session digest (see [`cached_digest`]): a static
/// transcript is parsed once, a growing one only past what was already read.
pub fn cached_spark(state_dir: &Path, session_id: &str, jsonl_path: &Path) -> Vec<u32> {
    cached_digest(state_dir, session_id, jsonl_path).spark
}

/// The live Forest: corroborate `~/.claude/sessions/<pid>.json` (process liveness) with
/// the project JSONLs (state, title, recency). The source of truth is the filesystem —
/// reconstructed on demand — so it survives a daemon that wasn't running when sessions
/// started, and a dead pid's stale session file is simply ignored (the pid check is the GC).
pub fn live_forest(
    projects_dir: &Path,
    sessions_dir: &Path,
    state_dir: &Path,
    now: DateTime<Utc>,
) -> Vec<LiveSession> {
    live_forest_with(projects_dir, sessions_dir, state_dir, now, is_pid_alive)
}

/// [`live_forest`] with an injected liveness predicate (for deterministic tests).
pub fn live_forest_with(
    projects_dir: &Path,
    sessions_dir: &Path,
    state_dir: &Path,
    now: DateTime<Utc>,
    alive: impl Fn(u32) -> bool,
) -> Vec<LiveSession> {
    // sessionId → its live claim. A dead pid's stale claim is simply ignored (the pid
    // check is the GC), and so is a reused pid's ghost claim (the procStart check).
    let mut live: HashMap<String, Claim> = HashMap::new();
    for c in read_claims_with(sessions_dir, alive, proc_start_of) {
        if c.health == ClaimHealth::Alive {
            live.insert(c.session_id.clone(), c);
        }
    }

    let recents = list(projects_dir, Scope::AllProjects, None, now).unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<LiveSession> = Vec::new();
    for r in &recents {
        seen.insert(r.uuid.clone());
        let claim = live.get(&r.uuid);
        let is_live = claim.is_some();
        // One tail read serves both the turn state and the cache clock; dead sessions
        // need neither.
        let tail = is_live.then(|| peek_tail_with(&r.path, true));
        let state = match &tail {
            Some(t) if t.complete => SessionState::Ready,
            Some(_) => SessionState::Working,
            None => SessionState::Recent,
        };
        let digest = cached_digest(state_dir, &r.uuid, &r.path);
        // A session eigenform named gets no `ai-title` from Claude Code; the daemon
        // writes one in its place (`titles`).
        let title = if r.ai_titled {
            r.title.clone()
        } else {
            generated_title(state_dir, &r.uuid).or_else(|| r.title.clone())
        };
        out.push(LiveSession {
            uuid: r.uuid.clone(),
            title,
            cwd: r.cwd.clone(),
            recency: r.recency,
            live: is_live,
            state,
            spark: digest.spark,
            headless: claim_headless(claim)
                || session_entrypoint(&r.path).is_some_and(|e| is_headless(&e)),
            pid: claim.map(|c| c.pid),
            peer: claim
                .and_then(|c| c.name.clone())
                .or_else(|| r.name.clone()),
            cache: tail.as_ref().and_then(Tail::cache_mark),
            last_prompt: tail
                .as_ref()
                .and_then(|t| t.last_prompt.as_deref())
                .and_then(parse_ts),
            facets: digest.facets,
            peers: digest.peers,
        });
    }
    // Live sessions whose JSONL hasn't landed yet (brand-new): show them anyway.
    for (sid, c) in &live {
        if seen.contains(sid) {
            continue;
        }
        out.push(LiveSession {
            uuid: sid.clone(),
            title: None,
            cwd: c.cwd.clone().unwrap_or_default(),
            recency: now,
            live: true,
            state: SessionState::Working,
            spark: Vec::new(),
            headless: claim_headless(Some(c)),
            pid: Some(c.pid),
            peer: c.name.clone(),
            cache: None,
            last_prompt: None,
            facets: Facets::default(),
            peers: Vec::new(),
        });
    }

    out.sort_by(|a, b| {
        a.state
            .rank()
            .cmp(&b.state.rank())
            .then(b.recency.cmp(&a.recency))
    });
    out
}

fn claim_headless(c: Option<&Claim>) -> bool {
    c.and_then(|c| c.entrypoint.as_deref())
        .is_some_and(is_headless)
}

#[derive(Clone)]
struct Tail {
    last_timestamp: Option<String>,
    title: Option<String>,
    /// Last `custom-title`: the name set with `--name` or `/rename`.
    custom_title: Option<String>,
    /// `title` came from an `ai-title` row.
    ai_titled: bool,
    /// Did the last turn close? Ready iff the last `turn_duration` row follows the last
    /// `user` row (a turn completed after the latest prompt). A trailing user prompt with
    /// no close means a turn is in flight (working). No user row in the window → assume
    /// idle/ready. Trailing bridge/title/mode metadata rows are ignored.
    complete: bool,
    /// Timestamp of the last real (non-synthetic) assistant row.
    last_assistant: Option<String>,
    /// Cache TTL of the latest assistant row that created cache.
    cache_ttl: Option<u32>,
    /// Timestamp of the last prompt a person sent — see [`is_person_prompt`].
    last_prompt: Option<String>,
}

impl Tail {
    fn empty() -> Tail {
        Tail {
            last_timestamp: None,
            title: None,
            custom_title: None,
            ai_titled: false,
            complete: true,
            last_assistant: None,
            cache_ttl: None,
            last_prompt: None,
        }
    }

    fn cache_mark(&self) -> Option<CacheMark> {
        let at = self.last_assistant.as_deref().and_then(parse_ts)?;
        Some(CacheMark {
            at,
            ttl_secs: self.cache_ttl,
        })
    }
}

/// Read the tail of a session file (byte-stream, escalating) for the last timestamped
/// row and a title. Returns empties if the file is unreadable.
fn peek_tail(path: &Path) -> Tail {
    peek_tail_with(path, false)
}

/// [`peek_tail`], widening up to [`PROMPT_WINDOW`] when `want_prompt` and the window
/// holds no prompt from a person.
fn peek_tail_with(path: &Path, want_prompt: bool) -> Tail {
    static MEMO: StampMemo<(PathBuf, bool), Tail> = StampMemo::new();
    MEMO.get((path.to_path_buf(), want_prompt), path, || {
        read_tail(path, want_prompt)
    })
}

fn read_tail(path: &Path, want_prompt: bool) -> Tail {
    let Ok(mut file) = fs::File::open(path) else {
        return Tail::empty();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);

    let mut window = TAIL_WINDOW;
    loop {
        let start = len.saturating_sub(window);
        let mut buf = Vec::new();
        if file.seek(SeekFrom::Start(start)).is_err() || file.read_to_end(&mut buf).is_err() {
            return Tail::empty();
        }
        let text = String::from_utf8_lossy(&buf);
        let mut lines: Vec<&str> = text.split('\n').filter(|l| !l.is_empty()).collect();
        // If we didn't start at the file head, the first line is likely a partial row.
        if start > 0 && !lines.is_empty() {
            lines.remove(0);
        }

        let tail = scan_tail(&lines);
        let need_prompt = want_prompt && tail.last_prompt.is_none() && window < PROMPT_WINDOW;
        // Found what we came for, or we've already read the whole file — done either way.
        if (tail.last_timestamp.is_some() && !need_prompt) || start == 0 {
            return tail;
        }
        window = window.saturating_mul(2);
    }
}

/// Scan complete lines (in file order) for the last timestamped row, the last ai-title,
/// and a last-prompt fallback title.
fn scan_tail(lines: &[&str]) -> Tail {
    let mut last_timestamp = None;
    let mut ai_title = None;
    let mut custom_title = None;
    let mut last_prompt = None;
    let mut last_user = None;
    let mut last_close = None;
    let mut last_assistant = None;
    let mut cache_ttl = None;
    let mut person_prompt = None;
    for (i, line) in lines.iter().enumerate() {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if let Some(ts) = value.get("timestamp").and_then(|t| t.as_str()) {
            last_timestamp = Some(ts.to_string());
        }
        match value.get("type").and_then(|t| t.as_str()) {
            Some("ai-title") => {
                if let Some(t) = value.get("aiTitle").and_then(|t| t.as_str()) {
                    ai_title = Some(t.to_string());
                }
            }
            Some("custom-title") => {
                if let Some(t) = address::custom_title(line) {
                    custom_title = Some(t);
                }
            }
            Some("last-prompt") => {
                if let Some(p) = value.get("lastPrompt").and_then(|t| t.as_str()) {
                    last_prompt = Some(snippet(p));
                }
            }
            Some("user") => {
                last_user = Some(i);
                if is_person_prompt(&value) {
                    if let Some(ts) = value.get("timestamp").and_then(|t| t.as_str()) {
                        person_prompt = Some(ts.to_string());
                    }
                }
            }
            // A `<synthetic>` row (an API error Claude Code wrote locally) never reached
            // the cache, so it doesn't move the clock.
            Some("assistant")
                if value.pointer("/message/model").and_then(|m| m.as_str())
                    != Some("<synthetic>") =>
            {
                if let Some(ts) = value.get("timestamp").and_then(|t| t.as_str()) {
                    last_assistant = Some(ts.to_string());
                }
                let created = |k: &str| {
                    value
                        .pointer(&format!("/message/usage/cache_creation/{k}"))
                        .and_then(|n| n.as_u64())
                        .unwrap_or(0)
                };
                if created("ephemeral_1h_input_tokens") > 0 {
                    cache_ttl = Some(3600);
                } else if created("ephemeral_5m_input_tokens") > 0 {
                    cache_ttl = Some(300);
                }
            }
            Some("system")
                if value.get("subtype").and_then(|s| s.as_str()) == Some("turn_duration") =>
            {
                last_close = Some(i);
            }
            _ => {}
        }
    }
    let complete = match (last_user, last_close) {
        (Some(u), Some(c)) => c >= u,
        (Some(_), None) => false,
        (None, _) => true,
    };
    Tail {
        last_timestamp,
        ai_titled: ai_title.is_some(),
        title: ai_title.or(last_prompt),
        custom_title,
        complete,
        last_assistant,
        cache_ttl,
        last_prompt: person_prompt,
    }
}

/// A `user` row a person typed: not a tool result, and not one Claude Code injected
/// (`isMeta`: skill bodies, messages from peer sessions) or a subagent's.
fn is_person_prompt(row: &serde_json::Value) -> bool {
    let flag = |k: &str| row.get(k).and_then(|v| v.as_bool()) == Some(true);
    if flag("isMeta") || flag("isSidechain") || flag("isCompactSummary") {
        return false;
    }
    match row.pointer("/message/content") {
        Some(serde_json::Value::String(_)) => true,
        Some(serde_json::Value::Array(parts)) => parts
            .iter()
            .all(|p| p.get("type").and_then(|t| t.as_str()) != Some("tool_result")),
        _ => false,
    }
}

fn snippet(s: &str) -> String {
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if s.chars().count() <= TITLE_SNIPPET {
        s
    } else {
        format!("{}…", s.chars().take(TITLE_SNIPPET).collect::<String>())
    }
}

fn parse_ts(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

fn mtime_of(path: &Path) -> DateTime<Utc> {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .map(DateTime::<Utc>::from)
        .unwrap_or_else(|_| Utc::now())
}

/// Decode a project dir name (`-home-me-proj`) back to a best-effort cwd. Lossy for paths
/// containing `-`; only used when a project's cwd couldn't be recovered from its JSONLs.
fn decode_dir_name(dir_name: &str) -> PathBuf {
    PathBuf::from(dir_name.replace('-', "/"))
}
