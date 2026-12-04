/**
 * roster.ts — Pure roster data layer: merges registry ptys + forest items into
 * a sorted, labelled list suitable for the sidebar.
 *
 * PURE: no fetch, no DOM, no Date.now(). Timestamp sorting is lexicographic on
 * ISO-8601 strings (rfc3339). This is correct because: rfc3339 timestamps are
 * monotonically comparable as ASCII strings when in the same UTC-offset
 * representation. The backend emits +00:00 offsets (not the "Z" short-form),
 * but both serialize identically to the same byte-order: lexicographic
 * comparison within a group (all same-offset) gives chronological order.
 *
 * STATE NOTES:
 * - Live rows use PtyState ("working"|"waiting"|"idle"|"exited") from the
 *   registry.  "waiting" appears only for active claude sessions.
 * - Disk-only forest rows use the state string from the JSONL (same union, but
 *   not guaranteed by the type — kept as `string` in RosterRow to stay honest).
 * - A forest row may carry live=true (claude running outside our registry).
 *   We CANNOT attach to such sessions, so they are NOT promoted to the live
 *   group. They appear in the forest (disk) group with their forest state
 *   preserved. This is intentional and documented.
 *
 * OVERRIDE KEYS (v1):
 * - Overrides are keyed by session uuid. UUID is the durable identifier.
 * - As a fallback, overrides may also be keyed by ptyId. This supports shell
 *   callers that only know the pty fd number before the uuid is resolved.
 * - When both keys are present in `overrides`, uuid wins.
 * - Rows without uuid (pty spawned but not yet reconciled) can accept a ptyId
 *   override. It only lives as long as the pty, so once the row learns its
 *   uuid, `adoptPtyOverrides` moves the name onto the uuid key.
 *
 * DUPLICATE UUID (fork weirdness / --resume twice):
 * - If two registry ptys claim the same uuid, the one with the higher
 *   lastActivity ISO string wins the merge slot (lexicographic = chronological
 *   for UTC rfc3339). The losing pty becomes an independent live row with its
 *   uuid cleared (to prevent re-merging) and is sorted in the live group by its
 *   own lastActivity.
 */

import { idMatches, matchesFacets, parseQuery, wordMatches, type Facets } from "./facets.ts";
import type { PtyInfo, ForestItem } from "./types.ts";

// ---------------------------------------------------------------------------
// Two orthogonal display channels (see docs/plans/2026-07-02-live-session-clarity)
// ---------------------------------------------------------------------------

/** Provenance of a row's live process — drives the dot's *fill*:
 *  eigenform = solid (attachable), external = hollow ring (live outside
 *  eigenform, not attachable), none = faint flat (no live process). */
export type Liveness = "eigenform" | "external" | "none";

/** Turn state — drives the dot's *color + animation*: working = assistant
 *  running (glows), waiting = your turn (pulses), idle = live but quiet. */
export type Activity = "working" | "waiting" | "idle";

/** Registry PtyState → activity. exited maps to idle (its liveness is none). */
export function ptyActivity(state: string): Activity {
  return state === "working" ? "working" : state === "waiting" ? "waiting" : "idle";
}

/** Forest SessionState → activity. ready = turn complete → "your turn"
 *  (waiting); recent is not live → idle (its liveness is none). */
