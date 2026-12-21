//! eigenform-daemon: the session host + http/ws server behind the eigenform app.
//!
//! Hosts pty sessions (a [`host::SessionHost`] that outlives any one browser socket),
//! serves the transcript / forest / claims / inspect APIs, and bridges each pty to a
//! websocket. The bridge drives ANY command; real `claude` is launched only on request,
//! by the user from inside the app or a local tool via `POST /api/pty`, never by the
//! daemon on its own, tests, or the agent.
//!
//! This file is the composition root — [`Config`], [`AppState`], and the router. Each
//! route family lives in its own module:
//!
//! - `pty` — `/pty` websocket (spawn / resume / attach), `/api/pty` list + kill + headless spawn
//! - `session` — `/api/session/:uuid/json` (cached transcript) and `/fork`
//! - `forest` — `/api/forest` snapshot and its `/api/watch/forest` push stream
//! - `claims` — `/api/claims`, the active-sessions audit
//! - `watch` — `/api/watch/:uuid` change pings and the dev live-reload stream
//! - `launcher` — `/api/candidates` and the `/api/path` probe
//! - `inspect` — `/api/inspect`, the skills + memory inventory
//! - `snooze` — `/api/snoozes`, tabs closed until a wake time (persisted)
//! - [`pins`] — `/api/pins`, sessions pinned to the top of the rail (persisted)
//! - [`themes`] — `/api/themes`, the user's custom color themes (persisted)
//! - [`graph`] — `/api/graph`, the session graph: lineage and peer messages
//! - [`navigate`] — `/s/:ref` session links (uuid, prefix or peer name) and `/api/resolve/:ref`
//! - [`events`] — the observability bus and `/api/events` (+ `/stream`)
//! - [`focus`] — `POST /api/focus`, deep-linking a session to the front of the app
//! - [`feeds`] — `/api/feeds` and `/api/feeds/act`, the rail's "Needs you" section
//! - [`peek`] — `/api/peek/pr` and `/api/peek/ticket`, a PR or Jira ticket for the side panel
//! - [`host`] — the [`host::SessionHost`] pty registry; `paths` — tilde/normalize helpers
//! - [`handoff`] — rolling updates: handing the live ptys to a new daemon

use std::path::PathBuf;
use std::sync::Arc;

use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;

/// The eigenform version: `EIGENFORM_VERSION` when the release workflow stamps it at
/// build time (one per merge to main), else the crate version with a `-dev` suffix for
/// local builds. `/api/health` reports it so the launcher can spot a stale daemon.
pub const VERSION: &str = match option_env!("EIGENFORM_VERSION") {
    Some(v) => v,
    None => concat!(env!("CARGO_PKG_VERSION"), "-dev"),
};

pub mod artifacts;
mod claims;
pub mod events;
pub mod feeds;
pub mod focus;
mod forest;
pub mod graph;
pub mod handoff;
pub mod host;
mod inspect;
mod launcher;
pub mod navigate;
pub mod outbox;
mod paths;
pub mod peek;
pub mod pins;
pub mod plan_gate;
mod pty;
mod repo;
pub mod search;
mod session;
pub mod snooze;
pub mod suggest;
pub mod themes;
pub mod titles;
pub mod trust;
pub mod turns;
mod watch;

pub use pty::Pty;

/// Webterm assets baked into the binary so an installed `eigenform` is self-contained
/// (no Node, no build, no `--term` flag). Only compiled with `--features embed-assets`,
/// which release/`cargo install` builds turn on after `webterm/dist` is built; a plain
/// `cargo build`/`cargo test` leaves it off, so the daemon needs no built frontend to
/// compile. rust-embed bakes the bytes in release and reads them from disk in debug.
#[cfg(feature = "embed-assets")]
mod embedded {
    use axum::http::{header, StatusCode, Uri};
    use axum::response::{Html, IntoResponse, Response};
    use rust_embed::RustEmbed;

    #[derive(RustEmbed)]
    #[folder = "../../webterm"]
    #[include = "index.html"]
    #[include = "dist/**"]
    #[include = "static/**"]
    struct Assets;

