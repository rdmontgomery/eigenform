// Tests for the roster data layer — pure merge + label derivation.
// Run: `node --test` (native TS via --experimental-strip-types in Node 22+).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  adoptPtyOverrides,
  buildRoster,
  deriveLabel,
  ptyActivity,
  forestActivity,
} from "./roster.ts";
import type { PtyInfo, ForestItem } from "./types.ts";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function pty(overrides: Partial<PtyInfo> & { id: string }): PtyInfo {
  return {
    cwd: "/home/user/proj",
    uuid: null,
    state: "idle",
    spawnedAt: "2026-06-11T10:00:00Z",
    lastActivity: "2026-06-11T10:00:00Z",
    ...overrides,
  };
}

function forest(overrides: Partial<ForestItem> & { uuid: string }): ForestItem {
  return {
    title: null,
    cwd: "/home/user/proj",
    recency: "2026-06-11T09:00:00Z",
    live: false,
    state: "idle",
    spark: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// deriveLabel
// ---------------------------------------------------------------------------

test("label degrades: aiTitle -> cwd basename -> first-prompt snippet -> 'new session'", () => {
  assert.equal(
    deriveLabel({ aiTitle: "Fix the parser", cwd: "/h/p/eigen" }),
    "Fix the parser",
  );
  assert.equal(deriveLabel({ cwd: "/h/p/eigen" }), "eigen");
  assert.equal(
    deriveLabel({ firstPrompt: "please look at..." }),
    "please look at...",
  );
  assert.equal(deriveLabel({}), "new session");
});

test("label: null cwd handled gracefully", () => {
  assert.equal(deriveLabel({ cwd: null }), "new session");
});

test("label: empty cwd basename falls through to next tier", () => {
  // cwd="/" has no basename — falls through to firstPrompt then fallback
  assert.equal(deriveLabel({ cwd: "/" }), "new session");
  assert.equal(deriveLabel({ cwd: "/", firstPrompt: "hi" }), "hi");
});

test("label: firstPrompt is trimmed and capped at 40 chars with ellipsis", () => {
  const long = "a".repeat(50);
  const result = deriveLabel({ firstPrompt: long });
  assert.equal(result.length, 43); // 40 chars + "..."
  assert.ok(result.endsWith("..."));

  const short = "short prompt";
  assert.equal(deriveLabel({ firstPrompt: short }), short);

  const exactly40 = "b".repeat(40);
  assert.equal(deriveLabel({ firstPrompt: exactly40 }), exactly40); // no ellipsis
});

test("label: firstPrompt trims leading/trailing whitespace before capping", () => {
  assert.equal(deriveLabel({ firstPrompt: "  trimmed  " }), "trimmed");
});

test("user override beats every derived label", () => {
  // override provided via buildRoster; test through deriveLabel's override param
  assert.equal(
    deriveLabel({ aiTitle: "Fix the parser", cwd: "/h/p/eigen", override: "My session" }),
    "My session",
  );
  assert.equal(deriveLabel({ override: "Custom name" }), "Custom name");
});

// ---------------------------------------------------------------------------
// buildRoster — msgCount (approximate turn count from the spark)
// ---------------------------------------------------------------------------

test("forest-only row carries msgCount from spark length", () => {
  const rows = buildRoster([], [forest({ uuid: "aaa", spark: [1, 2, 3] })], {});
  assert.equal(rows[0]!.msgCount, 3);
});

test("live row merged with a forest item inherits its spark count", () => {
  const ptys: PtyInfo[] = [pty({ id: "1", uuid: "aaa" })];
  const forestItems: ForestItem[] = [forest({ uuid: "aaa", spark: [9, 9] })];
  const rows = buildRoster(ptys, forestItems, {});
  assert.equal(rows[0]!.live, true);
  assert.equal(rows[0]!.msgCount, 2);
});

test("live-only row with no forest match has no msgCount", () => {
  const rows = buildRoster([pty({ id: "1", uuid: null })], [], {});
  assert.equal(rows[0]!.msgCount, undefined);
});

// ---------------------------------------------------------------------------
// buildRoster — ordering
// ---------------------------------------------------------------------------

test("live ptys sort above recent forest rows", () => {
  const ptys: PtyInfo[] = [
    pty({ id: "1", uuid: null, lastActivity: "2026-06-11T08:00:00Z" }),
  ];
  const forestItems: ForestItem[] = [
    forest({ uuid: "aaa", recency: "2026-06-11T10:00:00Z" }), // newer than pty
  ];
  const rows = buildRoster(ptys, forestItems, {});
  assert.equal(rows[0]!.live, true, "live pty row should come first");
  assert.equal(rows[1]!.live, false, "forest-only row should come second");
});

test("within live group, the session you typed into last is on top", () => {
  // Spawn order says 2,3,1; input says 1 was used most recently.
  const ptys: PtyInfo[] = [
    pty({ id: "1", uuid: null, spawnedAt: "2026-06-11T08:00:00Z", lastInput: "2026-06-11T12:00:00Z" }),
    pty({ id: "2", uuid: null, spawnedAt: "2026-06-11T10:00:00Z", lastInput: "2026-06-11T10:00:00Z" }),
    pty({ id: "3", uuid: null, spawnedAt: "2026-06-11T09:00:00Z", lastInput: "2026-06-11T11:00:00Z" }),
  ];
  const rows = buildRoster(ptys, [], {});
  assert.deepEqual(rows.map((r) => r.ptyId), ["1", "3", "2"]);
  assert.equal(rows[0]!.recency, "2026-06-11T12:00:00Z", "recency shows last use");
});

test("a claude opened just to read it keeps its transcript's time, not its spawn", () => {
  // pty 1 was resumed a moment ago but no prompt went in (lastInput null); pty 2 got a
  // prompt an hour before that resume. The resumed one sits at its transcript's time.
  const ptys: PtyInfo[] = [
    pty({ id: "1", uuid: "old", spawnedAt: "2026-06-11T12:00:00Z", lastInput: null }),
    pty({ id: "2", uuid: "busy", spawnedAt: "2026-06-11T08:00:00Z", lastInput: "2026-06-11T11:00:00Z" }),
  ];
  const rows = buildRoster(ptys, [forest({ uuid: "old", recency: "2026-06-10T09:00:00Z" })], {});
  assert.deepEqual(rows.map((r) => r.ptyId), ["2", "1"]);
  assert.equal(rows[1]!.recency, "2026-06-10T09:00:00Z");
});

test("within live group, rows do NOT sort by lastActivity", () => {
  // lastActivity churns on every pty output chunk (spinner frames), so sorting
  // on it made live rows leapfrog on each poll. Same input time → spawn order.
  const ptys: PtyInfo[] = [
    pty({ id: "1", uuid: null, spawnedAt: "2026-06-11T08:00:00Z", lastInput: "2026-06-11T11:00:00Z", lastActivity: "2026-06-11T12:00:03Z" }),
    pty({ id: "2", uuid: null, spawnedAt: "2026-06-11T10:00:00Z", lastInput: "2026-06-11T11:00:00Z", lastActivity: "2026-06-11T12:00:01Z" }),
    pty({ id: "3", uuid: null, spawnedAt: "2026-06-11T09:00:00Z", lastInput: "2026-06-11T11:00:00Z", lastActivity: "2026-06-11T12:00:02Z" }),
  ];
  const rows = buildRoster(ptys, [], {});
  assert.deepEqual(rows.map((r) => r.ptyId), ["2", "3", "1"]);
});

test("without lastInput (older daemon), live rows fall back to spawn order", () => {
  const ptys: PtyInfo[] = [
    pty({ id: "1", uuid: null, spawnedAt: "2026-06-11T08:00:00Z", lastActivity: "2026-06-11T12:00:03Z" }),
    pty({ id: "2", uuid: null, spawnedAt: "2026-06-11T10:00:00Z", lastActivity: "2026-06-11T12:00:01Z" }),
  ];
  const rows = buildRoster(ptys, [], {});
  assert.deepEqual(rows.map((r) => r.ptyId), ["2", "1"]);
  assert.equal(rows[0]!.recency, "2026-06-11T10:00:00Z");
});

test("live group order is stable when only lastActivity changes between polls", () => {
  const at = (last1: string, last2: string): PtyInfo[] => [
    pty({ id: "1", uuid: null, spawnedAt: "2026-06-11T08:00:00Z", lastActivity: last1 }),
    pty({ id: "2", uuid: null, spawnedAt: "2026-06-11T09:00:00Z", lastActivity: last2 }),
  ];
  const poll1 = buildRoster(at("2026-06-11T12:00:00Z", "2026-06-11T12:00:01Z"), [], {});
  const poll2 = buildRoster(at("2026-06-11T12:00:04Z", "2026-06-11T12:00:03Z"), [], {});
  assert.deepEqual(
    poll1.map((r) => r.ptyId),
    poll2.map((r) => r.ptyId),
  );
});

test("live group spawnedAt ties break by pty id, numerically descending", () => {
  // Same spawn instant; "10" must sort above "9" (length-aware compare, not lex).
  const ptys: PtyInfo[] = [
    pty({ id: "9", uuid: null }),
    pty({ id: "10", uuid: null }),
  ];
  const rows = buildRoster(ptys, [], {});
  assert.equal(rows[0]!.ptyId, "10");
  assert.equal(rows[1]!.ptyId, "9");
});

test("within forest group, rows sort by recency most-recent-first", () => {
  const forestItems: ForestItem[] = [
    forest({ uuid: "aaa", recency: "2026-06-11T08:00:00Z" }),
    forest({ uuid: "bbb", recency: "2026-06-11T10:00:00Z" }),
    forest({ uuid: "ccc", recency: "2026-06-11T09:00:00Z" }),
  ];
  const rows = buildRoster([], forestItems, {});
  assert.equal(rows[0]!.uuid, "bbb");
  assert.equal(rows[1]!.uuid, "ccc");
  assert.equal(rows[2]!.uuid, "aaa");
});

// ---------------------------------------------------------------------------
// buildRoster — merge by uuid
// ---------------------------------------------------------------------------

test("a forest row with the same uuid as a pty merges into one row (live wins)", () => {
  const ptys: PtyInfo[] = [
    pty({ id: "42", uuid: "shared-uuid", state: "working" }),
  ];
  const forestItems: ForestItem[] = [
    forest({ uuid: "shared-uuid", title: "AI Title From JSONL", state: "idle" }),
  ];
  const rows = buildRoster(ptys, forestItems, {});
  assert.equal(rows.length, 1, "should produce one merged row");
  assert.equal(rows[0]!.ptyId, "42", "ptyId comes from registry");
  assert.equal(rows[0]!.uuid, "shared-uuid");
  assert.equal(rows[0]!.live, true);
  assert.equal(rows[0]!.state, "working", "live state wins for active pty");
  assert.equal(rows[0]!.label, "AI Title From JSONL", "aiTitle from forest side");
});

test("pty rows without uuid do not merge with any forest row", () => {
  const ptys: PtyInfo[] = [pty({ id: "1", uuid: null })];
  const forestItems: ForestItem[] = [
    forest({ uuid: "some-uuid" }),
  ];
  const rows = buildRoster(ptys, forestItems, {});
  assert.equal(rows.length, 2, "no merge when pty has no uuid");
});

test("forest row with live=true and no registry pty stays in forest group (not merged)", () => {
  // A forest row can claim live=true (claude running outside our registry).
  // We cannot attach to it so it stays in the disk/forest group.
  const forestItems: ForestItem[] = [
    forest({ uuid: "live-outside", live: true, state: "working" }),
    forest({ uuid: "normal", live: false }),
  ];
  const rows = buildRoster([], forestItems, {});
  // Both should be in forest group (no registry ptys)
  assert.equal(rows.every((r) => r.live === false), true,
    "forest-only rows are never promoted to live group even if forest.live=true");
  // But their state is preserved
  const liveRow = rows.find((r) => r.uuid === "live-outside");
  assert.ok(liveRow !== undefined);
  assert.equal(liveRow.state, "working");
});

// ---------------------------------------------------------------------------
// buildRoster — duplicate uuid (two ptys claiming same uuid)
// ---------------------------------------------------------------------------

test("two ptys claiming the same uuid: most-recently-active wins, other becomes unattached live row", () => {
  // Fork weirdness / --resume twice. Deterministic rule: the pty with the
  // higher lastActivity ISO string wins the merge slot; the other remains as
  // an independent live row (uuid cleared so it doesn't re-merge).
  const ptys: PtyInfo[] = [
    pty({ id: "10", uuid: "dup-uuid", lastActivity: "2026-06-11T09:00:00Z" }),
    pty({ id: "20", uuid: "dup-uuid", lastActivity: "2026-06-11T10:00:00Z" }), // newer wins
  ];
  const forestItems: ForestItem[] = [
    forest({ uuid: "dup-uuid", title: "From Forest" }),
  ];
  const rows = buildRoster(ptys, forestItems, {});
  // Should be 2 rows: winner (merged with forest) + loser (unattached live)
  assert.equal(rows.length, 2);
  const winner = rows.find((r) => r.uuid === "dup-uuid");
  assert.ok(winner !== undefined, "merged row retains the uuid");
  assert.equal(winner.ptyId, "20", "newer pty wins the merge");
  assert.equal(winner.label, "From Forest");
  const loser = rows.find((r) => r.ptyId === "10");
  assert.ok(loser !== undefined);
  assert.equal(loser.uuid, undefined, "loser's uuid cleared to avoid re-merge");
  assert.equal(loser.live, true, "loser is still a live row");
});

// ---------------------------------------------------------------------------
// buildRoster — overrides
// ---------------------------------------------------------------------------

test("override keyed by uuid takes precedence over derived label", () => {
  const forestItems: ForestItem[] = [
    forest({ uuid: "my-uuid", title: "AI Title" }),
  ];
  const rows = buildRoster([], forestItems, { "my-uuid": "My Custom Name" });
  assert.equal(rows[0]!.label, "My Custom Name");
});

test("override keyed by ptyId is used when uuid is unavailable", () => {
  // v1 limitation: pty rows without uuid can't be renamed durably via uuid key.
  // Shell may key overrides by ptyId as a fallback — we support both, uuid first.
  const ptys: PtyInfo[] = [pty({ id: "99", uuid: null })];
  const rows = buildRoster(ptys, [], { "99": "Pty Override" });
  assert.equal(rows[0]!.label, "Pty Override");
});

test("uuid override beats ptyId override when both present", () => {
  const ptys: PtyInfo[] = [pty({ id: "99", uuid: "my-uuid" })];
  const rows = buildRoster(ptys, [], { "my-uuid": "By UUID", "99": "By PtyId" });
  assert.equal(rows[0]!.label, "By UUID");
});

// ---------------------------------------------------------------------------
// buildRoster — cwdChip
// ---------------------------------------------------------------------------

test("cwdChip is basename of cwd, empty string for null cwd", () => {
  const ptys: PtyInfo[] = [
    pty({ id: "1", cwd: "/home/user/myproject", uuid: null }),
    pty({ id: "2", cwd: null, uuid: null }),
  ];
  const rows = buildRoster(ptys, [], {});
  const r1 = rows.find((r) => r.ptyId === "1");
  const r2 = rows.find((r) => r.ptyId === "2");
  assert.equal(r1!.cwdChip, "myproject");
  assert.equal(r2!.cwdChip, "");
});

// ---------------------------------------------------------------------------
// buildRoster — key uniqueness
// ---------------------------------------------------------------------------

test("every row has a unique key", () => {
  const ptys: PtyInfo[] = [
    pty({ id: "1", uuid: "uuid-a" }),
    pty({ id: "2", uuid: null }),
  ];
  const forestItems: ForestItem[] = [
    forest({ uuid: "uuid-b" }),
    forest({ uuid: "uuid-a" }), // merges with pty 1
  ];
  const rows = buildRoster(ptys, forestItems, {});
  const keys = rows.map((r) => r.key);
  const unique = new Set(keys);
  assert.equal(unique.size, keys.length, "all keys must be unique");
});

// ---------------------------------------------------------------------------
// liveness + activity — the two display channels
// ---------------------------------------------------------------------------

test("ptyActivity maps registry states (exited → idle)", () => {
  assert.equal(ptyActivity("working"), "working");
  assert.equal(ptyActivity("waiting"), "waiting");
  assert.equal(ptyActivity("idle"), "idle");
  assert.equal(ptyActivity("exited"), "idle");
});

test("forestActivity maps forest states (ready → waiting, recent → idle)", () => {
  assert.equal(forestActivity("working"), "working");
  assert.equal(forestActivity("ready"), "waiting");
  assert.equal(forestActivity("recent"), "idle");
});

test("registry rows are eigenform provenance; exited pty is dead", () => {
  const rows = buildRoster(
    [
      pty({ id: "1", state: "working" }),
      pty({ id: "2", state: "waiting" }),
      pty({ id: "3", state: "idle" }),
      pty({ id: "4", state: "exited" }),
    ],
    [],
    {},
  );
  const byId = new Map(rows.map((r) => [r.ptyId, r]));
  assert.equal(byId.get("1")!.liveness, "eigenform");
  assert.equal(byId.get("1")!.activity, "working");
  assert.equal(byId.get("2")!.liveness, "eigenform");
  assert.equal(byId.get("2")!.activity, "waiting");
  assert.equal(byId.get("3")!.liveness, "eigenform");
  assert.equal(byId.get("3")!.activity, "idle");
  // exited pty: still a live=true registry row, but no live process → dead dot.
  assert.equal(byId.get("4")!.live, true);
  assert.equal(byId.get("4")!.liveness, "none");
  assert.equal(byId.get("4")!.activity, "idle");
});

test("forest row running outside eigenform is external, not dead", () => {
  const rows = buildRoster(
    [],
    [
      forest({ uuid: "ext-run", live: true, state: "working" }),
      forest({ uuid: "ext-ready", live: true, state: "ready" }),
      forest({ uuid: "dead", live: false, state: "recent" }),
    ],
    {},
  );
  const byUuid = new Map(rows.map((r) => [r.uuid, r]));
  // live-outside sessions: not attachable (live=false) but external provenance.
  assert.equal(byUuid.get("ext-run")!.live, false);
  assert.equal(byUuid.get("ext-run")!.liveness, "external");
  assert.equal(byUuid.get("ext-run")!.activity, "working");
  assert.equal(byUuid.get("ext-ready")!.liveness, "external");
  assert.equal(byUuid.get("ext-ready")!.activity, "waiting");
  // recent (not live) → dead.
  assert.equal(byUuid.get("dead")!.liveness, "none");
  assert.equal(byUuid.get("dead")!.activity, "idle");
});

test("headless flag rides through both the merged-pty and disk-only paths", () => {
  const rows = buildRoster(
    [pty({ id: "1", uuid: "hosted" })],
    [
      forest({ uuid: "hosted", headless: true }),
      forest({ uuid: "batch", headless: true }),
      forest({ uuid: "tui" }),
    ],
    {},
  );
  const byUuid = new Map(rows.map((r) => [r.uuid, r]));
  assert.equal(byUuid.get("hosted")!.headless, true);
  assert.equal(byUuid.get("batch")!.headless, true);
  // interactive rows carry no key at all (keeps deepEqual fixtures stable).
  assert.equal("headless" in byUuid.get("tui")!, false);
});

test("buildRoster: a Codex forest row carries its engine tag", () => {
  const rows = buildRoster(
    [],
    [forest({ uuid: "0199a1b2-codex", engine: "codex", headless: true })],
    {},
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.engine, "codex");
  assert.equal(rows[0]!.headless, true);
});

test("buildRoster: a live session carries the name its peers message it by", () => {
  const rows = buildRoster(
    [],
    [forest({ uuid: "running", live: true, peer: "app-dd" }), forest({ uuid: "ended" })],
    {},
  );
  const byUuid = new Map(rows.map((r) => [r.uuid, r]));
  assert.equal(byUuid.get("running")!.peer, "app-dd");
  assert.equal("peer" in byUuid.get("ended")!, false);
});

// ---------------------------------------------------------------------------
// adoptPtyOverrides — a ptyId rename follows the session onto its uuid
// ---------------------------------------------------------------------------

test("adoptPtyOverrides moves a ptyId name onto the uuid once it is known", () => {
  const overrides: Record<string, string> = { "99": "Early Name" };
  // Renamed before the uuid landed...
  assert.equal(adoptPtyOverrides(buildRoster([pty({ id: "99" })], [], overrides), overrides), false);
  assert.deepEqual(overrides, { "99": "Early Name" });
  // ...then the watcher adopts it.
  const rows = buildRoster([pty({ id: "99", uuid: "u1" })], [forest({ uuid: "u1", title: "AI" })], overrides);
  assert.equal(rows[0]!.label, "Early Name");
  assert.equal(adoptPtyOverrides(rows, overrides), true);
  assert.deepEqual(overrides, { u1: "Early Name" });
  // The pty exits and the session is a plain forest row: the name survives.
  assert.equal(buildRoster([], [forest({ uuid: "u1", title: "AI" })], overrides)[0]!.label, "Early Name");
});

test("adoptPtyOverrides keeps an existing uuid name and drops the stale ptyId one", () => {
  const overrides: Record<string, string> = { u1: "Newer", "99": "Older" };
  const rows = buildRoster([pty({ id: "99", uuid: "u1" })], [], overrides);
  assert.equal(adoptPtyOverrides(rows, overrides), true);
  assert.deepEqual(overrides, { u1: "Newer" });
});

test("adoptPtyOverrides leaves uuid-less ptys (terminal tabs) alone", () => {
  const overrides: Record<string, string> = { "7": "shell" };
  assert.equal(adoptPtyOverrides(buildRoster([pty({ id: "7" })], [], overrides), overrides), false);
  assert.deepEqual(overrides, { "7": "shell" });
});

test("filterRows: plain words match label/chip, facet terms match the session", async () => {
  const { filterRows } = await import("./roster.ts");
  const row = (key: string, label: string, facets?: { work: string[]; mention: string[] }) =>
    ({ key, label, cwdChip: "app", state: "recent", live: false, liveness: "none",
       activity: "idle", recency: "2026-01-01T00:00:00+00:00", ...(facets ? { facets } : {}) }) as const;
  const rows = [
    row("a", "Rail rename", { work: ["repo:me/app", "pr:me/app#55"], mention: [] }),
    row("b", "Cache clock", { work: ["repo:me/app"], mention: ["pr:me/app#55"] }),
    row("c", "Codex thread"),
  ];
  const keys = (q: string) => filterRows(rows, q).map((r) => r.key);
  assert.deepEqual(keys("rename"), ["a"]);
  assert.deepEqual(keys("rail rename"), ["a"], "words needn't be adjacent");
  assert.deepEqual(keys("pr:55"), ["a"]);
  assert.deepEqual(keys("~pr:55"), ["a", "b"]);
  assert.deepEqual(keys("app"), ["a", "b", "c"], "the chip still matches");
  assert.deepEqual(keys("repo:app"), ["a", "b"], "no facets, no facet match");
});

test("filterRows: a plain word finds a session by peer name or uuid prefix", async () => {
  const { filterRows } = await import("./roster.ts");
  const row = (key: string, uuid: string, peer?: string) =>
    ({ key, label: "zsh", cwdChip: "app", state: "recent", live: false, liveness: "none",
       activity: "idle", recency: "2026-01-01T00:00:00+00:00", uuid,
       ...(peer ? { peer } : {}) }) as const;
  const rows = [
    row("a", "0000aaaa-1111-4000-8000-000000000001", "commander"),
    row("b", "0000bbbb-2222-4000-8000-000000000002"),
  ];
  const keys = (q: string) => filterRows(rows, q).map((r) => r.key);
  assert.deepEqual(keys("Commander"), ["a"]);
  assert.deepEqual(keys("0000b"), ["b"]);
  assert.deepEqual(keys("0000"), ["a", "b"]);
  assert.deepEqual(keys("1111"), [], "the middle of a uuid is not a match");
  assert.deepEqual(keys("000"), [], "too short for an id prefix");
});
