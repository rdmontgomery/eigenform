//! `POST /api/pty`: start a fresh claude session with no browser attached.
//!
//! Never runs real claude: every test puts a fake `claude` (an `sh` script that records
//! its argv into its cwd, then sleeps) first on PATH before any daemon starts.

mod helpers;

use std::path::Path;
use std::sync::Once;
use std::time::Duration;

use futures_util::StreamExt;
use tokio_tungstenite::tungstenite::Message;

use eigenform_daemon::{app, Config};

const JSON: (&str, &str) = ("content-type", "application/json");

static FAKE_CLAUDE: Once = Once::new();

/// Put the fake `claude` first on PATH. Every test calls this first, so the one PATH
/// write happens before any test thread reads the environment.
fn fake_claude() {
    FAKE_CLAUDE.call_once(|| {
        let bin =
            std::env::temp_dir().join(format!("eigenform-fake-claude-{}", std::process::id()));
        std::fs::create_dir_all(&bin).unwrap();
        let script = bin.join("claude");
        std::fs::write(
            &script,
            "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done > .claude-args\n\
             touch .claude-ran\n\
             if [ -e .trust-screen ]; then\n\
             printf 'Do you trust this folder?\\n\\n \\342\\235\\257 1. Yes, I trust this folder\\n   2. No, exit\\n'\n\
             read answer && touch .trust-answered\nfi\n\
             exec sleep 60\n",
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = std::env::var_os("PATH").unwrap_or_default();
        let mut dirs = vec![bin];
        dirs.extend(std::env::split_paths(&path));
        std::env::set_var("PATH", std::env::join_paths(dirs).unwrap());
    });
}

async fn serve(cfg: Config) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app(cfg)).await.unwrap();
    });
    format!("http://{addr}")
}

/// A daemon with a projects dir (so `new` means claude). Returns `(base, projects)`.
async fn start() -> (String, tempfile::TempDir) {
    fake_claude();
    let projects = tempfile::tempdir().unwrap();
    let base = serve(Config {
        program: "sh".into(),
        projects_dir: Some(projects.path().to_path_buf()),
        ..Default::default()
    })
    .await;
    (base, projects)
}

async fn create(base: &str, body: &serde_json::Value) -> (u16, String) {
    helpers::http_post(base, "/api/pty", &[JSON], &body.to_string()).await
}

async fn roster(base: &str) -> Vec<serde_json::Value> {
    serde_json::from_str(&helpers::http_get(base, "/api/pty").await).unwrap()
}

/// Check that a fresh claude was given its own id and the address made from it, ahead
/// of everything else; return what follows.
fn pinned(args: &[String], cwd: &Path) -> Vec<String> {
    assert_eq!(
        args.first().map(String::as_str),
        Some("--session-id"),
        "{args:?}"
    );
    assert_eq!(args.get(2).map(String::as_str), Some("--name"), "{args:?}");
    assert_eq!(args[3], eigenform_forest::peer_address(cwd, &args[1]));
    args[4..].to_vec()
}

/// The argv the fake claude recorded in `dir`, once it has run.
async fn recorded_args(dir: &Path) -> Vec<String> {
    for _ in 0..100 {
        if dir.join(".claude-ran").exists() {
            let text = std::fs::read_to_string(dir.join(".claude-args")).unwrap();
            return text.lines().map(str::to_string).collect();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("fake claude never ran in {}", dir.display());
}

#[tokio::test]
async fn spawns_claude_headless_with_the_prompt_and_lists_it() {
    let (base, projects) = start().await;
    let work = tempfile::tempdir().unwrap();
    let cwd = work.path().to_str().unwrap().to_string();

    // A prompt that looks like a flag must still arrive as the message.
    let (status, body) = create(
        &base,
        &serde_json::json!({ "new": cwd, "prompt": "--fix the flaky test" }),
    )
    .await;
    assert_eq!(status, 201, "{body}");
    let created: serde_json::Value = serde_json::from_str(&body).unwrap();
    let id = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["cwd"], cwd.as_str());

    assert_eq!(
        pinned(&recorded_args(work.path()).await, work.path()),
        vec!["--".to_string(), "--fix the flaky test".to_string()]
    );

    // No browser, yet it's on the roster the rail polls.
    let row = roster(&base)
        .await
        .into_iter()
        .find(|r| r["id"] == id.as_str())
        .expect("headless pty is listed");
    assert_eq!(row["cwd"], cwd.as_str());

    // The watcher adopts the transcript of the id claude was launched with.
    let adopted = adopt(&base, projects.path(), &cwd, &id).await;
    assert_eq!(adopted, recorded_args(work.path()).await[1]);

    // A browser can open it like any other live pty.
    let host = base.strip_prefix("http://").unwrap();
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{host}/pty?attach={id}"))
        .await
        .unwrap();
    let hello = loop {
        match tokio::time::timeout(Duration::from_secs(5), ws.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                break serde_json::from_str::<serde_json::Value>(&t).unwrap()
            }
            Ok(Some(Ok(_))) => continue,
            other => panic!("no hello: {other:?}"),
        }
    };
    assert_eq!(hello["type"], "pty");
    assert_eq!(hello["id"], id.as_str());
    ws.close(None).await.ok();

    assert_eq!(
        helpers::http_delete(&base, &format!("/api/pty/{id}")).await,
        204
    );
}

