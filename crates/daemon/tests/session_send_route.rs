//! `POST /api/session/{uuid}/send`: give a session a message, running or not.
//!
//! Never runs real claude: a fake `claude` first on PATH records its argv, then copies
//! what is typed into its terminal to `.claude-stdin` in its cwd.

mod helpers;

use std::path::Path;
use std::sync::Once;
use std::time::Duration;

use eigenform_daemon::{app, Config};

const JSON: (&str, &str) = ("content-type", "application/json");
const UUID: &str = "5e55a0e1-0000-4000-8000-000000000001";

static FAKE_CLAUDE: Once = Once::new();

fn fake_claude() {
    FAKE_CLAUDE.call_once(|| {
        let bin = std::env::temp_dir().join(format!("eigenform-fake-send-{}", std::process::id()));
        std::fs::create_dir_all(&bin).unwrap();
        let script = bin.join("claude");
        std::fs::write(
            &script,
            "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done > .claude-args\n\
             : > .claude-stdin\ntouch .claude-ran\nexec cat > .claude-stdin\n",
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

struct Fixture {
    base: String,
    work: tempfile::TempDir,
    _proj: tempfile::TempDir,
}

/// A daemon that knows one claude session, `UUID`, born in a real temp dir. `hook_port`
/// is only written into the spawned claude's settings, so any nonzero value gives each
/// spawn a turn-hook token the tests drive by hand.
async fn start() -> Fixture {
    fake_claude();
    let proj = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let cwd = work.path().canonicalize().unwrap();
    let cwd = cwd.to_str().unwrap();
    let pdir = proj.path().join(cwd.replace(['/', '.'], "-"));
    std::fs::create_dir_all(&pdir).unwrap();
    std::fs::write(
        pdir.join(format!("{UUID}.jsonl")),
        format!(
            "{{\"type\":\"user\",\"timestamp\":\"2026-06-06T10:00:00Z\",\"sessionId\":\"{UUID}\",\"cwd\":\"{cwd}\",\"message\":{{\"role\":\"user\"}}}}\n"
        ),
    )
    .unwrap();
    let cfg = Config {
        program: "sh".into(),
        projects_dir: Some(proj.path().to_path_buf()),
        hook_port: 1,
        ..Default::default()
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app(cfg)).await.unwrap();
    });
    Fixture {
        base: format!("http://{addr}"),
        work,
        _proj: proj,
    }
}

async fn send(base: &str, uuid: &str, prompt: &str) -> (u16, serde_json::Value) {
    let body = serde_json::json!({ "prompt": prompt }).to_string();
    let (status, text) =
        helpers::http_post(base, &format!("/api/session/{uuid}/send"), &[JSON], &body).await;
    (
        status,
        serde_json::from_str(&text).unwrap_or(serde_json::Value::Null),
    )
}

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

/// The turn-hook token in the `--settings` the daemon gave the spawned claude.
fn hook_token(args: &[String]) -> String {
    let settings = &args[args.iter().position(|a| a == "--settings").unwrap() + 1];
    let tail = settings.split("/api/hooks/turn/").nth(1).unwrap();
    tail.chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect()
}

async fn hook(base: &str, token: &str, event: &str) {
    let body = serde_json::json!({ "hook_event_name": event }).to_string();
    let (status, _) =
        helpers::http_post(base, &format!("/api/hooks/turn/{token}"), &[JSON], &body).await;
    assert_eq!(status, 200);
}

async fn typed(dir: &Path, expect: &str) -> String {
    for _ in 0..60 {
        let text = std::fs::read_to_string(dir.join(".claude-stdin")).unwrap_or_default();
        if text.contains(expect) {
            return text;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    std::fs::read_to_string(dir.join(".claude-stdin")).unwrap_or_default()
}

#[tokio::test]
async fn a_session_nothing_runs_is_resumed_with_the_prompt() {
    let f = start().await;
    let (status, body) = send(&f.base, UUID, "--new commits at abc").await;
    assert_eq!(status, 201, "{body}");
    let args = recorded_args(f.work.path()).await;
    assert_eq!(&args[..2], &["--resume".to_string(), UUID.to_string()]);
    assert_eq!(
        &args[args.len() - 2..],
        &["--".to_string(), "--new commits at abc".to_string()]
    );
}

#[tokio::test]
async fn a_running_session_gets_the_message_when_its_turn_ends() {
    let f = start().await;
    assert_eq!(send(&f.base, UUID, "first").await.0, 201);
    let token = hook_token(&recorded_args(f.work.path()).await);
    hook(&f.base, &token, "UserPromptSubmit").await;

    let (status, body) = send(&f.base, UUID, "back for review\nat def").await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["delivered"], false);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(typed(f.work.path(), "never").await, "", "typed mid-turn");

    hook(&f.base, &token, "Stop").await;
    assert!(typed(f.work.path(), "back for review at def")
        .await
        .contains("back for review at def"));
}

#[tokio::test]
async fn an_idle_running_session_gets_the_message_now() {
    let f = start().await;
    assert_eq!(send(&f.base, UUID, "first").await.0, 201);
    let token = hook_token(&recorded_args(f.work.path()).await);
    hook(&f.base, &token, "UserPromptSubmit").await;
    hook(&f.base, &token, "Stop").await;

    let (status, body) = send(&f.base, UUID, "again").await;
    assert_eq!(
        (status, body["delivered"].clone()),
        (202, serde_json::json!(true))
    );
    assert!(typed(f.work.path(), "again").await.contains("again"));
}

#[tokio::test]
async fn a_turn_ended_with_esc_counts_as_over() {
    let f = start().await;
    assert_eq!(send(&f.base, UUID, "first").await.0, 201);
    let token = hook_token(&recorded_args(f.work.path()).await);
    // An Esc fires no `Stop`; the transcript's last user entry is the interrupt marker.
    let transcript = f.work.path().join("t.jsonl");
    std::fs::write(
        &transcript,
        "{\"type\":\"user\",\"message\":{\"content\":\"[Request interrupted by user]\"}}\n",
    )
    .unwrap();
    let body = serde_json::json!({
        "hook_event_name": "UserPromptSubmit",
        "transcript_path": transcript,
    })
    .to_string();
    let (status, _) =
        helpers::http_post(&f.base, &format!("/api/hooks/turn/{token}"), &[JSON], &body).await;
    assert_eq!(status, 200);

    let (status, body) = send(&f.base, UUID, "after esc").await;
    assert_eq!(
        (status, body["delivered"].clone()),
        (202, serde_json::json!(true))
    );
    assert!(typed(f.work.path(), "after esc")
        .await
        .contains("after esc"));
}

#[tokio::test]
async fn refuses_what_it_cannot_send() {
    let f = start().await;
    let unknown = "5e55a0e1-0000-4000-8000-0000000000ff";
    assert_eq!(send(&f.base, unknown, "hi").await.0, 404);
    assert_eq!(send(&f.base, "5e55a0e1", "hi").await.0, 400);
    assert_eq!(send(&f.base, UUID, "  ").await.0, 400);
    let (status, _) = helpers::http_post(
        &f.base,
        &format!("/api/session/{UUID}/send"),
        &[],
        "{\"prompt\":\"hi\"}",
    )
    .await;
    assert_eq!(status, 415);
    assert!(!f.work.path().join(".claude-ran").exists());
}