    /// Root fallback: serve an embedded asset by its URL path, else the index (SPA
    /// fallback). API/pty routes are registered before this fallback, so they always win.
    pub async fn serve(uri: Uri) -> Response {
        let rel = uri.path().trim_start_matches('/');
        if !rel.is_empty() {
            if let Some(file) = Assets::get(rel) {
                let mime = mime_guess::from_path(rel).first_or_octet_stream();
                return ([(header::CONTENT_TYPE, mime.as_ref())], file.data).into_response();
            }
        }
        match Assets::get("index.html") {
            Some(f) => Html(String::from_utf8_lossy(&f.data).into_owned()).into_response(),
            None => (StatusCode::NOT_FOUND, "no embedded index").into_response(),
        }
    }
}

/// What the daemon runs when a terminal connects. For slice 1 this is a fixed command
/// (a shell for the demo, a dummy in tests) — NOT arbitrary exec from the request.
#[derive(Clone, Debug, Default)]
pub struct Config {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    /// Directory of the eigenform terminal app served at `/` (the front door).
    /// None = serve the embedded build (feature `embed-assets`) or API only.
    pub term_dir: Option<PathBuf>,
    /// `~/.claude/projects` (or a test dir) for session resolution. None = no transcript.
    pub projects_dir: Option<PathBuf>,
    /// `~/.claude/sessions` (or a test dir): `<pid>.json` files for liveness. None = no
    /// live Forest.
    pub sessions_dir: Option<PathBuf>,
    /// `~/.eigenform/state`: persisted per-session metrics (the activity spark). None = no spark.
    pub state_dir: Option<PathBuf>,
    /// `$CODEX_HOME` (default `~/.codex`): Codex CLI threads join the forest as rows, the
    /// drawer renders their rollouts, and `session=<thread id>` resumes them with
    /// `codex resume`. None = Claude sessions only.
    pub codex_home: Option<PathBuf>,
    /// Code root for the new-session launcher (`~/projects` or similar).
    /// `immediate_subdirs` of this path become `recent: false` candidates.
    /// None = no subdirectory suggestions (only recents from projects_dir).
    pub workspace_root: Option<PathBuf>,
    /// Dev mode: inject the live-reload hook and serve `/api/dev/reload`.
    pub dev: bool,
    /// Optional JSONL sink for the structured event stream (`--log-file <path>`).
    /// Each recorded event is appended as one JSON line, best-effort; None = no file.
    pub log_file: Option<PathBuf>,
    /// How long the plan gate holds an `ExitPlanMode` hook awaiting a decision before
    /// answering "no decision" (the terminal prompt takes over). 0 = the default
    /// ([`plan_gate::DEFAULT_HOLD`]).
    pub plan_review_hold_secs: u64,
    /// The port this daemon listens on, for the turn hooks each spawned claude POSTs
    /// back to (`turns`). 0 = spawn claude without them, so no pty is ever provably
    /// safe to kill and a close always detaches.
    pub hook_port: u16,
    /// `~/.eigenform/feeds.json`: the local providers behind the rail's "Needs you"
    /// section. None = no feeds.
    pub feeds_file: Option<PathBuf>,
    /// `~/.eigenform/outbound.json`: which tool calls reach people and so wait for an
    /// approved outbox ([`outbox`]). None or absent = nothing is gated.
    pub outbound_file: Option<PathBuf>,
    /// `~/.eigenform/trust.json`: folders under which a session launched through
    /// `POST /api/pty` gets its folder-trust question answered "Yes" ([`trust`]). None
    /// or absent = never answered.
    pub trust_file: Option<PathBuf>,
    /// How to run the headless Claude that suggests tab groupings (`suggest`). None =
    /// `POST /api/tabs/suggest` answers 503.
    pub suggest: Option<suggest::SuggestConfig>,
    /// How the side panel reads PRs (`gh`) and Jira tickets (`peek.json`'s command).
    /// None = `/api/peek/*` answers 503.
    pub peek: Option<peek::PeekConfig>,
    /// How to run the model that titles the sessions eigenform names (`titles`). None =
    /// they show their last prompt in place of a title.
    pub titles: Option<titles::TitleConfig>,
}

