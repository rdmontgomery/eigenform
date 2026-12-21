//! GET /api/search: keyword search over session transcripts.

#[path = "helpers/mod.rs"]
mod helpers;

use eigenform_daemon::{app, Config};

const UUID: &str = "dddd4444-0000-4000-8000-000000000004";

async fn start(cfg: Config) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app(cfg)).await.unwrap();
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn search_finds_a_session_by_what_was_said() {
    let projects = tempfile::tempdir().unwrap();
    let pdir = projects.path().join("-srv-app");
    std::fs::create_dir_all(&pdir).unwrap();
    let lines = [
        r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"why is the build red"}}"#,
        r#"{"type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"text","text":"The lockfile drifted from package.json."}]}}"#,
    ];
    std::fs::write(pdir.join(format!("{UUID}.jsonl")), lines.join("\n") + "\n").unwrap();
    let base = start(Config {
        program: "cat".into(),
        projects_dir: Some(projects.path().to_path_buf()),
        ..Default::default()
    })
    .await;

    let body = helpers::http_get(&base, "/api/search?q=Lockfile%20build&since=7d").await;
    let v: serde_json::Value =
        serde_json::from_str(&body).unwrap_or_else(|_| panic!("not JSON:\n{body}"));
    let results = v["results"].as_array().expect("results array");
    assert_eq!(results.len(), 1);
    assert_eq!(results[0]["uuid"], UUID);
    assert_eq!(results[0]["hits"], 2);
    assert_eq!(results[0]["role"], "user");
    assert_eq!(v["scanned"], 1);

    let (status, _, _) = helpers::http_get_full(&base, "/api/search?q=%20").await;
    assert_eq!(status, 400);
}