export function forestActivity(state: string): Activity {
  return state === "working" ? "working" : state === "ready" ? "waiting" : "idle";
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface RosterRow {
  /** Stable rendering key: "pty:<id>" for registry rows, "uuid:<uuid>" for
   *  disk-only rows. After merge, the merged row uses "pty:<id>" (live wins). */
  key: string;
  label: string;
  cwdChip: string;
  /** Full cwd path when known (live pty cwd, else forest cwd). Drives the
   *  terminal-header breadcrumb; cwdChip remains the short rail chip. */
  cwd?: string;
  /** State string. For live rows: PtyState. For disk-only rows: forest state
   *  string. Kept as string (not a union) to stay honest about provenance. */
  state: string;
  /** True when this row is backed by a live registry pty. Forest-only rows with
   *  forest.live=true are NOT promoted — they remain live=false in the roster.
   *  This governs attach/launch eligibility; for the *display* provenance
   *  (eigenform vs external vs dead) use `liveness` instead. */
  live: boolean;
  /** Display provenance for the status dot's fill. eigenform = attachable pty,
   *  external = claude running outside eigenform, none = no live process. */
  liveness: Liveness;
  /** Display turn-state for the status dot's color + glow. Normalised from the
   *  registry PtyState or the forest SessionState (mismatched vocabularies). */
  activity: Activity;
  ptyId?: string;
  /**
   * Session uuid, if known. Absent (undefined) when the pty has not yet been
   * reconciled to a session uuid. Note: PtyInfo.uuid is null (from the registry
   * JSON); RosterRow normalises this to undefined-when-absent. Renderers should
   * use truthiness (`if (row.uuid)`) to guard uuid-dependent actions.
   */
  uuid?: string;
  /** ISO-8601 string shown as the row's relative-recency text and used for
   *  age-group bucketing. For live rows: when you last used it (lastUsed), which
   *  also sorts the live group. For disk-only rows:
   *  recency from forest, which also sorts the disk group (lexicographic
   *  comparison is chronological here because all timestamps share the same
   *  +00:00 UTC offset from the backend). */
  recency: string;
  /** Approximate turn count for at-a-glance triage: the length of the forest
   *  activity spark (one entry per completed turn). Absent for live-only rows
   *  with no matching forest item (no transcript on disk yet). Rendered as
   *  `~N` to signal it is approximate, not the exact grouped-exchange count. */
  msgCount?: number;
  /** Present (true) iff the session was launched headless (`claude -p`, SDK). */
  headless?: true;
  /** Present ("codex") for a Codex CLI thread; absent for Claude sessions. */
  engine?: "codex";
  /** The name other Claude sessions message this one by, while it runs. */
  peer?: string;
  /** What the session worked on / mentioned (forest digest), for search. */
  facets?: Facets;
}

// ---------------------------------------------------------------------------
// deriveLabel input
// ---------------------------------------------------------------------------

export interface LabelInput {
  aiTitle?: string | null;
  cwd?: string | null;
  firstPrompt?: string | null;
  override?: string | null;
}

// Max length for firstPrompt snippet before truncation with ellipsis.
// 40 chars chosen as a comfortable sidebar width budget — document: callers
// may want to re-truncate for their display context.
const SNIPPET_MAX = 40;

/** Return the basename of a path, or "" for null/root paths. */
function basename(cwd: string | null): string {
  if (!cwd) return "";
  const trimmed = cwd.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return base;
}

// ---------------------------------------------------------------------------
// deriveLabel
// ---------------------------------------------------------------------------

/**
 * Derive a display label from available session metadata.
 *
 * Degradation chain (highest to lowest priority):
 *   override → aiTitle → cwd basename → firstPrompt snippet → "new session"
 *
 * firstPrompt is trimmed and capped at SNIPPET_MAX (40) chars with "..."
 * appended if truncated.
 */
export function deriveLabel(input: LabelInput): string {
  // 1. User override beats everything.
  if (input.override) return input.override;

  // 2. AI-generated title from the JSONL transcript.
  if (input.aiTitle) return input.aiTitle;

  // 3. CWD basename.
  if (input.cwd) {
    const base = basename(input.cwd);
    if (base) return base;
    // cwd="/" produces empty base — fall through.
  }

  // 4. First-prompt snippet.
  if (input.firstPrompt) {
    const s = input.firstPrompt.trim();
    if (s) {
      return s.length > SNIPPET_MAX ? s.slice(0, SNIPPET_MAX) + "..." : s;
    }
  }

  // 5. Final fallback.
  return "new session";
}

// ---------------------------------------------------------------------------
// buildRoster helpers
// ---------------------------------------------------------------------------

/** Return the cwd basename for a sidebar chip, or "" for null/root. */
function cwdChip(cwd: string | null): string {
  return basename(cwd);
}

/** Descending compare for pty ids — u64s serialized as decimal strings, so
 *  compare by length before bytes ("10" must sort above "9"). */
function idDesc(a: string, b: string): number {
  if (a.length !== b.length) return b.length - a.length;
  return a > b ? -1 : a < b ? 1 : 0;
}

/** When a person last used a live pty: lastInput (for a claude with turn hooks, its
 *  last prompt). Null means no prompt since it was spawned here, so opening a session to
 *  read it doesn't move it: its transcript's own recency stands, else the spawn. */
function lastUsed(p: PtyInfo, forest: ForestItem | undefined): string {
  return p.lastInput ?? forest?.recency ?? p.spawnedAt;
}

// ---------------------------------------------------------------------------
// buildRoster
// ---------------------------------------------------------------------------

/**
 * Build a sorted roster from live registry ptys + disk forest items.
 *
 * Ordering:
 *   1. Live (registry-backed) rows first, sorted by last use DESC: lastInput
 *      (the daemon stamps it when a person types into the pty, or for a claude
 *      with turn hooks, when a prompt goes in; null → the transcript's recency,
 *      else spawnedAt), ties
 *      by spawnedAt DESC then pty id DESC. Deliberately NOT lastActivity: the
 *      daemon stamps that on every pty output chunk, and a live claude TUI
 *      emits output near-constantly (spinner frames, status repaints) — sorting
 *      on it made rows leapfrog on every roster poll. lastInput only moves when
 *      you act, so the session you just used rises and the rest hold still;
 *      the status dots carry the activity signal.
 *   2. Disk-only (forest) rows second, sorted by recency DESC.
 *
 * Merge: a pty row and a forest row sharing the same uuid are collapsed into
 * one row. The live/registry side wins for state and ptyId; the forest side
 * contributes aiTitle (since AI titles live in the JSONL, not the registry).
 * CWD prefers the pty side (live, current) over the forest side.
 */
export function buildRoster(
  ptys: PtyInfo[],
  forest: ForestItem[],
  overrides: Record<string, string>,
): RosterRow[] {
  // ------------------------------------------------------------------
  // Step 1: Resolve duplicate-uuid ptys.
  //   Group ptys by uuid. For each uuid with multiple claimants, the one with
  //   the highest lastActivity wins; the rest have their uuid cleared.
  // ------------------------------------------------------------------
  interface MutablePty {
    info: PtyInfo;
    uuid: string | null; // may be cleared if this pty lost a uuid contest
  }

  const byUuid = new Map<string, PtyInfo[]>();
  for (const p of ptys) {
    if (p.uuid !== null) {
      const bucket = byUuid.get(p.uuid);
      if (bucket) {
        bucket.push(p);
      } else {
        byUuid.set(p.uuid, [p]);
      }
    }
  }

  const mutPtys: MutablePty[] = ptys.map((p) => ({ info: p, uuid: p.uuid }));

  // For each contested uuid: sort bucket by lastActivity DESC, winner = first.
  for (const [uuid, bucket] of byUuid.entries()) {
    if (bucket.length <= 1) continue;
    // Sort descending by lastActivity (ISO strings compare correctly as ASCII).
    bucket.sort((a, b) => (a.lastActivity > b.lastActivity ? -1 : a.lastActivity < b.lastActivity ? 1 : 0));
    const winnerId = bucket[0]!.id;
    // Clear uuid from all losers.
    for (const mp of mutPtys) {
      if (mp.uuid === uuid && mp.info.id !== winnerId) {
        mp.uuid = null;
      }
    }
  }

  // ------------------------------------------------------------------
  // Step 2: Build a uuid→ForestItem map for merge lookup.
  // ------------------------------------------------------------------
  const forestByUuid = new Map<string, ForestItem>();
  for (const fi of forest) {
    forestByUuid.set(fi.uuid, fi);
  }

  // Track which forest uuids have been merged so we don't emit them again.
  const mergedForestUuids = new Set<string>();

  // ------------------------------------------------------------------
  // Step 3: Emit live (registry-backed) rows, last-used first (ties by spawn
  // order, then id). Sorting the inputs up front keeps the emit loop's
  // output order canonical — no post-sort on a churning timestamp.
  // ------------------------------------------------------------------
  const desc = (a: string, b: string) => (a > b ? -1 : a < b ? 1 : 0);
  const forestOf = (uuid: string | null) => (uuid === null ? undefined : forestByUuid.get(uuid));
  mutPtys.sort(
    (a, b) =>
      desc(lastUsed(a.info, forestOf(a.uuid)), lastUsed(b.info, forestOf(b.uuid))) ||
      desc(a.info.spawnedAt, b.info.spawnedAt) ||
      idDesc(a.info.id, b.info.id),
  );

  const liveRows: RosterRow[] = [];

  for (const mp of mutPtys) {
    const p = mp.info;
    const resolvedUuid = mp.uuid;

    // Attempt merge with a forest item of the same uuid.
    let aiTitle: string | null = null;
    let forestCwd: string | null = null;
    let sparkCount: number | null = null;
    let headless = false;
    let engine: "codex" | undefined;
    let peer: string | null | undefined;
    let facets: Facets | undefined;
    if (resolvedUuid !== null) {
      const fi = forestByUuid.get(resolvedUuid);
      if (fi) {
        aiTitle = fi.title;
        forestCwd = fi.cwd;
        sparkCount = fi.spark.length;
        headless = fi.headless === true;
        engine = fi.engine;
        peer = fi.peer;
        facets = fi.facets;
        mergedForestUuids.add(resolvedUuid);
      }
    }

    // Choose cwd: pty (live) preferred, forest as fallback.
    const effectiveCwd = p.cwd ?? forestCwd;

    // Resolve override: uuid key first, ptyId key as fallback.
    const overrideVal =
      (resolvedUuid !== null ? overrides[resolvedUuid] : undefined) ??
      overrides[p.id] ??
      null;

    const label = deriveLabel({
      aiTitle,
      cwd: effectiveCwd,
      override: overrideVal,
    });

    const row: RosterRow = {
      key: `pty:${p.id}`,
      label,
      cwdChip: cwdChip(effectiveCwd),
      state: p.state,
      live: true,
      // An exited pty has no live process → dead provenance; otherwise it is an
      // attachable eigenform session.
      liveness: p.state === "exited" ? "none" : "eigenform",
      activity: ptyActivity(p.state),
      ptyId: p.id,
      recency: lastUsed(p, forestOf(resolvedUuid)),
    };
    if (effectiveCwd !== null) {
      row.cwd = effectiveCwd;
    }
    if (resolvedUuid !== null) {
      row.uuid = resolvedUuid;
    }
    if (sparkCount !== null) {
      row.msgCount = sparkCount;
    }
    if (headless) {
      row.headless = true;
    }
    if (engine) {
      row.engine = engine;
    }
    if (peer) {
      row.peer = peer;
    }
    if (facets) {
      row.facets = facets;
    }

    liveRows.push(row);
  }

  // ------------------------------------------------------------------
  // Step 4: Emit disk-only (forest) rows.
  //   Includes forest rows with live=true that have no matching registry pty
  //   — we cannot attach to them, so they remain in the disk group.
  // ------------------------------------------------------------------
  const diskRows: RosterRow[] = [];

  for (const fi of forest) {
    if (mergedForestUuids.has(fi.uuid)) continue; // already merged

    const overrideVal = overrides[fi.uuid] ?? null;
    const label = deriveLabel({
      aiTitle: fi.title,
      cwd: fi.cwd,
      override: overrideVal,
    });

    const row: RosterRow = {
      key: `uuid:${fi.uuid}`,
      label,
      cwdChip: cwdChip(fi.cwd),
      cwd: fi.cwd,
      state: fi.state,
      // NOTE: forest.live=true here means claude is running outside our
      // registry. We cannot attach, so this row is live=false in the roster —
      // but for display it is a distinct "external" provenance (a live process
      // we don't own), not dead. `recent` (forest.live=false) is truly dead.
      live: false,
      liveness: fi.live ? "external" : "none",
      activity: forestActivity(fi.state),
      uuid: fi.uuid,
      recency: fi.recency,
      msgCount: fi.spark.length,
    };
    if (fi.headless) row.headless = true;
    if (fi.engine) row.engine = fi.engine;
    if (fi.peer) row.peer = fi.peer;
    if (fi.facets) row.facets = fi.facets;
    diskRows.push(row);
  }

  // Sort disk rows: most-recent recency first.
  diskRows.sort((a, b) =>
    a.recency > b.recency ? -1 : a.recency < b.recency ? 1 : 0,
  );

  return [...liveRows, ...diskRows];
}

/**
 * Move ptyId-keyed overrides onto the session uuid once a row knows both.
 *
 * A fresh session renamed before its transcript exists has no uuid yet, so the
 * rail keys the name by ptyId. That key dies with the pty: after it exits (or
 * the daemon restarts) the session is a forest row, looked up by uuid only, and
 * the name would revert to the AI title. Mutates `overrides`; returns true when
 * anything changed so the caller can persist.
 *
 * An existing uuid override wins and the ptyId entry is just dropped: a ptyId
 * rename can only predate the uuid, so the uuid one is the newer name.
 */
export function adoptPtyOverrides(
  rows: readonly RosterRow[],
  overrides: Record<string, string>,
): boolean {
  let changed = false;
  for (const row of rows) {
    if (!row.uuid || !row.ptyId || !(row.ptyId in overrides)) continue;
    if (!(row.uuid in overrides)) overrides[row.uuid] = overrides[row.ptyId]!;
    delete overrides[row.ptyId];
    changed = true;
  }
  return changed;
}

/**
 * The rail's search: rows where every plain word of `query` is in the label or cwd
 * chip, the peer name, or starts the session uuid, and whose session satisfies every facet term (`pr:56`, `~repo:app`…,
 * see facets.ts). Case-insensitive; order is kept.
 */
export function filterRows(rows: readonly RosterRow[], query: string): RosterRow[] {
  const { words, facets } = parseQuery(query);
  return rows.filter((r) => {
    const hay = `${r.label}\n${r.cwdChip}`.toLowerCase();
    return (
      words.every((w) => wordMatches(w, hay, r.facets) || idMatches(w, r.uuid, r.peer)) &&
      matchesFacets(facets, r.facets)
    );
  });
}