/// Shared router state: pure [`Config`] plus the runtime [`host::SessionHost`]. `Config`
/// holds no runtime state; the host owns the live pty registry the handlers reach for.
/// Both fields are `Arc`, so `Clone` is cheap (axum requires `State: Clone`).
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub host: Arc<host::SessionHost>,
    /// Structured observability event bus (ring buffer + SSE + optional log file).
    pub events: Arc<events::EventBus>,
    /// Plan reviews parked by the `ExitPlanMode` hook, awaiting a human decision.
    pub plan_gate: Arc<plan_gate::PlanGate>,
    /// Snoozed tabs awaiting their wake time (persisted under `state_dir`).
    pub snoozes: Arc<snooze::SnoozeStore>,
    /// Sessions pinned to the top of the rail (persisted under `state_dir`).
    pub pins: Arc<pins::PinStore>,
    /// The user's custom color themes (persisted under `state_dir`).
    pub themes: Arc<themes::ThemeStore>,
    /// Which session launched which (`POST /api/pty`'s `parent`), persisted.
    pub lineage: Arc<graph::LineageStore>,
    /// The session graph from the last forest scan.
    pub graph: Arc<graph::GraphSlot>,
    /// The snapshot rows from the last forest scan.
    pub forest: Arc<forest::RowsSlot>,
    /// Per-spawn turn state from the claude turn hooks: is a pty safe to kill?
    pub turns: Arc<turns::SessionTurns>,
    /// Connected app windows + the focus request held while none was (`/api/focus`).
    pub focus: Arc<focus::FocusHub>,
    /// What each feed last advertised; `/api/feeds/act` only sends from here.
    pub feeds: Arc<feeds::FeedHub>,
    /// Outboxes sessions submitted for approval, and the decisions waiting to reach them.
    pub outbox: Arc<outbox::OutboxGate>,
    /// Recent PR / ticket answers, so the panel and the watcher share `gh` calls.
    pub peek: Arc<peek::PeekCache>,
}

/// Build the eigenform HTTP/WS router. `GET /pty` upgrades to a websocket bridged to a
/// pty. The eigenform terminal app is the root (`/`): served from `term_dir` when given,
/// otherwise from the embedded build (feature `embed-assets`).
pub fn app(config: Config) -> Router {
    build(config).0
}

