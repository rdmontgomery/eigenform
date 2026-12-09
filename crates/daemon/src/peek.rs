//! Peek: a PR or a Jira ticket rendered natively in the side panel, so a click on one
//! reads it beside the terminal instead of opening yet another browser tab.
//!
//! - `GET /api/peek/pr?url=<github PR url>` runs `gh pr view <url> --json …` with the
//!   operator's own `gh` login and answers a normalized PR: state, review decision,
//!   reviews and comments as one timeline, checks, files. Bodies are markdown rendered
//!   here to HTML with raw HTML tamed (see [`render_markdown`]), because the app shows
//!   them in its own origin.
//! - `GET /api/peek/pr?url=…&light=1` fetches only what the approval watcher compares:
//!   state, review decision, latest reviews, checks.
//! - `GET /api/peek/ticket?key=ABC-123` runs the command `~/.eigenform/peek.json` names
//!   for Jira (none is built in: Jira CLIs differ and all need their own login) and
//!   normalizes its JSON if it looks like Jira's REST shape, else shows its text.
//!
//! These are the only routes through which the daemon reaches past the machine, and only
//! through the operator's own CLIs, on a request from the app. A PR URL is validated
//! and rebuilt before it goes near a command line, and a ticket key must look like one.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::AppState;

const TIMEOUT: Duration = Duration::from_secs(25);
/// Answers younger than this are served from memory: a panel and the watcher asking
/// about the same PR within seconds share one `gh` call.
const FRESH: Duration = Duration::from_secs(10);
const ERROR_CHARS: usize = 400;

const PR_FIELDS: &str = "number,title,state,isDraft,author,url,body,reviewDecision,latestReviews,\
reviews,comments,statusCheckRollup,files,additions,deletions,changedFiles,headRefName,\
baseRefName,mergeable,mergeStateStatus,labels,createdAt,updatedAt,mergedAt,closedAt,\
reviewRequests,assignees";
const PR_LIGHT_FIELDS: &str =
    "number,title,state,isDraft,url,reviewDecision,latestReviews,statusCheckRollup,updatedAt";

/// How the daemon reaches GitHub and Jira. None in [`crate::Config`] = peek is off (503).
#[derive(Clone, Debug)]
pub struct PeekConfig {
    /// The `gh` binary, or a stand-in in tests.
    pub gh: String,
    /// `~/.eigenform/peek.json`: the Jira command. Read on every request, so an edit
    /// takes effect without a restart.
    pub config_file: Option<PathBuf>,
}

/// Recent answers, keyed by what was asked.
#[derive(Default)]
pub struct PeekCache {
    entries: Mutex<HashMap<String, (Instant, Value)>>,
}

impl PeekCache {
    fn get(&self, key: &str) -> Option<Value> {
        let map = self.entries.lock().ok()?;
        let (at, v) = map.get(key)?;
        (at.elapsed() < FRESH).then(|| v.clone())
    }
    fn put(&self, key: String, v: &Value) {
        if let Ok(mut map) = self.entries.lock() {
            map.retain(|_, (at, _)| at.elapsed() < FRESH);
            map.insert(key, (Instant::now(), v.clone()));
        }
    }
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/// A GitHub pull request, from any link into it.
#[derive(Debug, Clone, PartialEq)]
pub struct PrRef {
    pub owner: String,
    pub repo: String,
    pub number: u64,
}

impl PrRef {
    pub fn url(&self) -> String {
        format!(
            "https://github.com/{}/{}/pull/{}",
            self.owner, self.repo, self.number
        )
    }
}

fn github_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && !s.starts_with('.')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// `https://github.com/<owner>/<repo>/pull/<n>[/files…][?…][#…]` → its PR, else None.
/// Anything else (another host, a malformed name) is refused, so only a rebuilt,
/// canonical URL ever reaches `gh`'s command line.
pub fn parse_pr_url(url: &str) -> Option<PrRef> {
    let rest = url
        .strip_prefix("https://github.com/")
        .or_else(|| url.strip_prefix("https://www.github.com/"))?;
    let path = rest.split(['?', '#']).next()?;
    let mut parts = path.split('/');
    let owner = parts.next()?;
    let repo = parts.next()?;
    if parts.next()? != "pull" {
        return None;
    }
    let num = parts.next()?;
    if !github_name(owner) || !github_name(repo) || num.is_empty() || num.len() > 9 {
        return None;
    }
    let number: u64 = num.parse().ok().filter(|n| *n > 0)?;
    if !num.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(PrRef {
        owner: owner.into(),
        repo: repo.into(),
        number,
    })
}

/// A Jira issue key: `ABC-123`.
pub fn valid_ticket_key(key: &str) -> bool {
    let Some((project, num)) = key.split_once('-') else {
        return false;
    };
    let mut p = project.chars();
    matches!(p.next(), Some(c) if c.is_ascii_uppercase())
        && project.len() <= 20
        && p.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        && !num.is_empty()
        && num.len() <= 9
        && num.bytes().all(|b| b.is_ascii_digit())
}

/// `peek.json`'s Jira section.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct JiraConfig {
    /// argv; `{key}` in any element becomes the ticket key.
    pub command: Vec<String>,
    /// Optional: the browse URL, `{key}` substituted, for the panel's open button.
    #[serde(default)]
    pub browse: Option<String>,
}

