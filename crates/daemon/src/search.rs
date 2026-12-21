//! `GET /api/search?q=…&since=7d`: keyword search over session transcripts.
//!
//! No index: a scan of the session files under `projects_dir` changed inside the
//! window, newest first. Each word must appear somewhere in the session's
//! conversation (your messages and Claude's replies, not tool calls or their
//! output), case ignored. A file is read once; a cheap byte scan rules most files
//! out before any JSON is parsed, and only lines holding a word are parsed.
//!
//! The scan runs on a blocking thread and stops at the next file when the request
//! goes away (the rail aborts the previous query on each keystroke).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use memchr::memmem;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::AppState;

const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 200;
const SNIPPET_BEFORE: usize = 60;
const SNIPPET_AFTER: usize = 140;

#[derive(Deserialize)]
pub(crate) struct SearchParams {
    #[serde(default)]
    q: String,
    since: Option<String>,
    limit: Option<usize>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Hit {
    pub uuid: String,
    /// The file's mtime, ms since the epoch.
    pub mtime: u64,
    /// Messages holding at least one of the words.
    pub hits: usize,
    /// "user" or "assistant": who wrote the snippet's message.
    pub role: String,
    pub snippet: String,
}

#[derive(Serialize, Debug)]
pub struct SearchResult {
    pub results: Vec<Hit>,
    /// Session files read (those inside the window, up to where the scan stopped).
    pub scanned: usize,
    /// True when the scan stopped at `limit` before reaching the window's oldest file.
    pub truncated: bool,
    pub elapsed_ms: u64,
}

/// `7d`, `30d`, `12h`, `all`. None = no lower bound. Unparseable → the 7-day default.
pub fn parse_window(since: Option<&str>) -> Option<Duration> {
    const DAY: u64 = 86_400;
    let s = since.unwrap_or("7d").trim().to_ascii_lowercase();
    if s == "all" {
        return None;
    }
    let (num, unit) = s.split_at(s.len().saturating_sub(1));
    let secs = match (num.parse::<u64>(), unit) {
        (Ok(n), "d") if n > 0 => n * DAY,
        (Ok(n), "h") if n > 0 => n * 3600,
        _ => 7 * DAY,
    };
    Some(Duration::from_secs(secs))
}

/// Lowercased, deduplicated words of a query.
pub fn query_words(q: &str) -> Vec<String> {
    let mut words: Vec<String> = Vec::new();
    for w in q.split_whitespace() {
        let w = w.to_lowercase();
        if !words.contains(&w) {
            words.push(w);
        }
    }
    words
}

pub(crate) async fn search_route(
    State(state): State<AppState>,
    Query(p): Query<SearchParams>,
) -> Response {
    let Some(dir) = state.config.projects_dir.clone() else {
        return (StatusCode::NOT_FOUND, "no projects dir").into_response();
    };
    let words = query_words(&p.q);
    if words.is_empty() {
        return (StatusCode::BAD_REQUEST, "empty query").into_response();
    }
    let window = parse_window(p.since.as_deref());
    let limit = p.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);

    let cancel = CancelOnDrop(Arc::new(AtomicBool::new(false)));
    let flag = cancel.0.clone();
    let job = tokio::task::spawn_blocking(move || search(&dir, &words, window, limit, &flag));
    let result = job.await;
    drop(cancel);
    match result {
        Ok(r) => axum::Json(r).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// Sets the flag when the request future is dropped (the client went away), so the
/// blocking scan it started stops instead of finishing for nobody.
struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// Search every session file under `projects_dir` changed inside `window`.
pub fn search(
    projects_dir: &Path,
    words: &[String],
    window: Option<Duration>,
    limit: usize,
    cancel: &AtomicBool,
) -> SearchResult {
    let started = Instant::now();
    let cutoff = window.and_then(|w| SystemTime::now().checked_sub(w));
    let files = session_files(projects_dir, cutoff);
    let matcher = Matcher::new(words);

    let next = AtomicUsize::new(0);
    let found = AtomicUsize::new(0);
    let scanned = AtomicUsize::new(0);
    let hits: Mutex<Vec<Hit>> = Mutex::new(Vec::new());
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(8);

    // Files are claimed in order, newest first, and no new file is claimed once
    // `limit` sessions matched. Every unclaimed file is then older than every claimed
    // one, so the newest `limit` matches are all among those read.
    std::thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| loop {
                if cancel.load(Ordering::Relaxed) || found.load(Ordering::Relaxed) >= limit {
                    return;
                }
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some((path, mtime)) = files.get(i) else {
                    return;
                };
                scanned.fetch_add(1, Ordering::Relaxed);
                if let Some(hit) = search_file(path, *mtime, &matcher) {
                    found.fetch_add(1, Ordering::Relaxed);
                    hits.lock().unwrap().push(hit);
                }
            });
        }
    });

    let mut results = hits.into_inner().unwrap();
    results.sort_by(|a, b| b.mtime.cmp(&a.mtime).then_with(|| a.uuid.cmp(&b.uuid)));
    let scanned = scanned.into_inner();
    let truncated = scanned < files.len() || results.len() > limit;
    results.truncate(limit);
    SearchResult {
        results,
        scanned,
        truncated,
        elapsed_ms: started.elapsed().as_millis() as u64,
    }
}

