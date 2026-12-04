//! `POST /api/tabs/suggest` against a stand-in for `claude -p`: the daemon passes the
//! schema, the skill and the tabs, maps the model's handles back to tab ids, and says
//! why when the run fails. Nothing here spawns claude.

mod helpers;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use serde_json::{json, Value};

use eigenform_daemon::suggest::SuggestConfig;
use eigenform_daemon::{app, Config};

const JSON: (&str, &str) = ("content-type", "application/json");

/// A script standing in for claude: saves its args and stdin, prints `stdout`.
fn stand_in(dir: &Path, stdout: &str) -> String {
    let path = dir.join("claude");
    let out = dir.join("out.json");
    std::fs::write(&out, stdout).unwrap();
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{d}/args'\ncat > '{d}/stdin'\ncat '{o}'\n",
            d = dir.display(),
            o = out.display()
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

fn request() -> String {
    json!({
        "guidance": "focus on app",
        "tabs": [
            { "id": "pty-1", "title": "notes", "cwd": "/w/notes" },
            { "id": "pty-2", "title": "login fix", "cwd": "/w/app", "facets": ["repo:me/app"] },
            { "id": "pty-3", "title": "scratch" }
        ]
    })
    .to_string()
}

#[tokio::test]
async fn groups_come_back_as_tab_ids_and_the_run_gets_skill_schema_and_tabs() {
    let dir = tempfile::tempdir().unwrap();
    let answer = json!({ "is_error": false, "structured_output": {
        "groups": [ { "name": "app", "tabs": ["t2"] }, { "name": "rest", "tabs": ["t1"] } ],
        "note": "app first"
    }});
    let skill = dir.path().join("group-tabs.md");
    std::fs::write(&skill, "---\nmodel: haiku\n---\nMY SKILL").unwrap();
    let base = daemon(Config {
        program: "sh".into(),
        suggest: Some(SuggestConfig::new(
            stand_in(dir.path(), &answer.to_string()),
            Some(skill),
        )),
        ..Default::default()
    })
    .await;
    let (status, body) = helpers::http_post(&base, "/api/tabs/suggest", &[JSON], &request()).await;
    assert_eq!(status, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(
        v,
        json!({ "groups": [
            { "name": "app", "ids": ["pty-2"] },
            { "name": "rest", "ids": ["pty-1"] },
            { "name": "Not placed", "ids": ["pty-3"] }
        ], "note": "app first" })
    );
    let args = std::fs::read_to_string(dir.path().join("args")).unwrap();
    let args: Vec<&str> = args.lines().collect();
    assert!(args.contains(&"-p") && args.contains(&"--json-schema"));
    assert!(
        args.contains(&"MY SKILL"),
        "the operator's skill replaces the built-in"
    );
    let m = args.iter().position(|a| *a == "--model").unwrap();
    assert_eq!(args[m + 1], "haiku");
    let stdin = std::fs::read_to_string(dir.path().join("stdin")).unwrap();
    assert!(stdin.starts_with("Operator's guidance: focus on app"));
    assert!(stdin.contains(r#""h":"t3""#) && !stdin.contains("pty-"));
}

#[tokio::test]
async fn a_failed_run_says_why() {
    let dir = tempfile::tempdir().unwrap();
    let answer = json!({ "is_error": true, "result": "Not logged in" });
    let base = daemon(Config {
        program: "sh".into(),
        suggest: Some(SuggestConfig::new(
            stand_in(dir.path(), &answer.to_string()),
            None,
        )),
        ..Default::default()
    })
    .await;
    let (status, body) = helpers::http_post(&base, "/api/tabs/suggest", &[JSON], &request()).await;
    assert_eq!(status, 502);
    assert!(body.contains("Not logged in"), "{body}");
}

#[tokio::test]
async fn off_unless_configured() {
    let base = daemon(Config {
        program: "sh".into(),
        ..Default::default()
    })
    .await;
    let (status, _) = helpers::http_post(&base, "/api/tabs/suggest", &[JSON], &request()).await;
    assert_eq!(status, 503);
}