#[derive(Debug, Deserialize)]
struct PeekFile {
    #[serde(default)]
    jira: Option<JiraConfig>,
}

/// The Jira section of `peek.json`: Ok(None) when the file or section is absent.
pub fn load_jira(path: &Path) -> Result<Option<JiraConfig>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("couldn't read {}: {e}", path.display())),
    };
    let file: PeekFile =
        serde_json::from_str(&text).map_err(|e| format!("{} isn't valid: {e}", path.display()))?;
    match file.jira {
        Some(j) if j.command.is_empty() => Err("peek.json: jira.command is empty".into()),
        other => Ok(other),
    }
}

// ---------------------------------------------------------------------------
// Running a CLI
// ---------------------------------------------------------------------------

fn clip(s: &str, n: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

/// Run `program args…` with no stdin and a timeout; stdout on success, else the error
/// the operator should see (stderr first).
fn run(program: &str, args: &[String]) -> Result<String, String> {
    let mut child = Command::new(program)
        .args(args)
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                format!("`{program}` isn't on the daemon's PATH")
            } else {
                format!("couldn't start {program}: {e}")
            }
        })?;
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
            Ok(None) if start.elapsed() > TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "{program} gave no answer within {}s",
                    TIMEOUT.as_secs()
                ));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(40)),
            Err(e) => return Err(e.to_string()),
        }
    };
    let stdout = out_t.join().unwrap_or_default();
    let stderr = err_t.join().unwrap_or_default();
    if status.success() {
        Ok(stdout)
    } else {
        Err(clip(
            if stderr.trim().is_empty() {
                &stdout
            } else {
                &stderr
            },
            ERROR_CHARS,
        ))
    }
}

// ---------------------------------------------------------------------------
// Markdown → HTML that is safe in the app's own origin
// ---------------------------------------------------------------------------

/// Tags a PR body may keep from its raw HTML, attributes dropped.
const KEPT_TAGS: &[&str] = &[
    "details",
    "summary",
    "br",
    "b",
    "i",
    "em",
    "strong",
    "sub",
    "sup",
    "kbd",
    "code",
    "p",
    "ul",
    "ol",
    "li",
    "hr",
    "blockquote",
    "pre",
    "h1",
    "h2",
    "h3",
    "h4",
    "del",
    "s",
];

fn escape_text(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Tame a chunk of raw HTML: comments go, an allow-listed tag survives bare (no
/// attributes, so no handlers, styles or URLs), `<img alt=…>` becomes its alt text in
/// brackets, any other tag is dropped, and text between tags is escaped.
pub fn tame_html(raw: &str) -> String {
    let mut out = String::new();
    let mut rest = raw;
    while let Some(lt) = rest.find('<') {
        out.push_str(&escape_text(&rest[..lt]));
        rest = &rest[lt..];
        if let Some(after) = rest.strip_prefix("<!--") {
            rest = after.find("-->").map(|i| &after[i + 3..]).unwrap_or("");
            continue;
        }
        let Some(gt) = rest.find('>') else {
            out.push_str(&escape_text(rest));
            rest = "";
            break;
        };
        let tag = &rest[1..gt];
        rest = &rest[gt + 1..];
        let closing = tag.starts_with('/');
        let name: String = tag
            .trim_start_matches('/')
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
            .to_ascii_lowercase();
        if name == "img" {
            if let Some(alt) = attr(tag, "alt").filter(|a| !a.trim().is_empty()) {
                out.push_str(&format!("[{}]", escape_text(alt.trim())));
            } else {
                out.push_str("[image]");
            }
        } else if KEPT_TAGS.contains(&name.as_str()) {
            out.push_str(&format!("<{}{name}>", if closing { "/" } else { "" }));
        }
    }
    out.push_str(&escape_text(rest));
    out
}

/// A quoted attribute's value from a raw tag's text.
fn attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let lower = tag.to_ascii_lowercase();
    let at = lower.find(&format!("{name}="))? + name.len() + 1;
    let rest = &tag[at..];
    let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
    let body = &rest[1..];
    Some(&body[..body.find(quote)?])
}

/// `md` without its `<!-- … -->` comments (an unclosed one runs to the end).
fn strip_comments(md: &str) -> String {
    let mut out = String::with_capacity(md.len());
    let mut rest = md;
    while let Some(i) = rest.find("<!--") {
        out.push_str(&rest[..i]);
        rest = rest[i + 4..]
            .find("-->")
            .map(|j| &rest[i + 4 + j + 3..])
            .unwrap_or("");
    }
    out.push_str(rest);
    out
}

fn safe_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")
}

