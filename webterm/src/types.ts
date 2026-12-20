// Wire types for the eigenform-daemon HTTP/WS API.
// Each type mirrors serde's actual output field-for-field — do not diverge.

import type { Facets } from "./facets.ts";

/**
 * One row from GET /api/candidates.
 * - `path`: absolute directory path.
 * - `recent`: true when this path comes from a recent eigenform session.
 */
export interface Candidate {
  path: string;
  recent: boolean;
}

/** State taxonomy from Task 1.9; matches `SessionState::as_str()` exactly. */
export type PtyState = "working" | "waiting" | "idle" | "exited";

/**
 * One row from `GET /api/pty`.
 * - `id`: u64 serialised as a string (JS Number cannot hold u64 exactly).
 * - `cwd`: None when the pty was spawned without a working directory → null.
 * - `uuid`: None until the JSONL watcher or reconcile detects the session → null.
 * - `spawnedAt` / `lastActivity` / `lastInput`: ISO-8601 (rfc3339).
 * - `repo`: the repository the cwd belongs to (the folder holding its common git dir,
 *   shared by all its worktrees); null outside git. Optional for older daemons.
 * - `lastInput`: when a person last typed into the pty (spawn counts); for a claude
 *   with turn hooks, when a prompt last went in, null before the first. Optional so an
 *   older daemon that doesn't report it still parses.
 */
export interface PtyInfo {
  id: string;
  cwd: string | null;
  uuid: string | null;
  state: PtyState;
  spawnedAt: string;
  lastActivity: string;
  lastInput?: string | null;
  repo?: string | null;
}

/**
 * One row from `GET /api/forest`.
 * - `title`: None for sessions whose transcript has no first-user-turn yet → null.
 * - `cwd`: always present (PathBuf.display()).
 * - `recency`: ISO-8601 rfc3339.
 * - `state`: SessionState::as_str() — same union as PtyState but not guaranteed identical.
 * - `spark`: Vec<u32> serialised as a JSON number array.
 */
export interface ForestItem {
  uuid: string;
  title: string | null;
  cwd: string;
  recency: string;
  live: boolean;
  state: string;
  spark: number[];
  /** Launched non-interactively (`claude -p`, an Agent SDK host). */
  headless?: boolean;
  /** The live process's pid; null for dead sessions. For a Codex thread, the pid
   *  holding its writer lock. */
  pid?: number | null;
  /** Live Claude sessions: the name peers message it by (`app-dd`). */
  peer?: string | null;
  /** Present ("codex") for an OpenAI Codex CLI thread; absent for Claude sessions. */
  engine?: "codex";
  /** Live Claude sessions only: when a person last sent it a prompt. Null when none
   *  was found near the end of the transcript. */
  lastPromptAt?: string | null;
  /** Live Claude sessions only: the last real assistant row's timestamp — when the
   *  prompt cache was last touched. Null when there is no response yet. */
  cacheAt?: string | null;
  /** The TTL (seconds) Claude Code cached at, from the transcript's usage; null
   *  when the tail didn't say. */
  cacheTtl?: number | null;
  /** Claude only: repos/PRs/issues/branches the session worked on or mentioned,
   *  from the daemon's session digest. See facets.ts for the search grammar. */
  facets?: Facets;
  /** Codex only: last model the thread ran on. */
  model?: string | null;
  /** Codex only: the thread it was forked from / spawned by, when Codex recorded one. */
  parent?: string | null;
}

/**
 * One row from `GET /api/claims` — a `~/.claude/sessions/<pid>.json` claim that a
 * session is running, judged against the process table:
 * - `health`: alive = the process is running; dead = pid gone, claim left behind;
 *   reused = pid alive but now a different process (a ghost claim).
 * - `startedAt`: epoch ms.
 * - `ptyId`: the eigenform pty hosting this process, if any.
 */
export interface Claim {
  pid: number;
  sessionId: string;
  cwd: string | null;
  startedAt: number | null;
  kind: string | null;
  entrypoint: string | null;
  status: string | null;
  name: string | null;
  title: string | null;
  health: "alive" | "dead" | "reused";
  headless: boolean;
  ptyId: string | null;
}

/**
 * One structured observability event from `GET /api/events` and the
 * `/api/events/stream` SSE. Mirrors the daemon `events::Event` serde shape.
 * - `seq`: monotonic sequence number (1-based) — dedup + `?since=<seq>` paging.
 * - `at`: ISO-8601 UTC timestamp.
 * - `kind`: kebab-case event kind, deliberately open-ended (future branches add
 *   new kinds without a schema change), so treat it as an arbitrary string.
 * - `data`: arbitrary payload, usually carrying `ptyId` and/or session `uuid`.
 */
export interface EventRecord {
  seq: number;
  at: string;
  kind: string;
  data: Record<string, unknown>;
}