/// The router plus the state behind it, for [`run`], which needs the state to hand over.
fn build(config: Config) -> (Router, AppState) {
    let mut router = Router::new()
        .route("/pty", get(pty::pty_ws))
        .route(
            "/api/pty",
            get(pty::pty_list_route).post(pty::pty_create_route),
        )
        .route(
            "/api/pty/{id}",
            axum::routing::delete(pty::pty_delete_route),
        )
        .route("/api/session/{uuid}/json", get(session::session_json_route))
        .route("/api/session/{uuid}/fork", post(session::fork_route))
        .route("/api/session/{uuid}/send", post(pty::session_send_route))
        .route(
            "/api/session/{uuid}/artifacts",
            get(artifacts::artifacts_route),
        )
        .route(
            "/artifact/{uuid}/{*path}",
            get(artifacts::artifact_file_route),
        )
        .route(
            "/api/hooks/plan-review",
            post(plan_gate::plan_review_hook_route),
        )
        .route("/api/hooks/turn/{token}", post(turns::turn_hook_route))
        .route(
            "/api/hooks/outbound/{token}",
            post(outbox::outbound_hook_route),
        )
        .route("/api/outboxes", get(outbox::outboxes_route))
        .route(
            "/api/outboxes/{id}/file/{name}",
            get(outbox::outbox_file_route),
        )
        .route(
            "/api/outboxes/{id}/decision",
            post(outbox::outbox_decision_route),
        )
        .route("/api/plan-reviews", get(plan_gate::plan_reviews_route))
        .route(
            "/api/plan-reviews/{id}/plan",
            get(plan_gate::plan_review_text_route),
        )
        .route(
            "/api/plan-reviews/{id}/decision",
            post(plan_gate::plan_review_decision_route),
        )
        .route("/api/forest", get(forest::forest_route))
        .route("/api/graph", get(graph::graph_route))
        .route("/api/watch/forest", get(forest::forest_watch_route))
        .route("/api/claims", get(claims::claims_route))
        .route(
            "/api/claims/{pid}",
            axum::routing::delete(claims::claim_delete_route),
        )
        .route("/api/inspect", get(inspect::inspect_route))
        .route(
            "/api/snoozes",
            get(snooze::snoozes_route).post(snooze::snooze_create_route),
        )
        .route(
            "/api/snoozes/{id}",
            axum::routing::delete(snooze::snooze_delete_route),
        )
        .route(
            "/api/pins",
            get(pins::pins_route).post(pins::pin_create_route),
        )
        .route(
            "/api/pins/{uuid}",
            axum::routing::delete(pins::pin_delete_route),
        )
        .route("/api/themes", get(themes::themes_route))
        .route(
            "/api/themes/{id}",
            axum::routing::put(themes::theme_put_route).delete(themes::theme_delete_route),
        )
        .route("/s/{reference}", get(navigate::session_link_route))
        .route("/api/resolve/{reference}", get(navigate::resolve_route))
        .route("/api/search", get(search::search_route))
        .route("/api/candidates", get(launcher::candidates_route))
        .route("/api/path", get(launcher::path_probe_route))
        .route("/api/health", get(health_route))
        .route("/api/events", get(events::events_route))
        .route("/api/events/stream", get(events::events_stream_route))
        .route("/api/focus", post(focus::focus_route))
        .route("/api/tabs/suggest", post(suggest::suggest_route))
        .route("/api/feeds", get(feeds::feeds_route))
        .route("/api/feeds/act", post(feeds::feeds_act_route))
        .route("/api/peek/pr", get(peek::pr_route))
        .route("/api/peek/ticket", get(peek::ticket_route))
        .route("/api/watch/{uuid}", get(watch::watch_route));

    // eigenform (the terminal app) is the front door at `/`.
    // Dev routes take precedence over the static fallback so the reload hook injects.
    if config.dev && config.term_dir.is_some() {
        router = router
            .route("/", get(watch::dev_index))
            .route("/api/dev/reload", get(watch::dev_reload));
    }
    if let Some(term_dir) = &config.term_dir {
        let index = term_dir.join("index.html");
        router = router.fallback_service(
            tower_http::services::ServeDir::new(term_dir)
                .fallback(tower_http::services::ServeFile::new(index)),
        );
    } else {
        // No on-disk build: serve the assets baked into the binary, if present.
        #[cfg(feature = "embed-assets")]
        {
            router = router.fallback(embedded::serve);
        }
    }

    // The event bus is shared between the host (which records pty spawn/exit and
    // uuid adoption) and the route handlers (which record fork + spawn/resume refusals).
    let events = Arc::new(events::EventBus::new(config.log_file.as_deref()));
    let state = AppState {
        host: Arc::new(host::SessionHost::with_events(Arc::clone(&events))),
        snoozes: Arc::new(snooze::SnoozeStore::open(config.state_dir.as_deref())),
        pins: Arc::new(pins::PinStore::open(config.state_dir.as_deref())),
        themes: Arc::new(themes::ThemeStore::open(config.state_dir.as_deref())),
        lineage: Arc::new(graph::LineageStore::open(config.state_dir.as_deref())),
        graph: Arc::new(graph::GraphSlot::default()),
        forest: Arc::new(forest::RowsSlot::default()),
        config: Arc::new(config),
        events,
        plan_gate: Arc::new(plan_gate::PlanGate::default()),
        turns: Arc::new(turns::SessionTurns::default()),
        focus: Arc::new(focus::FocusHub::default()),
        feeds: Arc::new(feeds::FeedHub::default()),
        outbox: Arc::new(outbox::OutboxGate::default()),
        peek: Arc::new(peek::PeekCache::default()),
    };
    (router.with_state(state.clone()), state)
}