/// Render GitHub-flavored markdown to HTML fit to insert into the app's own DOM: raw
/// HTML tamed ([`tame_html`]), links kept only when http(s) or mailto (a relative link
/// resolves against `base` when given, else loses its target), images shown as links
/// to them rather than loaded.
pub fn render_markdown(md: &str, base: Option<&str>) -> String {
    use pulldown_cmark::{html, CowStr, Event, LinkType, Options, Parser, Tag, TagEnd};
    let mut opts = Options::empty();
    opts.insert(Options::ENABLE_TABLES);
    opts.insert(Options::ENABLE_STRIKETHROUGH);
    opts.insert(Options::ENABLE_TASKLISTS);
    let fix = |dest: CowStr<'_>| -> CowStr<'static> {
        let d = dest.trim();
        if safe_url(d) {
            CowStr::from(d.to_string())
        } else if let (Some(b), false) = (base, d.is_empty() || d.contains(':')) {
            CowStr::from(format!(
                "{}/{}",
                b.trim_end_matches('/'),
                d.trim_start_matches("./").trim_start_matches('/')
            ))
        } else {
            CowStr::from(String::new())
        }
    };
    // PR templates lead with `<!-- … -->` guidance; parsed in place, a comment opening
    // a line turns the rest of that block into raw HTML. Drop them first.
    let md = strip_comments(md);
    let events = Parser::new_ext(&md, opts).map(|ev| match ev {
        Event::Html(s) | Event::InlineHtml(s) => Event::InlineHtml(CowStr::from(tame_html(&s))),
        Event::Start(Tag::Link {
            link_type,
            dest_url,
            title,
            id,
        }) => Event::Start(Tag::Link {
            link_type,
            dest_url: fix(dest_url),
            title: CowStr::from(title.into_string()),
            id: CowStr::from(id.into_string()),
        }),
        Event::Start(Tag::Image {
            dest_url, title, ..
        }) => Event::Start(Tag::Link {
            link_type: LinkType::Inline,
            dest_url: fix(dest_url),
            title: CowStr::from(title.into_string()),
            id: CowStr::from(""),
        }),
        Event::End(TagEnd::Image) => Event::End(TagEnd::Link),
        other => other,
    });
    let mut out = String::new();
    html::push_html(&mut out, events);
    out
}

// ---------------------------------------------------------------------------
// PR normalization
// ---------------------------------------------------------------------------

fn s(v: &Value, k: &str) -> Value {
    match v.get(k) {
        Some(Value::String(x)) if !x.is_empty() => Value::String(x.clone()),
        _ => Value::Null,
    }
}

fn login(v: &Value) -> Value {
    v.get("author")
        .and_then(|a| a.get("login"))
        .and_then(Value::as_str)
        .map(|l| Value::String(l.to_string()))
        .unwrap_or(Value::Null)
}

/// One check, as `pass` / `fail` / `pending` / `skip`.
pub fn check_outcome(c: &Value) -> &'static str {
    let up = |k: &str| {
        c.get(k)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_uppercase()
    };
    if c.get("__typename").and_then(Value::as_str) == Some("StatusContext")
        || c.get("context").is_some()
    {
        return match up("state").as_str() {
            "SUCCESS" => "pass",
            "FAILURE" | "ERROR" => "fail",
            _ => "pending",
        };
    }
    if up("status") != "COMPLETED" {
        return "pending";
    }
    match up("conclusion").as_str() {
        "SUCCESS" => "pass",
        "NEUTRAL" | "SKIPPED" => "skip",
        "" => "pending",
        _ => "fail",
    }
}

fn checks(v: &Value) -> Value {
    let list = v
        .get("statusCheckRollup")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut counts: Map<String, Value> = Map::new();
    for k in ["pass", "fail", "pending", "skip"] {
        counts.insert(k.into(), json!(0));
    }
    let mut items: Vec<Value> = list
        .iter()
        .map(|c| {
            let outcome = check_outcome(c);
            let n = counts[outcome].as_u64().unwrap_or(0) + 1;
            counts.insert(outcome.into(), json!(n));
            let name = c
                .get("name")
                .or_else(|| c.get("context"))
                .and_then(Value::as_str)
                .unwrap_or("check");
            let workflow = c.get("workflowName").and_then(Value::as_str).unwrap_or("");
            let url = c
                .get("detailsUrl")
                .or_else(|| c.get("targetUrl"))
                .and_then(Value::as_str)
                .filter(|u| safe_url(u));
            json!({
                "name": if workflow.is_empty() || workflow == name { name.to_string() } else { format!("{workflow} / {name}") },
                "outcome": outcome,
                "url": url,
            })
        })
        .collect();
    // Failures first, then pending, then the rest, so the panel's top rows are the news.
    let rank = |o: &str| match o {
        "fail" => 0,
        "pending" => 1,
        "pass" => 2,
        _ => 3,
    };
    items.sort_by_key(|i| rank(i["outcome"].as_str().unwrap_or("")));
    let mut out = Map::new();
    out.insert("total".into(), json!(list.len()));
    out.extend(counts);
    out.insert("items".into(), Value::Array(items));
    Value::Object(out)
}

