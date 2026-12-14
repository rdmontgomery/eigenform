//! A session eigenform named gets an AI title from the daemon, since Claude Code won't
//! title it: a turn hook runs a stand-in for `claude -p`, and the forest row shows the
//! title it stored. Nothing here spawns claude.

mod helpers;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::Duration;

use serde_json::json;

use eigenform_daemon::titles::TitleConfig;
use eigenform_daemon::{app, Config};

const JSON: (&str, &str) = ("content-type", "application/json");
const UUID: &str = "45449623-937d-4361-a8b5-0614c90a8d12";

/// A script standing in for claude: saves its args and stdin, answers with a title.
fn stand_in(dir: &Path) -> String {
    let path = dir.join("claude");
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{d}/args'\ncat > '{d}/stdin'\n\
             echo '{{\"is_error\":false,\"structured_output\":{{\"title\":\"Fix the login redirect.\"}}}}'\n",
            d = dir.display()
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

#[tokio::test]
async fn a_named_session_gets_a_title_from_its_first_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let projects = dir.path().join("projects");
    let pdir = projects.join("-w-app");
    std::fs::create_dir_all(&pdir).unwrap();
    let transcript = pdir.join(format!("{UUID}.jsonl"));
    let rows = [
        json!({"type":"custom-title","customTitle":"app-4544","sessionId":UUID}),
        json!({"type":"user","cwd":"/w/app","sessionId":UUID,"timestamp":"2026-12-14T10:00:00Z",
               "message":{"role":"user","content":"Fix the login redirect after SSO"}}),
    ];
    let text: String = rows.iter().map(|r| format!("{r}\n")).collect();
    std::fs::write(&transcript, text).unwrap();
    let state = dir.path().join("state");
    let sessions = dir.path().join("sessions");
    std::fs::create_dir_all(&sessions).unwrap();

    let base = daemon(Config {
        projects_dir: Some(projects),
        sessions_dir: Some(sessions),
        state_dir: Some(state.clone()),
        titles: Some(TitleConfig {
            program: stand_in(&bin),
        }),
        ..Default::default()
    })
    .await;

    let hook = json!({
        "hook_event_name": "UserPromptSubmit",
        "session_id": UUID,
        "transcript_path": transcript,
        "prompt": "Fix the login redirect after SSO",
    });
    let (status, _) = helpers::http_post(
        &base,
        "/api/hooks/turn/no-such-token",
        &[JSON],
        &hook.to_string(),
    )
    .await;
    assert_eq!(status, 200);

    let stored = state.join("titles").join(format!("{UUID}.txt"));
    for _ in 0..100 {
        if stored.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        std::fs::read_to_string(&stored).unwrap().trim(),
        "Fix the login redirect"
    );
    let args = std::fs::read_to_string(bin.join("args")).unwrap();
    assert!(args.contains("haiku\n"), "{args}");
    assert!(args.contains("--no-session-persistence\n"), "{args}");
    assert_eq!(
        std::fs::read_to_string(bin.join("stdin")).unwrap(),
        "Fix the login redirect after SSO"
    );

    // The forest row takes it as the session's title, since there's no ai-title.
    let forest: serde_json::Value =
        serde_json::from_str(&helpers::http_get(&base, "/api/forest").await).unwrap();
    let rows = forest.as_array().cloned().unwrap_or_default();
    let row = rows
        .iter()
        .find(|r| r["uuid"] == UUID)
        .unwrap_or_else(|| panic!("no forest row for the session: {forest}"));
    assert_eq!(row["title"], "Fix the login redirect");
    assert_eq!(row["peer"], "app-4544");

    // A second hook doesn't run the model again.
    std::fs::remove_file(bin.join("args")).unwrap();
    helpers::http_post(
        &base,
        "/api/hooks/turn/no-such-token",
        &[JSON],
        &hook.to_string(),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!bin.join("args").exists());
}