/// `<projects_dir>/<project>/<uuid>.jsonl` changed at or after `cutoff`, newest
/// first. Subagent transcripts (deeper down) are left out.
fn session_files(projects_dir: &Path, cutoff: Option<SystemTime>) -> Vec<(PathBuf, SystemTime)> {
    let mut out = Vec::new();
    let Ok(projects) = std::fs::read_dir(projects_dir) else {
        return out;
    };
    for project in projects.flatten() {
        let Ok(entries) = std::fs::read_dir(project.path()) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let Ok(mtime) = meta.modified() else { continue };
            if cutoff.is_some_and(|c| mtime < c) {
                continue;
            }
            out.push((path, mtime));
        }
    }
    out.sort_by_key(|f| std::cmp::Reverse(f.1));
    out
}

/// The query, ready for the byte scan and for matching message text.
struct Matcher {
    words: Vec<String>,
    /// Per word, a finder over ASCII-lowercased raw JSON bytes. None when the raw
    /// file may spell the word differently (JSON escapes it, or it isn't ASCII and
    /// so isn't lowercased by the byte scan): such a word is checked on parsed text only.
    raw: Vec<Option<memmem::Finder<'static>>>,
}

impl Matcher {
    fn new(words: &[String]) -> Self {
        let raw = words
            .iter()
            .map(|w| {
                let safe = w.is_ascii() && !w.bytes().any(|b| b == b'"' || b == b'\\' || b < 0x20);
                safe.then(|| memmem::Finder::new(w.as_bytes()).into_owned())
            })
            .collect();
        Matcher {
            words: words.to_vec(),
            raw,
        }
    }

    /// Whether every byte-checkable word appears in `low` (lowercased raw bytes).
    fn all_raw(&self, low: &[u8]) -> bool {
        self.raw.iter().flatten().all(|f| f.find(low).is_some())
    }

    /// Whether a line could hold a word: some byte-checkable word is in it, or some
    /// word can't be byte-checked.
    fn line_may_match(&self, low_line: &[u8]) -> bool {
        self.raw
            .iter()
            .any(|f| f.as_ref().is_none_or(|f| f.find(low_line).is_some()))
    }
}

