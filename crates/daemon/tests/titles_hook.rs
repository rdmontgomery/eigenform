//! A session eigenform named gets its AI title from the daemon, since Claude Code won't
//! title it, and the title is checked again as the session moves on. Turn hooks run a
//! stand-in for `claude -p`; nothing here spawns claude.

mod helpers;

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

use eigenform_daemon::titles::{TitleConfig, RETITLE_EVERY};
use eigenform_daemon::{app, Config};

const JSON: (&str, &str) = ("content-type", "application/json");

/// A script standing in for claude: saves its args and stdin, prints `answer` as its
/// structured output.
fn stand_in(dir: &Path, answer: &Value) -> String {
    let path = dir.join("claude");
    let out = dir.join("out.json");
    std::fs::write(
        &out,
        json!({ "is_error": false, "structured_output": answer }).to_string(),
    )
    .unwrap();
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

struct Rig {
    _dir: tempfile::TempDir,
    uuid: String,
    bin: PathBuf,
    state: PathBuf,
    transcript: PathBuf,
    base: String,
}

/// A daemon whose titling model answers `answer`, and a named session whose transcript
/// holds `prompts`.
/// Each test has its own session: the daemon runs one title job per session at a time,
/// across the whole process.
async fn rig(uuid: &str, answer: Value, prompts: &[&str]) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let projects = dir.path().join("projects");
    let pdir = projects.join("-w-app");
    std::fs::create_dir_all(&pdir).unwrap();
    let transcript = pdir.join(format!("{uuid}.jsonl"));
    let mut text = format!(
        "{}\n",
        json!({"type":"custom-title","customTitle":"app-454496","sessionId":uuid})
    );
    for p in prompts {
        text.push_str(&format!(
            "{}\n",
            json!({"type":"user","cwd":"/w/app","sessionId":uuid,
                   "timestamp":"2026-12-14T10:00:00Z","message":{"role":"user","content":p}})
        ));
    }
    std::fs::write(&transcript, text).unwrap();
    let state = dir.path().join("state");
    let sessions = dir.path().join("sessions");
    std::fs::create_dir_all(&sessions).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let cfg = Config {
        projects_dir: Some(projects),
        sessions_dir: Some(sessions),
        state_dir: Some(state.clone()),
        titles: Some(TitleConfig {
            program: stand_in(&bin, &answer),
        }),
        ..Default::default()
    };
    tokio::spawn(async move { axum::serve(listener, app(cfg)).await.unwrap() });
    Rig {
        _dir: dir,
        uuid: uuid.to_string(),
        bin,
        state,
        transcript,
        base: format!("http://{addr}"),
    }
}

impl Rig {
    async fn hook(&self, event: &str, extra: Value) {
        let mut body = json!({
            "hook_event_name": event,
            "session_id": self.uuid,
            "transcript_path": self.transcript,
        });
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let (status, _) = helpers::http_post(
            &self.base,
            "/api/hooks/turn/no-such-token",
            &[JSON],
            &body.to_string(),
        )
        .await;
        assert_eq!(status, 200);
    }

    fn stored(&self) -> Option<String> {
        let text = std::fs::read_to_string(
            self.state
                .join("titles")
                .join(format!("{}.json", self.uuid)),
        )
        .ok()?;
        serde_json::from_str::<Value>(&text).ok()?["title"]
            .as_str()
            .map(str::to_string)
    }

    fn prompts(&self) -> Option<u64> {
        let text = std::fs::read_to_string(
            self.state
                .join("titles")
                .join(format!("{}.json", self.uuid)),
        )
        .ok()?;
        serde_json::from_str::<Value>(&text).ok()?["prompts"].as_u64()
    }

    /// Poll until `done` holds; whether it did within five seconds.
    async fn until(&self, done: impl Fn(&Rig) -> bool) -> bool {
        for _ in 0..100 {
            if done(self) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }

    fn seed_title(&self, title: &str) {
        let dir = self.state.join("titles");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(format!("{}.json", self.uuid)),
            json!({ "title": title, "prompts": 0 }).to_string(),
        )
        .unwrap();
    }