#[tokio::test]
async fn no_prompt_starts_a_bare_session_and_create_makes_the_dir() {
    let (base, _projects) = start().await;
    let root = tempfile::tempdir().unwrap();
    let fresh = root.path().join("brand-new");

    // Missing dir without `create`: refused, nothing made or spawned.
    let before = roster(&base).await.len();
    let (status, _) = create(&base, &serde_json::json!({ "new": fresh })).await;
    assert_eq!(status, 404);
    assert!(!fresh.exists());
    assert_eq!(roster(&base).await.len(), before);

    // With `create`, and a blank prompt: the dir appears and claude gets no message.
    let (status, body) = create(
        &base,
        &serde_json::json!({ "new": fresh, "prompt": "  ", "create": true }),
    )
    .await;
    assert_eq!(status, 201, "{body}");
    assert!(fresh.is_dir());
    assert!(pinned(&recorded_args(&fresh).await, &fresh).is_empty());

    let id = serde_json::from_str::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        helpers::http_delete(&base, &format!("/api/pty/{id}")).await,
        204
    );
}

#[tokio::test]
async fn refuses_bad_requests_without_spawning() {
    let (base, _projects) = start().await;
    let work = tempfile::tempdir().unwrap();
    let ok_body = serde_json::json!({ "new": work.path() }).to_string();

    // Not JSON-typed: a cross-origin form post can't trigger a spawn.
    let (status, _) = helpers::http_post(&base, "/api/pty", &[], &ok_body).await;
    assert_eq!(status, 415);
    // A browser page from elsewhere.
    let (status, _) = helpers::http_post(
        &base,
        "/api/pty",
        &[JSON, ("origin", "https://evil.example")],
        &ok_body,
    )
    .await;
    assert_eq!(status, 403);
    // Junk, and a body without `new`.
    let (status, _) = helpers::http_post(&base, "/api/pty", &[JSON], "nope").await;
    assert_eq!(status, 400);
    let (status, _) = create(&base, &serde_json::json!({ "prompt": "hi" })).await;
    assert_eq!(status, 400);
    // A parent that isn't a session uuid.
    let (status, body) = create(
        &base,
        &serde_json::json!({ "new": work.path(), "parent": "not-a-uuid" }),
    )
    .await;
    assert_eq!(status, 400, "{body}");

    assert!(roster(&base).await.is_empty());
    assert!(!work.path().join(".claude-args").exists());

    // No projects dir: the daemon can't run claude, and must not hand back a shell.
    let bare = serve(Config {
        program: "sh".into(),
        ..Default::default()
    })
    .await;
    let (status, _) = helpers::http_post(&bare, "/api/pty", &[JSON], &ok_body).await;
    assert_eq!(status, 503);
    assert!(roster(&bare).await.is_empty());
}

/// Write the transcript of the session claude was launched as into `cwd`'s project dir,
/// after a neighbour's, and wait for pty `id` to adopt it; its uuid.
async fn adopt(base: &str, projects: &Path, cwd: &str, id: &str) -> String {
    let born = recorded_args(Path::new(cwd)).await[1].clone();
    let escaped: String = cwd
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let pdir = projects.join(escaped);
    std::fs::create_dir_all(&pdir).unwrap();
    // Another session born in the same dir meanwhile must not be taken for this one.
    std::fs::write(
        pdir.join("abcd0000-0000-4000-8000-000000000000.jsonl"),
        "{}\n",
    )
    .unwrap();
    for _ in 0..20 {
        std::fs::write(pdir.join(format!("{born}.jsonl")), "{}\n").unwrap();
        tokio::time::sleep(Duration::from_millis(250)).await;
        if let Some(u) = roster(base)
            .await
            .into_iter()
            .find(|r| r["id"] == id)
            .and_then(|r| r["uuid"].as_str().map(str::to_string))
        {
            return u;
        }
    }
    panic!("pty {id} never adopted a uuid");
}

