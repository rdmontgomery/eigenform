//! `/api/peek/pr` and `/api/peek/ticket` against stand-ins for `gh` and a Jira CLI: the
//! daemon rebuilds the PR URL before it reaches the command line, normalizes what comes
//! back, says why a run failed, and runs no Jira command until one is configured.

mod helpers;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use serde_json::{json, Value};

use eigenform_daemon::peek::PeekConfig;
use eigenform_daemon::{app, Config};
use helpers::http_get_full;

/// A script that saves its args and prints `stdout` (exit `code`).
fn stand_in(dir: &Path, name: &str, stdout: &str, code: i32) -> String {
    let path = dir.join(name);
    let out = dir.join(format!("{name}.out"));
    std::fs::write(&out, stdout).unwrap();
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{d}/{name}.args'\ncat '{o}'\n[ {code} -eq 0 ] || echo 'boom: not logged in' >&2\nexit {code}\n",
            d = dir.display(),
            o = out.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path.display().to_string()
}

async fn daemon(cfg: Config) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app(cfg)).await.unwrap() });
    format!("http://{addr}")
}

fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[tokio::test]
async fn a_pr_comes_back_normalized_from_a_canonical_gh_call() {
    let dir = tempfile::tempdir().unwrap();
    let raw = json!({
        "number": 56, "title": "Make it go", "state": "OPEN", "isDraft": false,
        "url": "https://github.com/acme/app/pull/56", "author": {"login": "rick"},
        "body": "<!-- template -->Fixes **it**", "reviewDecision": "APPROVED",
        "latestReviews": [{"author": {"login": "dana"}, "state": "APPROVED", "submittedAt": "2026-12-02T00:00:00Z"}],
        "reviews": [], "comments": [], "statusCheckRollup": [], "files": [],
    });
    let gh = stand_in(dir.path(), "gh", &raw.to_string(), 0);
    let base = daemon(Config {
        peek: Some(PeekConfig {
            gh,
            config_file: None,
        }),
        ..Default::default()
    })
    .await;

    let url = "https://github.com/acme/app/pull/56/files?diff=split";
    let (status, _, body) = http_get_full(&base, &format!("/api/peek/pr?url={}", enc(url))).await;
    assert_eq!(status, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["title"], "Make it go");
    assert_eq!(v["reviewDecision"], "APPROVED");
    assert_eq!(v["repo"], "acme/app");
    assert_eq!(
        v["bodyHtml"].as_str().unwrap().trim(),
        "<p>Fixes <strong>it</strong></p>"
    );
    let args = std::fs::read_to_string(dir.path().join("gh.args")).unwrap();
    let args: Vec<&str> = args.lines().collect();
    assert_eq!(
        &args[..3],
        &["pr", "view", "https://github.com/acme/app/pull/56"]
    );
    assert_eq!(args[3], "--json");
}

#[tokio::test]
async fn a_bad_url_never_runs_gh_and_a_failed_run_says_why() {
    let dir = tempfile::tempdir().unwrap();
    let gh = stand_in(dir.path(), "gh", "", 1);
    let base = daemon(Config {
        peek: Some(PeekConfig {
            gh,
            config_file: None,
        }),
        ..Default::default()
    })
    .await;

    let (status, _, _) = http_get_full(
        &base,
        &format!("/api/peek/pr?url={}", enc("https://evil.com/a/b/pull/1")),
    )
    .await;
    assert_eq!(status, 400);
    assert!(!dir.path().join("gh.args").exists());

    let (status, _, body) = http_get_full(
        &base,
        &format!("/api/peek/pr?url={}", enc("https://github.com/a/b/pull/1")),
    )
    .await;
    assert_eq!(status, 502);
    assert!(body.contains("not logged in"), "{body}");
}

#[tokio::test]
async fn tickets_need_a_configured_command() {
    let dir = tempfile::tempdir().unwrap();
    let cfg_file = dir.path().join("peek.json");
    let base = daemon(Config {
        peek: Some(PeekConfig {
            gh: "gh".into(),
            config_file: Some(cfg_file.clone()),
        }),
        ..Default::default()
    })
    .await;

    let (status, _, body) = http_get_full(&base, "/api/peek/ticket?key=ABC-12").await;
    assert_eq!(status, 404);
    assert!(body.contains("\"unconfigured\":true"), "{body}");

    let (status, _, _) = http_get_full(&base, "/api/peek/ticket?key=ABC-12;rm").await;
    assert_eq!(status, 400);

    let jira = stand_in(
        dir.path(),
        "jira",
        r#"{"key":"ABC-12","fields":{"summary":"Ship it","status":{"name":"Done"}}}"#,
        0,
    );
    std::fs::write(
        &cfg_file,
        json!({"jira": {"command": [jira, "issue", "view", "{key}", "--raw"],
                        "browse": "https://acme.atlassian.net/browse/{key}"}})
        .to_string(),
    )
    .unwrap();
    let (status, _, body) = http_get_full(&base, "/api/peek/ticket?key=abc-12").await;
    assert_eq!(status, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["summary"], "Ship it");
    assert_eq!(v["status"], "Done");
    assert_eq!(v["url"], "https://acme.atlassian.net/browse/ABC-12");
    let args = std::fs::read_to_string(dir.path().join("jira.args")).unwrap();
    assert_eq!(
        args.lines().collect::<Vec<_>>(),
        ["issue", "view", "ABC-12", "--raw"]
    );
}

#[tokio::test]
async fn peek_is_off_without_config() {
    let base = daemon(Config::default()).await;
    let (status, _, _) = http_get_full(&base, "/api/peek/ticket?key=ABC-1").await;
    assert_eq!(status, 503);
}