fn search_file(path: &Path, mtime: SystemTime, m: &Matcher) -> Option<Hit> {
    let raw = std::fs::read(path).ok()?;
    let low = raw.to_ascii_lowercase();
    if !m.all_raw(&low) {
        return None;
    }

    let mut seen = vec![false; m.words.len()];
    let mut hits = 0usize;
    // The snippet comes from the first message holding the most words.
    let mut best: Option<(usize, String, String)> = None;
    let mut start = 0usize;
    for end in memchr::memchr_iter(b'\n', &raw).chain(std::iter::once(raw.len())) {
        let (line, low_line) = (&raw[start..end], &low[start..end]);
        start = end + 1;
        if line.is_empty() || !m.line_may_match(low_line) {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        let Some((role, text)) = message_text(&v) else {
            continue;
        };
        let lower = text.to_lowercase();
        let mut count = 0;
        for (i, w) in m.words.iter().enumerate() {
            if lower.contains(w.as_str()) {
                seen[i] = true;
                count += 1;
            }
        }
        if count == 0 {
            continue;
        }
        hits += 1;
        if best.as_ref().is_none_or(|(c, _, _)| count > *c) {
            best = Some((count, role, text));
        }
    }
    if !seen.iter().all(|s| *s) {
        return None;
    }
    let (_, role, text) = best?;
    Some(Hit {
        uuid: path.file_stem()?.to_str()?.to_string(),
        mtime: mtime
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
        hits,
        role,
        snippet: snippet(&text, &m.words),
    })
}

/// The conversational text of a transcript line: a user prompt or the text blocks of
/// an assistant reply. Tool calls, tool results and injected meta lines give None.
pub fn message_text(v: &Value) -> Option<(String, String)> {
    let role = v.get("type")?.as_str()?;
    if role != "user" && role != "assistant" {
        return None;
    }
    if v.get("isMeta").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let content = v.get("message")?.get("content")?;
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    if text.trim().is_empty() {
        return None;
    }
    Some((role.to_string(), text))
}

/// About 200 characters of `text` around the first word found, whitespace collapsed.
pub fn snippet(text: &str, words: &[String]) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = flat.chars().collect();
    let lower: Vec<char> = chars
        .iter()
        .map(|c| c.to_lowercase().next().unwrap_or(*c))
        .collect();
    let at = words
        .iter()
        .filter_map(|w| {
            let w: Vec<char> = w.chars().collect();
            (!w.is_empty() && w.len() <= lower.len())
                .then(|| lower.windows(w.len()).position(|win| win == w.as_slice()))
                .flatten()
        })
        .min()
        .unwrap_or(0);
    let from = at.saturating_sub(SNIPPET_BEFORE);
    let to = (at + SNIPPET_AFTER).min(chars.len());
    let mut out = String::new();
    if from > 0 {
        out.push('…');
    }
    out.extend(&chars[from..to]);
    if to < chars.len() {
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn user(text: &str) -> String {
        serde_json::json!({"type":"user","message":{"role":"user","content":text}}).to_string()
    }
    fn assistant(text: &str) -> String {
        serde_json::json!({"type":"assistant","message":{"role":"assistant","content":[
            {"type":"text","text":text}
        ]}})
        .to_string()
    }
    fn tool_result(text: &str) -> String {
        serde_json::json!({"type":"user","message":{"role":"user","content":[
            {"type":"tool_result","tool_use_id":"t1","content":text}
        ]}})
        .to_string()
    }

    fn write_session(dir: &Path, project: &str, uuid: &str, lines: &[String]) -> PathBuf {
        let p = dir.join(project);
        std::fs::create_dir_all(&p).unwrap();
        let path = p.join(format!("{uuid}.jsonl"));
        let mut f = std::fs::File::create(&path).unwrap();
        for l in lines {
            writeln!(f, "{l}").unwrap();
        }
        path
    }

    fn run(dir: &Path, q: &str) -> SearchResult {
        search(dir, &query_words(q), None, 50, &AtomicBool::new(false))
    }

    #[test]
    fn every_word_must_appear_across_the_conversation() {
        let d = tempfile::tempdir().unwrap();
        write_session(
            d.path(),
            "p",
            "a",
            &[user("the Worktree is dirty"), assistant("rebase onto main")],
        );
        write_session(d.path(), "p", "b", &[user("worktree only")]);
        let r = run(d.path(), "worktree REBASE");
        assert_eq!(r.results.len(), 1);
        assert_eq!(r.results[0].uuid, "a");
        assert_eq!(r.results[0].hits, 2);
    }

    #[test]
    fn tool_output_and_meta_lines_do_not_count() {
        let d = tempfile::tempdir().unwrap();
        let meta = serde_json::json!({"type":"user","isMeta":true,"message":{"content":"needle"}})
            .to_string();
        write_session(
            d.path(),
            "p",
            "a",
            &[user("hello"), tool_result("needle in output"), meta],
        );
        assert!(run(d.path(), "needle").results.is_empty());
    }

    #[test]
    fn snippet_comes_from_the_message_with_most_words() {
        let d = tempfile::tempdir().unwrap();
        write_session(
            d.path(),
            "p",
            "a",
            &[
                user("alpha first"),
                assistant("here alpha and beta together"),
                user("beta"),
            ],
        );
        let r = run(d.path(), "alpha beta");
        assert_eq!(r.results[0].role, "assistant");
        assert_eq!(r.results[0].snippet, "here alpha and beta together");
        assert_eq!(r.results[0].hits, 3);
    }

    #[test]
    fn words_json_escapes_are_found_in_parsed_text() {
        let d = tempfile::tempdir().unwrap();
        write_session(
            d.path(),
            "p",
            "a",
            &[user(r#"run "cargo test" now"#), user("Émile wrote it")],
        );
        assert_eq!(run(d.path(), r#""cargo"#).results.len(), 1);
        assert_eq!(run(d.path(), "émile").results.len(), 1);
    }

    #[test]
    fn window_leaves_out_older_files_and_results_are_newest_first() {
        let d = tempfile::tempdir().unwrap();
        let old = write_session(d.path(), "p", "old", &[user("needle")]);
        write_session(d.path(), "q", "new", &[user("needle")]);
        let ten_days = SystemTime::now() - Duration::from_secs(10 * 86_400);
        std::fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(ten_days)
            .unwrap();

        let words = query_words("needle");
        let week = search(
            d.path(),
            &words,
            parse_window(Some("7d")),
            50,
            &AtomicBool::new(false),
        );
        assert_eq!(
            week.results
                .iter()
                .map(|h| h.uuid.as_str())
                .collect::<Vec<_>>(),
            ["new"]
        );
        let all = search(
            d.path(),
            &words,
            parse_window(Some("all")),
            50,
            &AtomicBool::new(false),
        );
        assert_eq!(
            all.results
                .iter()
                .map(|h| h.uuid.as_str())
                .collect::<Vec<_>>(),
            ["new", "old"]
        );
    }

    #[test]
    fn limit_keeps_the_newest_and_says_it_stopped() {
        let d = tempfile::tempdir().unwrap();
        for (i, name) in ["s0", "s1", "s2", "s3"].iter().enumerate() {
            let p = write_session(d.path(), "p", name, &[user("needle")]);
            let t = SystemTime::now() - Duration::from_secs(60 * (i as u64 + 1));
            std::fs::File::options()
                .write(true)
                .open(&p)
                .unwrap()
                .set_modified(t)
                .unwrap();
        }
        let r = search(
            d.path(),
            &query_words("needle"),
            None,
            2,
            &AtomicBool::new(false),
        );
        assert_eq!(
            r.results
                .iter()
                .map(|h| h.uuid.as_str())
                .collect::<Vec<_>>(),
            ["s0", "s1"]
        );
        assert!(r.truncated);
    }

    #[test]
    fn a_cancelled_search_reads_nothing() {
        let d = tempfile::tempdir().unwrap();
        write_session(d.path(), "p", "a", &[user("needle")]);
        let r = search(
            d.path(),
            &query_words("needle"),
            None,
            50,
            &AtomicBool::new(true),
        );
        assert_eq!(r.scanned, 0);
        assert!(r.results.is_empty());
    }

    #[test]
    fn subagent_transcripts_are_left_out() {
        let d = tempfile::tempdir().unwrap();
        write_session(
            &d.path().join("p").join("a"),
            "subagents",
            "agent-1",
            &[user("needle")],
        );
        assert!(run(d.path(), "needle").results.is_empty());
    }

    #[test]
    fn window_parsing() {
        assert_eq!(parse_window(None), Some(Duration::from_secs(7 * 86_400)));
        assert_eq!(
            parse_window(Some("30d")),
            Some(Duration::from_secs(30 * 86_400))
        );
        assert_eq!(
            parse_window(Some("12h")),
            Some(Duration::from_secs(12 * 3600))
        );
        assert_eq!(parse_window(Some("all")), None);
        assert_eq!(
            parse_window(Some("soon")),
            Some(Duration::from_secs(7 * 86_400))
        );
    }

    #[test]
    fn snippet_centres_on_the_first_word_and_marks_cuts() {
        let text = format!("{} needle {}", "a ".repeat(100), "b ".repeat(100));
        let s = snippet(&text, &["needle".into()]);
        assert!(s.starts_with('…') && s.ends_with('…'));
        assert!(s.contains("needle"));
        assert_eq!(
            snippet("short  text\nhere", &["zzz".into()]),
            "short text here"
        );
    }
}