fn latest_reviews(v: &Value) -> Value {
    Value::Array(
        v.get("latestReviews")
            .and_then(Value::as_array)
            .map(|rs| {
                rs.iter()
                    .map(|r| {
                        json!({
                            "author": login(r),
                            "state": s(r, "state"),
                            "at": s(r, "submittedAt"),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
    )
}

/// The light shape the approval watcher compares (also a prefix of the full one).
pub fn normalize_pr_light(v: &Value) -> Value {
    json!({
        "url": s(v, "url"),
        "number": v.get("number").cloned().unwrap_or(Value::Null),
        "title": s(v, "title"),
        "state": s(v, "state"),
        "draft": v.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
        "reviewDecision": s(v, "reviewDecision"),
        "latestReviews": latest_reviews(v),
        "checks": checks(v),
        "updatedAt": s(v, "updatedAt"),
    })
}

/// `gh pr view --json` → what the panel draws.
pub fn normalize_pr(v: &Value, pr: &PrRef) -> Value {
    let base = format!("https://github.com/{}/{}/blob/HEAD", pr.owner, pr.repo);
    let md = |text: Option<&str>| -> Value {
        match text.map(str::trim).filter(|t| !t.is_empty()) {
            Some(t) => Value::String(render_markdown(t, Some(&base))),
            None => Value::Null,
        }
    };
    let mut out = normalize_pr_light(v);
    let o = out.as_object_mut().expect("object");
    o.insert("repo".into(), json!(format!("{}/{}", pr.owner, pr.repo)));
    o.insert("author".into(), login(v));
    o.insert("headRef".into(), s(v, "headRefName"));
    o.insert("baseRef".into(), s(v, "baseRefName"));
    o.insert("createdAt".into(), s(v, "createdAt"));
    o.insert("mergedAt".into(), s(v, "mergedAt"));
    o.insert("closedAt".into(), s(v, "closedAt"));
    o.insert("mergeable".into(), s(v, "mergeable"));
    o.insert("mergeState".into(), s(v, "mergeStateStatus"));
    for k in ["additions", "deletions", "changedFiles"] {
        o.insert(k.into(), v.get(k).cloned().unwrap_or(json!(0)));
    }
    o.insert("bodyHtml".into(), md(v.get("body").and_then(Value::as_str)));
    let names = |k: &str, field: &[&str]| -> Value {
        Value::Array(
            v.get(k)
                .and_then(Value::as_array)
                .map(|xs| {
                    xs.iter()
                        .filter_map(|x| {
                            field
                                .iter()
                                .find_map(|f| x.get(*f).and_then(Value::as_str))
                                .map(|n| json!(n))
                        })
                        .collect()
                })
                .unwrap_or_default(),
        )
    };
    o.insert("labels".into(), names("labels", &["name"]));
    o.insert("assignees".into(), names("assignees", &["login"]));
    o.insert(
        "reviewRequests".into(),
        names("reviewRequests", &["login", "slug", "name"]),
    );
    // One timeline: conversation comments, and reviews that said something (a bare
    // COMMENTED review is the shell of inline comments, which gh doesn't return).
    let mut timeline: Vec<Value> = Vec::new();
    for c in v
        .get("comments")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        timeline.push(json!({
            "kind": "comment",
            "author": login(c),
            "at": s(c, "createdAt"),
            "bodyHtml": md(c.get("body").and_then(Value::as_str)),
        }));
    }
    for r in v
        .get("reviews")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let state = r.get("state").and_then(Value::as_str).unwrap_or("");
        let body = r.get("body").and_then(Value::as_str).unwrap_or("").trim();
        if state == "COMMENTED" && body.is_empty() {
            continue;
        }
        timeline.push(json!({
            "kind": "review",
            "state": state,
            "author": login(r),
            "at": s(r, "submittedAt"),
            "bodyHtml": md(Some(body)),
        }));
    }
    timeline.sort_by(|a, b| a["at"].as_str().cmp(&b["at"].as_str()));
    o.insert("timeline".into(), Value::Array(timeline));
    o.insert(
        "files".into(),
        Value::Array(
            v.get("files")
                .and_then(Value::as_array)
                .map(|fs| {
                    fs.iter()
                        .map(|f| {
                            json!({
                                "path": s(f, "path"),
                                "additions": f.get("additions").cloned().unwrap_or(json!(0)),
                                "deletions": f.get("deletions").cloned().unwrap_or(json!(0)),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default(),
        ),
    );
    out
}

// ---------------------------------------------------------------------------
// Ticket normalization
// ---------------------------------------------------------------------------

/// Atlassian Document Format (Jira Cloud's v3 rich text) → markdown, enough to read.
pub fn adf_to_markdown(node: &Value) -> String {
    fn inline(n: &Value, out: &mut String) {
        match n.get("type").and_then(Value::as_str).unwrap_or("") {
            "text" => {
                let t = n.get("text").and_then(Value::as_str).unwrap_or("");
                let marks: Vec<&str> = n
                    .get("marks")
                    .and_then(Value::as_array)
                    .map(|ms| {
                        ms.iter()
                            .filter_map(|m| m.get("type").and_then(Value::as_str))
                            .collect()
                    })
                    .unwrap_or_default();
                let href = n.get("marks").and_then(Value::as_array).and_then(|ms| {
                    ms.iter().find_map(|m| {
                        (m.get("type")?.as_str()? == "link")
                            .then(|| m.get("attrs")?.get("href")?.as_str())
                            .flatten()
                    })
                });
                let mut t = t.to_string();
                if marks.contains(&"code") {
                    t = format!("`{t}`");
                }
                if marks.contains(&"strong") {
                    t = format!("**{t}**");
                }
                if marks.contains(&"em") {
                    t = format!("*{t}*");
                }
                if let Some(h) = href {
                    t = format!("[{t}]({h})");
                }
                out.push_str(&t);
            }
            "hardBreak" => out.push_str("  \n"),
            "mention" | "emoji" | "status" | "date" => {
                let attrs = n.get("attrs");
                let text = attrs
                    .and_then(|a| a.get("text").or_else(|| a.get("shortName")))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                out.push_str(text);
            }
            "inlineCard" => {
                if let Some(u) = n
                    .get("attrs")
                    .and_then(|a| a.get("url"))
                    .and_then(Value::as_str)
                {
                    out.push_str(&format!("<{u}>"));
                }
            }
            _ => children(n, out, inline),
        }
    }
    fn children(n: &Value, out: &mut String, f: fn(&Value, &mut String)) {
        for c in n
            .get("content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            f(c, out);
        }
    }
    fn block(n: &Value, out: &mut String, indent: &str) {
        let ty = n.get("type").and_then(Value::as_str).unwrap_or("");
        match ty {
            "paragraph" => {
                out.push_str(indent);
                children(n, out, inline);
                out.push_str("\n\n");
            }
            "heading" => {
                let level = n
                    .get("attrs")
                    .and_then(|a| a.get("level"))
                    .and_then(Value::as_u64)
                    .unwrap_or(3)
                    .clamp(1, 6) as usize;
                out.push_str(&"#".repeat(level));
                out.push(' ');
                children(n, out, inline);
                out.push_str("\n\n");
            }
            "bulletList" | "orderedList" => {
                for (i, item) in n
                    .get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .enumerate()
                {
                    let marker = if ty == "bulletList" {
                        "- ".to_string()
                    } else {
                        format!("{}. ", i + 1)
                    };
                    let mut inner = String::new();
                    let deeper = format!("{indent}   ");
                    for c in item
                        .get("content")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                    {
                        block(c, &mut inner, &deeper);
                    }
                    let inner = inner.trim();
                    let inner = inner.trim_start_matches(deeper.as_str());
                    out.push_str(&format!("{indent}{marker}{inner}\n"));
                }
                out.push('\n');
            }
            "codeBlock" => {
                out.push_str("```\n");
                children(n, out, inline);
                out.push_str("\n```\n\n");
            }
            "blockquote" | "panel" => {
                let mut inner = String::new();
                children(n, &mut inner, |c, o| block(c, o, ""));
                for line in inner.trim().lines() {
                    out.push_str(&format!("> {line}\n"));
                }
                out.push('\n');
            }
            "rule" => out.push_str("---\n\n"),
            "table" => {
                for row in n
                    .get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let cells: Vec<String> = row
                        .get("content")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .map(|cell| {
                            let mut t = String::new();
                            children(cell, &mut t, |c, o| block(c, o, ""));
                            t.trim().replace('\n', " ")
                        })
                        .collect();
                    out.push_str(&format!("| {} |\n", cells.join(" | ")));
                }
                out.push('\n');
            }
            "doc" => children(n, out, |c, o| block(c, o, "")),
            _ => {
                children(n, out, |c, o| block(c, o, ""));
            }
        }
    }
    let mut out = String::new();
    block(node, &mut out, "");
    out.trim().to_string()
}

/// Jira rich text in whichever form it came (ADF object or a plain/wiki string) → HTML.
fn jira_text_html(v: Option<&Value>) -> Value {
    match v {
        Some(Value::String(t)) if !t.trim().is_empty() => Value::String(render_markdown(t, None)),
        Some(o @ Value::Object(_)) => {
            let md = adf_to_markdown(o);
            if md.is_empty() {
                Value::Null
            } else {
                Value::String(render_markdown(&md, None))
            }
        }
        _ => Value::Null,
    }
}

fn name_of(v: Option<&Value>) -> Value {
    v.and_then(|x| {
        x.get("displayName")
            .or_else(|| x.get("name"))
            .or_else(|| x.get("value"))
            .and_then(Value::as_str)
            .or_else(|| x.as_str())
    })
    .map(|n| json!(n))
    .unwrap_or(Value::Null)
}

/// A Jira CLI's answer → what the panel draws. Understands Jira's REST issue shape
/// (`{key, fields: {summary, status, …}}`, which `jira issue view --raw` and acli's
/// `--json` print), with fields also accepted at the top level; anything else comes
/// back as preformatted text.
pub fn normalize_ticket(key: &str, stdout: &str, browse: Option<&str>) -> Value {
    let url = browse.map(|b| b.replace("{key}", key));
    let parsed: Option<Value> = serde_json::from_str(stdout.trim()).ok();
    let Some(v) = parsed.filter(Value::is_object) else {
        return json!({ "key": key, "url": url, "text": clip(stdout, 20_000) });
    };
    let f = v.get("fields").unwrap_or(&v);
    let comments: Vec<Value> = f
        .get("comment")
        .and_then(|c| c.get("comments").or(Some(c)))
        .or_else(|| v.get("comments"))
        .and_then(Value::as_array)
        .map(|cs| {
            cs.iter()
                .map(|c| {
                    json!({
                        "author": name_of(c.get("author")),
                        "at": s(c, "created"),
                        "bodyHtml": jira_text_html(c.get("body")),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "key": v.get("key").and_then(Value::as_str).unwrap_or(key),
        "url": url,
        "summary": s(f, "summary"),
        "status": name_of(f.get("status")),
        "statusCategory": f.get("status")
            .and_then(|st| st.get("statusCategory"))
            .and_then(|c| c.get("key"))
            .cloned()
            .unwrap_or(Value::Null),
        "type": name_of(f.get("issuetype").or_else(|| f.get("type"))),
        "priority": name_of(f.get("priority")),
        "assignee": name_of(f.get("assignee")),
        "reporter": name_of(f.get("reporter")),
        "created": s(f, "created"),
        "updated": s(f, "updated"),
        "labels": f.get("labels").cloned().unwrap_or(json!([])),
        "descriptionHtml": jira_text_html(f.get("description")),
        "comments": comments,
    })
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

#[derive(Debug, Deserialize)]
pub(crate) struct PrQuery {
    url: String,
    #[serde(default)]
    light: Option<String>,
}

/// `GET /api/peek/pr?url=…[&light=1]`.
pub(crate) async fn pr_route(State(state): State<AppState>, Query(q): Query<PrQuery>) -> Response {
    let Some(cfg) = state.config.peek.clone() else {
        return err(
            StatusCode::SERVICE_UNAVAILABLE,
            "peek is off in this daemon",
        );
    };
    let Some(pr) = parse_pr_url(&q.url) else {
        return err(StatusCode::BAD_REQUEST, "not a GitHub pull request URL");
    };
    let light = q.light.as_deref().is_some_and(|l| l == "1" || l == "true");
    let key = format!("pr:{}:{light}", pr.url());
    if let Some(v) = state.peek.get(&key) {
        return Json(v).into_response();
    }
    let args: Vec<String> = vec![
        "pr".into(),
        "view".into(),
        pr.url(),
        "--json".into(),
        (if light { PR_LIGHT_FIELDS } else { PR_FIELDS }).into(),
    ];
    let gh = cfg.gh.clone();
    let res = tokio::task::spawn_blocking(move || run(&gh, &args)).await;
    let stdout = match res {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => return err(StatusCode::BAD_GATEWAY, e),
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let Ok(raw) = serde_json::from_str::<Value>(stdout.trim()) else {
        return err(StatusCode::BAD_GATEWAY, "gh's answer wasn't JSON");
    };
    let mut v = if light {
        normalize_pr_light(&raw)
    } else {
        normalize_pr(&raw, &pr)
    };
    v["fetchedAt"] = json!(chrono::Utc::now().to_rfc3339());
    state.peek.put(key, &v);
    // A full fetch answers a light question too.
    if !light {
        let mut l = normalize_pr_light(&raw);
        l["fetchedAt"] = v["fetchedAt"].clone();
        state.peek.put(format!("pr:{}:true", pr.url()), &l);
    }
    Json(v).into_response()
}

#[derive(Debug, Deserialize)]
pub(crate) struct TicketQuery {
    key: String,
}

/// `GET /api/peek/ticket?key=ABC-123`.
pub(crate) async fn ticket_route(
    State(state): State<AppState>,
    Query(q): Query<TicketQuery>,
) -> Response {
    let Some(cfg) = state.config.peek.clone() else {
        return err(
            StatusCode::SERVICE_UNAVAILABLE,
            "peek is off in this daemon",
        );
    };
    let key = q.key.trim().to_ascii_uppercase();
    if !valid_ticket_key(&key) {
        return err(StatusCode::BAD_REQUEST, "not a Jira issue key");
    }
    let jira = match cfg.config_file.as_deref().map(load_jira) {
        Some(Ok(Some(j))) => j,
        Some(Err(e)) => return err(StatusCode::INTERNAL_SERVER_ERROR, e),
        _ => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({
                    "error": "no Jira command configured",
                    "unconfigured": true,
                    "key": key,
                })),
            )
                .into_response()
        }
    };
    let cache_key = format!("ticket:{key}");
    if let Some(v) = state.peek.get(&cache_key) {
        return Json(v).into_response();
    }
    let argv: Vec<String> = jira
        .command
        .iter()
        .map(|a| a.replace("{key}", &key))
        .collect();
    let (program, args) = (argv[0].clone(), argv[1..].to_vec());
    let res = tokio::task::spawn_blocking(move || run(&program, &args)).await;
    let stdout = match res {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => return err(StatusCode::BAD_GATEWAY, e),
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let mut v = normalize_ticket(&key, &stdout, jira.browse.as_deref());
    v["fetchedAt"] = json!(chrono::Utc::now().to_rfc3339());
    state.peek.put(cache_key, &v);
    Json(v).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pr_urls_parse_and_rebuild() {
        let pr = parse_pr_url("https://github.com/acme/app/pull/56/files?w=1#diff").unwrap();
        assert_eq!(pr.url(), "https://github.com/acme/app/pull/56");
        assert!(parse_pr_url("https://github.com/acme/app/issues/56").is_none());
        assert!(parse_pr_url("https://gitlab.com/acme/app/pull/56").is_none());
        assert!(parse_pr_url("https://github.com/acme/app/pull/5x").is_none());
        assert!(parse_pr_url("https://github.com/-acme;rm/app/pull/5").is_none());
        assert!(parse_pr_url("https://github.com/acme/app/pull/0").is_none());
        assert!(parse_pr_url("https://github.com/acme/app/pull/+5").is_none());
    }

    #[test]
    fn ticket_keys() {
        assert!(valid_ticket_key("ABC-123"));
        assert!(valid_ticket_key("A1_B-9"));
        assert!(!valid_ticket_key("abc-123"));
        assert!(!valid_ticket_key("ABC-"));
        assert!(!valid_ticket_key("ABC-12;ls"));
        assert!(!valid_ticket_key("-1"));
    }

    #[test]
    fn raw_html_is_tamed() {
        let out = tame_html(
            r#"<!-- template --><details open onclick="x()"><summary>More</summary><img src="https://t/p.gif" alt="diagram"><script>alert(1)</script></details>"#,
        );
        assert_eq!(
            out,
            "<details><summary>More</summary>[diagram]alert(1)</details>"
        );
    }

    #[test]
    fn markdown_drops_unsafe_links_and_loads_no_images() {
        let html = render_markdown(
            "[x](javascript:alert(1)) [y](https://e.com/a) [z](docs/a.md) ![pic](https://e.com/p.png)\n\n<b onmouseover=\"x\">bold</b>",
            Some("https://github.com/o/r/blob/HEAD"),
        );
        assert!(!html.contains("javascript"), "{html}");
        assert!(html.contains(r#"href="https://e.com/a""#), "{html}");
        assert!(
            html.contains(r#"href="https://github.com/o/r/blob/HEAD/docs/a.md""#),
            "{html}"
        );
        assert!(!html.contains("<img"), "{html}");
        assert!(
            html.contains(r#"<a href="https://e.com/p.png">pic</a>"#),
            "{html}"
        );
        assert!(html.contains("<b>bold</b>"), "{html}");
        assert!(!html.contains("onmouseover"), "{html}");
    }

    #[test]
    fn check_outcomes() {
        assert_eq!(
            check_outcome(
                &json!({"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"})
            ),
            "pass"
        );
        assert_eq!(
            check_outcome(
                &json!({"__typename":"CheckRun","status":"COMPLETED","conclusion":"FAILURE"})
            ),
            "fail"
        );
        assert_eq!(
            check_outcome(&json!({"__typename":"CheckRun","status":"IN_PROGRESS","conclusion":""})),
            "pending"
        );
        assert_eq!(
            check_outcome(
                &json!({"__typename":"CheckRun","status":"COMPLETED","conclusion":"SKIPPED"})
            ),
            "skip"
        );
        assert_eq!(
            check_outcome(&json!({"__typename":"StatusContext","context":"ci","state":"PENDING"})),
            "pending"
        );
        assert_eq!(
            check_outcome(&json!({"__typename":"StatusContext","context":"ci","state":"ERROR"})),
            "fail"
        );
    }

    #[test]
    fn pr_normalizes_into_one_timeline() {
        let raw = json!({
            "number": 7, "title": "Fix it", "state": "OPEN", "isDraft": false,
            "url": "https://github.com/o/r/pull/7", "author": {"login": "rick"},
            "body": "Does the thing.", "reviewDecision": "APPROVED",
            "latestReviews": [{"author": {"login": "dana"}, "state": "APPROVED", "submittedAt": "2026-12-02T00:00:00Z"}],
            "reviews": [
                {"author": {"login": "dana"}, "state": "COMMENTED", "body": "", "submittedAt": "2026-12-01T00:00:00Z"},
                {"author": {"login": "dana"}, "state": "APPROVED", "body": "lgtm", "submittedAt": "2026-12-02T00:00:00Z"}
            ],
            "comments": [{"author": {"login": "rick"}, "body": "ping", "createdAt": "2026-11-30T00:00:00Z"}],
            "statusCheckRollup": [
                {"__typename": "CheckRun", "name": "test", "workflowName": "CI", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://github.com/o/r/actions/runs/1"},
                {"__typename": "CheckRun", "name": "lint", "workflowName": "CI", "status": "COMPLETED", "conclusion": "FAILURE", "detailsUrl": "javascript:x"}
            ],
            "files": [{"path": "a.rs", "additions": 3, "deletions": 1}],
            "labels": [{"name": "bug"}], "reviewRequests": [{"login": "lee"}],
        });
        let pr = parse_pr_url("https://github.com/o/r/pull/7").unwrap();
        let v = normalize_pr(&raw, &pr);
        assert_eq!(v["reviewDecision"], "APPROVED");
        assert_eq!(v["repo"], "o/r");
        assert_eq!(v["author"], "rick");
        let tl = v["timeline"].as_array().unwrap();
        assert_eq!(tl.len(), 2, "the empty COMMENTED review is dropped");
        assert_eq!(tl[0]["kind"], "comment");
        assert_eq!(tl[1]["state"], "APPROVED");
        assert_eq!(v["checks"]["fail"], 1);
        assert_eq!(v["checks"]["pass"], 1);
        assert_eq!(v["checks"]["items"][0]["name"], "CI / lint");
        assert_eq!(v["checks"]["items"][0]["url"], Value::Null);
        assert_eq!(v["reviewRequests"], json!(["lee"]));
        assert_eq!(v["latestReviews"][0]["author"], "dana");
    }

    #[test]
    fn adf_reads_as_markdown() {
        let doc = json!({"type": "doc", "content": [
            {"type": "heading", "attrs": {"level": 2}, "content": [{"type": "text", "text": "Goal"}]},
            {"type": "paragraph", "content": [
                {"type": "text", "text": "Ship "},
                {"type": "text", "text": "it", "marks": [{"type": "strong"}]},
                {"type": "text", "text": " now", "marks": [{"type": "link", "attrs": {"href": "https://e.com"}}]}
            ]},
            {"type": "bulletList", "content": [
                {"type": "listItem", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "one"}]}]},
                {"type": "listItem", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "two"}]}]}
            ]}
        ]});
        assert_eq!(
            adf_to_markdown(&doc),
            "## Goal\n\nShip **it**[ now](https://e.com)\n\n- one\n- two"
        );
    }

    #[test]
    fn tickets_normalize_rest_shape_or_fall_back_to_text() {
        let out = r#"{"key":"ABC-1","fields":{"summary":"Do it","status":{"name":"In Progress","statusCategory":{"key":"indeterminate"}},
            "assignee":{"displayName":"Rick"},"description":"plain *text*",
            "comment":{"comments":[{"author":{"displayName":"Dana"},"created":"2026-12-01","body":"ok"}]}}}"#;
        let v = normalize_ticket(
            "ABC-1",
            out,
            Some("https://acme.atlassian.net/browse/{key}"),
        );
        assert_eq!(v["summary"], "Do it");
        assert_eq!(v["status"], "In Progress");
        assert_eq!(v["statusCategory"], "indeterminate");
        assert_eq!(v["assignee"], "Rick");
        assert_eq!(v["url"], "https://acme.atlassian.net/browse/ABC-1");
        assert_eq!(v["comments"][0]["author"], "Dana");
        let t = normalize_ticket("ABC-1", "Summary: Do it\n", None);
        assert_eq!(t["text"], "Summary: Do it");
    }

    #[test]
    fn peek_json_loads() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("peek.json");
        assert_eq!(load_jira(&p), Ok(None));
        std::fs::write(
            &p,
            r#"{"jira":{"command":["jira","issue","view","{key}","--raw"]}}"#,
        )
        .unwrap();
        assert_eq!(load_jira(&p).unwrap().unwrap().command[3], "{key}");
        std::fs::write(&p, r#"{"jira":{"command":[]}}"#).unwrap();
        assert!(load_jira(&p).is_err());
    }
}