    /// Wait until the model has run (its args file exists).
    async fn model_ran(&self) -> bool {
        for _ in 0..100 {
            if self.bin.join("args").exists() && self.bin.join("stdin").exists() {
                tokio::time::sleep(Duration::from_millis(100)).await;
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }

    fn stdin(&self) -> String {
        std::fs::read_to_string(self.bin.join("stdin")).unwrap()
    }

    async fn forest_title(&self) -> Value {
        let forest: Value =
            serde_json::from_str(&helpers::http_get(&self.base, "/api/forest").await).unwrap();
        forest
            .as_array()
            .and_then(|rows| {
                rows.iter()
                    .find(|r| r["uuid"] == self.uuid.as_str())
                    .cloned()
            })
            .unwrap_or_else(|| panic!("no forest row for the session: {forest}"))
    }
}

#[tokio::test]
async fn a_named_session_gets_a_title_from_its_first_prompt() {
    let r = rig(
        "45449623-937d-4361-a8b5-0614c90a8d12",
        json!({ "title": "Fix the login redirect." }),
        &["Fix the login redirect after SSO"],
    )
    .await;
    r.hook(
        "UserPromptSubmit",
        json!({ "prompt": "Fix the login redirect after SSO" }),
    )
    .await;
    assert!(r.model_ran().await);
    assert!(
        r.until(|r| r.stored().as_deref() == Some("Fix the login redirect"))
            .await
    );
    let args = std::fs::read_to_string(r.bin.join("args")).unwrap();
    assert!(args.contains("haiku\n"), "{args}");
    assert!(args.contains("--no-session-persistence\n"), "{args}");
    assert_eq!(r.stdin(), "Fix the login redirect after SSO");

    let row = r.forest_title().await;
    assert_eq!(row["title"], "Fix the login redirect");
    assert_eq!(row["peer"], "app-454496");

    // The next prompts don't run the model again until a check is due.
    std::fs::remove_file(r.bin.join("args")).unwrap();
    r.hook("UserPromptSubmit", json!({ "prompt": "and the tests" }))
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!r.bin.join("args").exists());
}

#[tokio::test]
async fn a_compaction_retitles_a_session_that_moved_on() {
    let r = rig(
        "45449623-937d-4361-a8b5-0614c90a8d13",
        json!({ "keep": false, "title": "Add SSO logout" }),
        &[
            "Fix the login redirect after SSO",
            "now add a logout button that ends the SSO session",
        ],
    )
    .await;
    r.seed_title("Fix the login redirect");
    r.hook("SessionStart", json!({ "source": "compact" })).await;
    assert!(r.model_ran().await);
    let stdin = r.stdin();
    assert!(
        stdin.starts_with("Current title: Fix the login redirect\n"),
        "{stdin}"
    );
    assert!(stdin.contains("2. now add a logout button"), "{stdin}");
    assert!(
        r.until(|r| r.stored().as_deref() == Some("Add SSO logout"))
            .await
    );
    assert_eq!(r.forest_title().await["title"], "Add SSO logout");
}

#[tokio::test]
async fn a_title_that_still_fits_is_kept_and_checked_every_ten_prompts() {
    let r = rig(
        "45449623-937d-4361-a8b5-0614c90a8d14",
        json!({ "keep": true }),
        &[
            "Fix the login redirect after SSO",
            "the redirect still loops on Safari",
        ],
    )
    .await;
    r.seed_title("Fix the login redirect");
    for n in 1..RETITLE_EVERY {
        r.hook(
            "UserPromptSubmit",
            json!({ "prompt": format!("prompt {n}") }),
        )
        .await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !r.bin.join("args").exists(),
        "checked before the tenth prompt"
    );
    r.hook("UserPromptSubmit", json!({ "prompt": "prompt 10" }))
        .await;
    assert!(r.model_ran().await, "no check on the tenth prompt");
    assert!(
        r.until(|r| r.prompts() == Some(0)).await,
        "the count didn't start over"
    );
    assert_eq!(r.stored().as_deref(), Some("Fix the login redirect"));

    // The count starts over after a check.
    std::fs::remove_file(r.bin.join("args")).unwrap();
    r.hook("UserPromptSubmit", json!({ "prompt": "prompt 11" }))
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!r.bin.join("args").exists());
}
