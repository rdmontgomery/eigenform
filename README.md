# eigenform

> manuscripts don't burn.

A control surface over Claude Code (and imported Claude Chat) that performs context surgery, manages a session forest, and surfaces the eigenforms across a body of work.

The binary is `eigenform`; alias it to taste (`alias ef=eigenform`). Dual-licensed [MIT](LICENSE-MIT) OR [Apache-2.0](LICENSE-APACHE).

![eigenform: a browser terminal with session tabs along the top, a rail of recent sessions with a Links section of the PRs and tickets they touched, and a pull request read in the side panel: review state, checks, description and conversation](docs/img/app.png)

## What you get

One local daemon, one browser tab, every Claude Code session you have.

- **A real terminal, tabbed.** Full-fidelity xterm sessions hosted by the daemon — they survive a closed browser, a reload, a dropped socket. The tabs along the top are the **overstory**: the few sessions you're working in, above the forest of every session in the rail. Tabs drag, restore by session uuid, and reconnect on their own; Ctrl+Tab and Ctrl+Shift+Tab cycle through them. The canvas button beside the strip lays the tabs out as cards on an infinite canvas: arrange them however you think about them, and the strip is the canvas read left to right, so dragging a card reorders the tabs and reordering the tabs slides its card. **Suggest groups** hands the open tabs (titles, dirs, what each worked on, your last few prompts to it) to a headless `claude -p` with no tools, steered by whatever you type ("focus on app today, then the rest by how many dirs they share"), and lays its answer out as labelled columns, with Undo. Its instructions are a skill, [`crates/daemon/src/skills/group-tabs.md`](crates/daemon/src/skills/group-tabs.md); put your own at `~/.eigenform/skills/group-tabs.md` to replace it, standing preferences and `model:` frontmatter included. Each tab carries a prompt-cache clock: minutes since the session's last API response, amber at 75% of the TTL Claude Code cached at (read from the transcript, 1h assumed when it doesn't say), red at 90%, `cold` once expired. It stops while a turn is running, since every API call refreshes the cache.
- **The rail.** Every session on disk, live or not, ranked by state and recency, with shape-coded status dots (working / ready / external / headless). Working means Claude is in a turn, and a session's time is when a prompt last went in, so opening or clicking into a session to read it leaves both alone. The rail also has search: it filters titles as you type and, once you pause, lists sessions whose conversation mentions every word, over the last 7 days unless you add `in:30d` or `in:all`. It also has inline rename, a fuzzy launcher for new sessions, and a Links section that collects the URLs mentioned in chat. Past a handful, the links group by site (pull requests first) or by who sent them (you, Claude, or a subagent), each group folding on its own, with a filter box.
- **Search by what a session touched.** A plain word finds it too: `103` is a session's PR or issue #103, `app` a repo it worked in, `login` its branch. The rail and the tab strip's find box both take facet terms to narrow that down: `pr:56`, `pr:app#56`, `issue:12`, `#56`, `repo:app`, `branch:feat`, and Jira keys: `ticket:ABC-123`, `ticket:abc` for a whole project, or a bare `ABC-123`. By default they match sessions that *worked on* the thing: ran in that repo's checkout, ran `gh pr …` on it, opened it, pushed to it, called a GitHub tool on it, or for a Jira key, ran on a branch named for it, committed or opened a PR naming it, or called a Jira tool on it. Prefix `~` (`~pr:56`, `~repo:app`) to also match sessions that only *mentioned* it in chat. The daemon extracts these in the same incremental pass that builds the activity spark, caching it per session under `~/.eigenform/state` and parsing only lines appended since the last read. Grammar: [`webterm/src/facets.ts`](webterm/src/facets.ts); extraction rules: [`crates/forest/src/digest.rs`](crates/forest/src/digest.rs).
- **Find a session by id or name.** In both search boxes a plain word also matches a session's peer name (the name other Claude sessions message it by, e.g. `app-dd`) or the start of its uuid (`0000aaaa`, at least 4 characters).
- **Pin a session.** The pin at the right of every rail row (or the forest preview's Pin button) keeps a session in a "Pinned" group at the top of the rail, oldest pin first, until you unpin it. Pins live on the daemon (`/api/pins`, saved to `~/.eigenform/state/pins.json`), so they survive restarts and show in every window.
- **Session links.** `http://localhost:4317/s/<ref>` opens eigenform on a session, where `<ref>` is its uuid, a unique uuid prefix, or its peer name. A session eigenform launched or resumed keeps one name for life (`<dir>-<first six hex digits of its uuid>`, or whatever you `/rename` it to), so its name resolves after it exits too; other sessions' names resolve only while they run. Claude Code doesn't title a named session, so eigenform asks Haiku for its rail title from the first prompt, and checks it again every 10 prompts and after a compaction in case the work moved on. With an app window open, that window switches to the session and the link's tab says so; with none, the link opens the app on it, resuming it if it isn't running. A prefix or name that matches several sessions shows a page listing them, and one that matches nothing says so. Clicked inside the app, a session link switches tabs in place. The preview's Copy link button copies one, and `GET /api/resolve/<ref>` answers the same lookup as JSON. The contract lives in [`crates/daemon/src/navigate.rs`](crates/daemon/src/navigate.rs).
  - **In terminal output**, a peer name, a full session id, or an 8+ hex-digit id prefix underlines on hover when it names exactly one session; clicking it switches to that session. Ambiguous and unknown words stay plain text, as do names inside paths and URLs.
  - **From other apps**, a link first opens in your browser. When it reaches a running app window, that tab closes itself. To skip the tab, let the installed app capture its links (Chromium-based browsers only, set once): turn on `chrome://flags/#enable-user-link-capturing-pwa` ("Desktop PWA Link Capturing"; in Vivaldi, `vivaldi://flags/#enable-user-link-capturing-pwa`) and relaunch, then open the app's settings (`chrome://app-settings`, or the installed app's ⋮ menu → App info) and turn on **Open supported links**. Captured links go to the open app window, which switches sessions without reloading (the manifest asks for `launch_handler: focus-existing`).
- **Session graph.** The top of the inspect dock maps your live sessions and their immediate kin (dead ones faded). **Lineage** is an outline of which session launched which, from the `parent` a launcher passes to `POST /api/pty`. **Messages** puts the sessions on a ring with an arrow per sender → receiver pair, thicker with more messages and brighter when recent (last 72 hours). It's read from each receiver's transcript, and a sender that exited before eigenform saw its name shows as a dashed ghost. Click a node to switch to that session. `GET /api/graph` serves the same data; the derivation lives in [`crates/daemon/src/graph.rs`](crates/daemon/src/graph.rs).
- **Transcript.** A docked drawer renders the session semantically — turns, tool calls, mini-diffs.
- **Context surgery.** Edit any past prompt and fork: a copy-on-write branch is written beside the original (never touched), resumed in a new tab, with your edited prompt staged in the input — **never sent**.
- **Audit panes.** Active-sessions modal (what Claude *thinks* is running vs. what is), an events stream, and an inspect view of the skills and memory layers each project actually sees.

- **Codex workers.** OpenAI Codex CLI threads join the rail (tagged `codex`) with a transcript. A worker Claude spawned nests under the Bash call that started it, and double-clicking a thread opens `codex resume` in a tab, refused while a worker still holds it. The [`codex-worker`](.claude/skills/codex-worker/SKILL.md) skill gives Claude the delegate → verify → correct loop; `just install-codex-skill` makes it available in every repo. Design: [`docs/plans/2026-10-02-codex-workers-design.md`](docs/plans/2026-10-02-codex-workers-design.md).

- **Notes to self.** Park a session with a note on what has to happen before it's worth coming back to: write it in the forest preview or from the terminal header's note button. A parked tab sits back with a note glyph, its forest row shows the note, and returning to it raises the note over the terminal. **Done** clears it; **Keep** hides it until the next visit.
- **One side panel, three views.** Inspect (graph, transcript, events), Artifact, and PR share a single slot right of the terminal, switched from a strip along its top; one top-bar button opens it on the last view. All three share one width, and dragging the edge resizes whichever is showing.
- **PRs and tickets in the side panel.** Click a GitHub PR or Jira link anywhere in the app (the rail's Links, a transcript, terminal output) and it reads in the side panel instead of opening another browser tab; hold a modifier to open the browser anyway. A PR comes through your own `gh` login: state, review decision and who approved, checks (failures first), description, the conversation, files. It re-reads every minute while showing, and when the review decision, state or checks change it says what moved. Jira has no built-in client; name the CLI you use in `~/.eigenform/peek.json` (`{"jira": {"command": ["jira", "issue", "view", "{key}", "--raw"], "browse": "https://acme.atlassian.net/browse/{key}"}}`; acli's `["acli", "jira", "workitem", "view", "{key}", "--json"]` works too), and a ticket shows status, assignee, description and comments. Bodies are markdown rendered by the daemon with raw HTML stripped to a few bare tags, script links dropped, and images shown as links, never loaded. **Watch** (in the panel's header, off by default) checks the PRs your open sessions worked on every three minutes; one that turns approved puts a ✓ on its tab and the side-panel button, and a notification if you allowed them. The contract lives in [`crates/daemon/src/peek.rs`](crates/daemon/src/peek.rs).
- **Artifact pane.** What the session *made*: HTML, SVG, markdown and images it wrote, rendered in a split beside the terminal. It follows the newest write (or you pin one) and reloads as the agent edits, including files a subagent or Codex worker wrote. Each artifact runs in a sandbox with an opaque origin, so agent-written pages can't reach the daemon's API or the pty socket. On a markdown plan, the pencil switches to **annotate**: select text to comment, strike, or replace it, then **Stage in terminal** types the compiled critique into the input. It is never sent; you review it and press Enter. Opt in to the **plan gate** (`eigenform plan-gate` prints the hook) and Claude's plan approval comes to the pane: annotate, then Approve or Send back, with your marks as the feedback. If eigenform isn't running, Claude Code shows its usual prompt.

- **Headless launch.** An outside tool can start a session with no browser open: `POST /api/pty` with `{"new": "<cwd>", "prompt": "<first message>"}` (optional `"create": true` makes a missing dir; optional `"parent": "<uuid>"`, the launching session's id, records it as the new session's parent in the session graph) runs `claude -- "<prompt>"` there and answers 201 `{"id", "cwd"}`. Until a browser attaches, the daemon answers claude's terminal queries itself, so the session runs unwatched. The session shows in the rail like any other; its uuid lands on the `GET /api/pty` row (and as a `session-uuid-adopted` event) once claude writes its transcript, but `POST /api/focus` takes the pty id right away. A missing dir is a 404, and a daemon with no projects dir answers 503 rather than a shell. The contract lives on `pty_create_route` in [`crates/daemon/src/pty.rs`](crates/daemon/src/pty.rs).
- **Deep links.** An outside tool can bring a session to the front: `POST /api/focus` with `{"session": "<uuid>"}` switches the open app to that session's tab (200), or, if no window is open, holds the request for 30 s and opens on it when the app next connects (202); an unknown uuid is a 404. `{"pty": "<id>"}` targets a live pty by the id `POST /api/pty` returned instead, so a just-launched session can be focused before it has a uuid. Loading the app with `?session=<uuid>` does the same once. With several windows open, the most recently focused one acts. The contract lives in [`crates/daemon/src/focus.rs`](crates/daemon/src/focus.rs).
- **Outbox gate.** Hold what a session would send to people (a Slack message, a PR review) until you've read it. List those calls in `~/.eigenform/outbound.json`, scoped to the directories where it applies:

  ```json
  { "scope": ["~/reviews/"],
    "gated": [ { "tool": "mcp__slack__send_message" },
               { "tool": "Bash", "contains": [["gh api"], ["/reviews", "/comments"], ["--input", "-f "]] } ] }
  ```

  A rule matches its tool, and every `contains` group needs one of its strings in the call's `command` (or another `field`). In a session eigenform launched, a gated call is refused with instructions: the session writes the exact calls to an `outbox.json`, beside an optional HTML brief, and runs `eigenform outbox submit <dir>`. The outbox appears under Needs you and in the pane beside the session: read the brief and exactly what will be sent, then Approve, Send back with a note, or Discard. Your decision is typed into the session as its next message, so nothing holds a hook open while you're away. After approval, only calls that match an item exactly, with the files unchanged since you approved them, go through, each once. It keeps a cooperating agent from sending before you've read it; it isn't a sandbox.
- **Needs you.** Local tools that want your judgment (a review to start, an approval waiting) list it in a rail section above your sessions. Point eigenform at their feeds in `~/.eigenform/feeds.json` (`[{"name": "tasks", "url": "http://127.0.0.1:8090/local/feed"}]`); only loopback URLs are read, and a button can only send an action the feed itself advertised. Contract: [`docs/plans/2026-11-12-workers-and-feeds-design.md`](docs/plans/2026-11-12-workers-and-feeds-design.md).

- **Launched sessions skip the trust question in folders you trust.** A session started through `POST /api/pty` (how one session launches another) stops at Claude Code's "Do you trust this folder?" when its folder is new, and nobody may be watching. List the folders you trust everything under in `~/.eigenform/trust.json` (`{"roots": ["~/code"]}`), and the daemon answers "Yes" for a launched session whose folder sits under one of them. It presses Enter only on that question, only with "Yes" selected, and only within a minute of launch; sessions you start yourself still ask. Writing trust into `~/.claude.json` instead loses races: every running session rewrites that file from its own copy. Code: [`crates/daemon/src/trust.rs`](crates/daemon/src/trust.rs).

Nothing leaves your machine unless you ask. The daemon reads `~/.claude` (and `~/.codex`), and the only HTTP calls it makes are to the loopback feeds you configure. The one exception is the side panel's PR and ticket view: opening a PR there, or turning on Watch, runs your `gh` (and the Jira CLI you configured), which reach GitHub and Jira with your own logins.

## Install & run

eigenform is a single local daemon that serves a browser app and hosts your Claude Code pty sessions. Every merge to `main` that passes CI is released as a prebuilt binary for Apple silicon Macs to a Homebrew tap, which also installs the `ef` shortcut:

```sh
brew install rdmontgomery/eigenform/eigenform
ef upgrade                  # later: brew upgrade, then move the running daemon's sessions onto it
```

Or build from a checkout. The app is baked into the binary — no Node, no build step, no flags at runtime:

```sh
just install        # builds the frontend, then `cargo install` with assets embedded
eigenform           # starts the daemon and opens the app in your browser
```

`eigenform` with no arguments is the one-command launch: if a daemon is already running it just opens the browser; otherwise it starts the daemon **in the background** (port 4317), opens the app, and returns your terminal. The daemon outlives the launching shell on purpose — it hosts your Claude sessions, so closing the terminal must not kill them. Run it again any time to reopen the app; it won't start a second daemon.

```sh
eigenform           # launch (or reopen) the app — backgrounds the daemon
eigenform status    # is a daemon running? (pid + version)
eigenform upgrade   # brew upgrade eigenform, then move the daemon onto it, sessions and all
eigenform stop      # shut the daemon down (ends the sessions it hosts)
```

**Upgrades don't end sessions.** `eigenform upgrade` runs `brew upgrade eigenform`, then has the freshly installed binary take over the running daemon. `eigenform` alone does the take-over whenever it finds a daemon of another version running (say, after a plain `brew upgrade`). Built from a checkout, `just install && eigenform upgrade` does the same: a binary that isn't a Homebrew install skips brew, and `--local` skips it on purpose (dev builds share a version, so `eigenform` alone won't switch between them). The new binary starts as `eigenform daemon --take-over`, and the running daemon hands it the listening socket and every live pty's master over a Unix socket (`SCM_RIGHTS`), along with each session's screen, turn-hook state and parked outboxes. The claude processes never notice: their terminal never closes, a turn in progress keeps going, and open tabs reconnect to the same sessions. If the new daemon fails before it confirms, the old one picks up where it left off. Not carried: a plan review waiting in the pane (Claude Code falls back to its own prompt), and the daemon's command-line flags (the new one starts with the defaults). The first move onto this needs one last `eigenform stop && eigenform`, since older daemons can't hand off. Design: [`crates/daemon/src/handoff.rs`](crates/daemon/src/handoff.rs).

For a foreground daemon (dev, debugging, scripting) use the explicit `eigenform daemon` (`--port`, `--open`, `--cmd`, `--workspace`, `--dev`); there `Ctrl-C` stops it. Background logs go to `~/.eigenform/state/daemon.log`. The pty spawns your `$SHELL`; **`claude` is only ever launched from inside the app**, never by the daemon.

### Prerequisites

- **[Rust](https://rustup.rs)** toolchain (`cargo`) — builds the binary.
- **[Node](https://nodejs.org)** and **[pnpm](https://pnpm.io)** — only at build time, to bundle the frontend. `corepack enable` provides the pnpm version `webterm/package.json` pins.
- **[`just`](https://github.com/casey/just)** — a command runner. If you know `make`, `just` is the same idea: the [`justfile`](justfile) holds named recipes (`install`, `run`, `dev`, `test`) and `just <recipe>` runs one. It's simpler than `make` — recipes are plain shell, no tabs-vs-spaces, no build-graph. Install it with:

  ```sh
  cargo install just          # any platform (you already have cargo)
  # or: brew install just · apt install just · scoop install just
  ```

  Then `just --list` shows every recipe. `cargo install` builds a release binary with `--features embed-assets`, which is what makes it self-contained.

Prefer not to install `just`? The recipes are thin — run the underlying commands yourself:

```sh
cd webterm && pnpm install --frozen-lockfile && pnpm run build && cd ..   # = just build
cargo install --path crates/eigenform-cli --features embed-assets --locked   # = just install
```

### Alias `ef`

The binary is `eigenform`; most people alias it to `ef`. Add it to your shell rc:

```sh
echo 'alias ef=eigenform' >> ~/.zshrc   # or ~/.bashrc
source ~/.zshrc
```

Then `ef` launches the app and `ef daemon`, `ef sessions`, `ef surgery …` all work.

## Develop

```sh
just dev            # esbuild --watch + cargo-watch: edit .ts → browser reloads, .rs → daemon restarts
just run            # one-shot: build the app, run the daemon, open the browser
just test           # Rust workspace + webterm unit tests (never spawns claude)
just fmt            # rustfmt the workspace — CI rejects unformatted Rust
```

In a dev checkout the daemon serves the frontend from disk (`webterm/dist`), so you don't rebuild the binary to see UI changes — `just dev` rebuilds the bundle and live-reloads the page.

## Status

Early but running. The browser app — a full-fidelity terminal centerpiece with a session host, launcher, and transcript drawer — is implemented and self-contained via `just install`. The context-surgery, forest, render, skills, memory, and inspect crates are built and tested; the eigenform graph is still ahead. The original design is at [`docs/plans/2026-06-02-eigen-foundation-design.md`](docs/plans/2026-06-02-eigen-foundation-design.md), and spike notes (load-bearing empirical claims) live in [`notes/spikes/`](notes/spikes/).

## What this is

Three operations, one dialectic:

- **Fork** *negates* — context surgery on a session: branch, rewind, edit-then-fork, inject a synthetic turn.
- **Recent-work surfacing** *preserves* — a session forest indexed by project, time, keyword, and semantics.
- **Eigenform graph** *elevates* — a hypergraph whose edges name shared fixed-point structures across surface-disparate threads.

The Aleph is the failure mode (all-seeing as simultaneity = paralysis). Coarse-graining is the cure (all-seeing as recall = help). Every feature serves resumption, forking, recall, or reframing.

## What this is not

- Not a terminal multiplexer.
- Not a generic token dashboard.
- Not an SDK/`--print` engine. The interactive `claude` pty is the engine; everything else is off-path enrichment.

## How to read this repo

1. Start with [`docs/plans/2026-06-02-eigen-foundation-design.md`](docs/plans/2026-06-02-eigen-foundation-design.md).
2. Then [`notes/spikes/`](notes/spikes/) — what we've verified empirically, what's pending, what would falsify the design.
3. Then [`justfile`](justfile) — the canonical commands. Engine-touching targets are human-triggered.
