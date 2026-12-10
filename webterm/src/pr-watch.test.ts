// Tests for pr-watch.ts — when a watched PR counts as newly approved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrWatch } from "./pr-watch.ts";
import type { PrStatus } from "./peek.ts";

const U = "https://github.com/o/r/pull/1";

function st(decision: string | null, state = "OPEN"): PrStatus {
  return {
    url: U,
    number: 1,
    title: "Fix it",
    state,
    draft: false,
    reviewDecision: decision,
    latestReviews: [],
    checks: { total: 0, pass: 0, fail: 0, pending: 0, skip: 0, items: [] },
    updatedAt: null,
  };
}

function harness(answers: (PrStatus | null)[] = []) {
  let stored: string | null = null;
  const approved: string[] = [];
  let changes = 0;
  const asked: string[] = [];
  const w = createPrWatch({
    storage: { get: () => stored, set: (v) => (stored = v) },
    fetchStatus: async (url) => {
      asked.push(url);
      return answers.shift() ?? null;
    },
    onChange: () => changes++,
    onApproved: (url) => approved.push(url),
  });
  return { w, approved, asked, changes: () => changes, stored: () => stored };
}

test("the first read only learns; a later turn to approved is fresh", () => {
  const h = harness();
  h.w.note(U, st("APPROVED"));
  assert.equal(h.w.isFresh(U), false, "already approved when first seen: no alert");
  const g = harness();
  g.w.note(U, st("REVIEW_REQUIRED"));
  g.w.note(U, st("APPROVED"));
  assert.equal(g.w.isFresh(U), true);
  assert.deepEqual(g.approved, [U]);
  assert.equal(g.w.badge(), "✓1");
  assert.match(g.w.badgeTitle(), /Fix it/);
});

test("opening it, or losing the approval, clears it", () => {
  const h = harness();
  h.w.note(U, st("REVIEW_REQUIRED"));
  h.w.note(U, st("APPROVED"));
  h.w.ack(U);
  assert.equal(h.w.badge(), undefined);
  h.w.note(U, st("CHANGES_REQUESTED"));
  h.w.note(U, st("APPROVED"));
  assert.equal(h.w.isFresh(U), true);
  h.w.note(U, st("APPROVED", "MERGED"));
  assert.equal(h.w.isFresh(U), false, "merged is no longer news");
});

test("poll does nothing until enabled, then reads each PR once", async () => {
  const h = harness([st("REVIEW_REQUIRED"), st("APPROVED")]);
  await h.w.poll([U, U]);
  assert.deepEqual(h.asked, []);
  h.w.setEnabled(true);
  await h.w.poll([U, U]);
  assert.deepEqual(h.asked, [U]);
  await h.w.poll([U]);
  assert.equal(h.w.isFresh(U), true);
  assert.match(h.stored() ?? "", /"enabled":true/);
});

test("approved() answers from the last read, and a flip repaints even on a first read", () => {
  const h = harness();
  assert.equal(h.w.approved(U), false, "never read");
  h.w.note(U, st("REVIEW_REQUIRED"));
  assert.equal(h.changes(), 0, "a first read that finds nothing approved changes nothing");
  const g = harness();
  g.w.note(U, st("APPROVED"));
  assert.equal(g.w.approved(U), true);
  assert.equal(g.changes(), 1, "already approved when first seen: no alert, but a repaint");
  g.w.note(U, st("APPROVED"));
  assert.equal(g.changes(), 1, "unchanged: no repaint");
  g.w.note(U, st("APPROVED", "MERGED"));
  assert.equal(g.w.approved(U), false, "merged reads as done, not approved");
  assert.equal(g.changes(), 2);
});