/// Bind `addr` and serve the app until the process is killed, or until a successor
/// takes over ([`handoff`]).
pub async fn serve(addr: std::net::SocketAddr, config: Config) -> anyhow::Result<()> {
    let listener = std::net::TcpListener::bind(addr)?;
    run(listener, config, None).await
}

/// Take over from the daemon serving on `port`: its listener, its live sessions, its
/// parked outboxes ([`handoff`]). Fails, leaving that daemon as it was, if there's none
/// or it can't hand over.
pub async fn take_over(port: u16, config: Config) -> anyhow::Result<()> {
    let state_dir = config
        .state_dir
        .clone()
        .ok_or_else(|| anyhow::anyhow!("a take-over needs the state dir"))?;
    let path = handoff::socket_path(&state_dir, port);
    let taken = tokio::task::spawn_blocking(move || handoff::take(&path)).await??;
    run(taken.listener, config, Some(taken.inherited)).await
}

/// The serve loop. Serves on `listener` until a successor asks for a hand-off, then
/// stops accepting, hands over, and exits; or, if the hand-off fails, serves again.
async fn run(
    listener: std::net::TcpListener,
    config: Config,
    inherited: Option<handoff::Inherited>,
) -> anyhow::Result<()> {
    use std::os::fd::AsRawFd;

    let port = listener.local_addr()?.port();
    let handoff_path = config
        .state_dir
        .as_deref()
        .map(|d| handoff::socket_path(d, port));
    let (router, state) = build(config);
    let predecessor = inherited.map(|i| handoff::install(&state, i)).transpose()?;
    listener.set_nonblocking(true)?;

    let (tx, mut rx) = tokio::sync::mpsc::channel::<handoff::Request>(1);
    // Listen for a successor. After a take-over, only once the old daemon is gone:
    // the socket path is still its until then.
    let listen = move |path: Option<std::path::PathBuf>| {
        if let Some(path) = path {
            if let Err(e) = handoff::listen(&path, tx) {
                eprintln!(
                    "rolling updates are off: can't listen at {}: {e}",
                    path.display()
                );
            }
        }
    };
    match predecessor {
        None => listen(handoff_path),
        // Ack, and the old daemon exits. Connections that arrive before the accept
        // loop below starts wait in the listener's backlog.
        Some(conn) => {
            tokio::task::spawn_blocking(move || {
                handoff::ack_and_wait(conn);
                listen(handoff_path);
            });
        }
    }

    loop {
        let accept = tokio::net::TcpListener::from_std(listener.try_clone()?)?;
        let serve = axum::serve(accept, router.clone());
        let mut server = tokio::spawn(std::future::IntoFuture::into_future(serve));
        tokio::select! {
            done = &mut server => {
                return match done {
                    Ok(result) => result.map_err(Into::into),
                    Err(e) => Err(anyhow::anyhow!("server task failed: {e}")),
                };
            }
            Some(req) = rx.recv() => {
                // Stop accepting: new connections queue in the backlog for whichever
                // daemon serves next. Open ones (sockets, hooks) run on until we exit.
                server.abort();
                let _ = server.await;
                let st = state.clone();
                let fd = listener.as_raw_fd();
                let handed = tokio::task::spawn_blocking(move || handoff::give(&st, fd, req))
                    .await
                    .unwrap_or(false);
                if handed {
                    // No destructors: dropping a spawned pty's writer types EOF into
                    // its session, which now belongs to the new daemon.
                    std::process::exit(0);
                }
            }
        }
    }
}

/// `GET /api/health` — liveness + identity marker. The `eigenform` launcher probes this
/// to decide whether a daemon is already up (reuse it) vs. the port being held by some
/// other process, and `eigenform stop` reads `pid` to terminate the running daemon.
async fn health_route() -> Response {
    axum::Json(serde_json::json!({
        "app": "eigenform",
        "version": VERSION,
        "pid": std::process::id(),
    }))
    .into_response()
}