#[tokio::test]
async fn a_parent_is_recorded_as_lineage_once_the_child_has_a_uuid() {
    fake_claude();
    let projects = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let base = serve(Config {
        program: "sh".into(),
        projects_dir: Some(projects.path().to_path_buf()),
        state_dir: Some(state.path().to_path_buf()),
        ..Default::default()
    })
    .await;
    let work = tempfile::tempdir().unwrap();
    let cwd = work.path().to_str().unwrap().to_string();
    let parent = "0000AAAA-0000-4000-8000-000000000001";

    let (status, body) = create(&base, &serde_json::json!({ "new": cwd, "parent": parent })).await;
    assert_eq!(status, 201, "{body}");
    let id = serde_json::from_str::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let child = adopt(&base, projects.path(), &cwd, &id).await;

    // Listing the roster settled it; the link survives in the state dir.
    let links: Vec<serde_json::Value> =
        serde_json::from_slice(&std::fs::read(state.path().join("lineage.json")).unwrap()).unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(links[0]["child"], child.as_str());
    assert_eq!(links[0]["parent"], parent.to_ascii_lowercase().as_str());

    assert_eq!(
        helpers::http_delete(&base, &format!("/api/pty/{id}")).await,
        204
    );
}

/// A daemon whose `trust.json` lists `root`. Returns `(base, projects, config dir)`.
async fn start_trusting(root: &Path) -> (String, tempfile::TempDir, tempfile::TempDir) {
    fake_claude();
    let projects = tempfile::tempdir().unwrap();
    let conf = tempfile::tempdir().unwrap();
    let trust_file = conf.path().join("trust.json");
    std::fs::write(
        &trust_file,
        serde_json::json!({ "roots": [root.display().to_string()] }).to_string(),
    )
    .unwrap();
    let base = serve(Config {
        program: "sh".into(),
        projects_dir: Some(projects.path().to_path_buf()),
        trust_file: Some(trust_file),
        ..Default::default()
    })
    .await;
    (base, projects, conf)
}

async fn appears(path: &Path, within: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + within;
    while tokio::time::Instant::now() < deadline {
        if path.exists() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    path.exists()
}

#[tokio::test]
async fn a_launch_under_a_trust_root_gets_its_trust_question_answered() {
    let root = tempfile::tempdir().unwrap();
    let (base, _projects, _conf) = start_trusting(root.path()).await;
    let cwd = root.path().join("app/feat-x");
    std::fs::create_dir_all(&cwd).unwrap();
    std::fs::write(cwd.join(".trust-screen"), "").unwrap();

    let (status, _) = create(
        &base,
        &serde_json::json!({ "new": cwd.display().to_string() }),
    )
    .await;
    assert_eq!(status, 201);
    assert!(
        appears(&cwd.join(".trust-answered"), Duration::from_secs(10)).await,
        "the trust question under a trust root should be answered"
    );
}

#[tokio::test]
async fn a_launch_outside_every_trust_root_is_left_to_the_user() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let (base, _projects, _conf) = start_trusting(root.path()).await;
    std::fs::write(outside.path().join(".trust-screen"), "").unwrap();

    let (status, _) = create(
        &base,
        &serde_json::json!({ "new": outside.path().display().to_string() }),
    )
    .await;
    assert_eq!(status, 201);
    assert!(appears(&outside.path().join(".claude-ran"), Duration::from_secs(10)).await);
    assert!(
        !appears(
            &outside.path().join(".trust-answered"),
            Duration::from_secs(2)
        )
        .await,
        "a folder outside the roots must keep its trust question for the user"
    );
}

#[tokio::test]
async fn the_roster_names_each_ptys_repository() {
    let (base, _projects) = start().await;
    let repo = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(repo.path().join(".git")).unwrap();
    let cwd = repo.path().join("sub");
    std::fs::create_dir_all(&cwd).unwrap();

    let (status, body) = create(
        &base,
        &serde_json::json!({ "new": cwd.display().to_string() }),
    )
    .await;
    assert_eq!(status, 201, "{body}");
    let id = serde_json::from_str::<serde_json::Value>(&body).unwrap()["id"].clone();
    let row = roster(&base)
        .await
        .into_iter()
        .find(|r| r["id"] == id)
        .expect("the new pty is listed");
    assert_eq!(row["repo"], repo.path().display().to_string());
}
