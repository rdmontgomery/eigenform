// Tests for notes.ts — the notes-to-self store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createNotes, noteLine } from "./notes.ts";

function harness(initial: string | null = null) {
  let stored = initial;
  let changes = 0;
  const n = createNotes({
    storage: { get: () => stored, set: (v) => (stored = v) },
    onChange: () => changes++,
    now: () => 1000,
  });
  return { n, stored: () => stored, changes: () => changes, setStored: (v: string) => (stored = v) };
}

test("a note is kept by session, and an empty one removes it", () => {
  const h = harness();
  assert.equal(h.n.get("a"), null);
  h.n.set("a", "wait for the PR review\n");
  assert.deepEqual(h.n.get("a"), { text: "wait for the PR review", at: 1000 });
  assert.equal(h.changes(), 1);
  h.n.set("a", "   ");
  assert.equal(h.n.get("a"), null);
  assert.equal(h.stored(), "{}");
  assert.equal(h.changes(), 2);
});

test("writing the same note again changes nothing", () => {
  const h = harness();
  h.n.set("a", "x");
  h.n.set("a", "x  ");
  assert.equal(h.changes(), 1);
  h.n.set("b", "");
  assert.equal(h.changes(), 1, "clearing a note that isn't there");
});

test("notes survive a reload, and junk in storage is skipped", () => {
  const h = harness(JSON.stringify({ a: { text: "kept", at: 5 }, b: { text: "  " }, c: 7, d: null }));
  assert.deepEqual(h.n.get("a"), { text: "kept", at: 5 });
  assert.equal(h.n.get("b"), null);
  assert.equal(h.n.get("c"), null);
  assert.equal(h.n.get(null), null);
  h.setStored(JSON.stringify({ z: { text: "from another window", at: 9 } }));
  h.n.reload();
  assert.equal(h.n.get("a"), null);
  assert.equal(h.n.get("z")?.text, "from another window");
  assert.equal(harness("not json").n.get("a"), null);
});

test("noteLine folds a note onto one line", () => {
  assert.equal(noteLine("  first\n\n second  \nthird "), "first · second · third");
});
