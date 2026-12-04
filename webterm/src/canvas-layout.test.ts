// Tests for canvas-layout.ts: the tab canvas's projection onto the overstory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { columnLayout, projectOrder, reconcilePositions, STEP_X, STEP_Y, type Pt } from "./canvas-layout.ts";

const keysOf = (pos: Record<string, Pt>) => Object.keys(pos);

test("projection reads left to right, higher card first on a tie", () => {
  const pos = { a: { x: 300, y: 0 }, b: { x: 0, y: 500 }, c: { x: 300, y: -40 } };
  assert.deepEqual(projectOrder(keysOf(pos), pos), ["b", "c", "a"]);
});

test("a fresh canvas lays the tabs out in one row, in order", () => {
  const out = reconcilePositions(["a", "b", "c"], {});
  assert.deepEqual(out, { a: { x: 0, y: 0 }, b: { x: STEP_X, y: 0 }, c: { x: 2 * STEP_X, y: 0 } });
});

test("an agreeing layout is left exactly as it was, and closed tabs drop out", () => {
  const saved = { a: { x: 0, y: 0 }, b: { x: 40, y: 900 }, c: { x: 80, y: -300 }, gone: { x: 5, y: 5 } };
  const out = reconcilePositions(["a", "b", "c"], saved);
  assert.deepEqual(out, { a: saved.a, b: saved.b, c: saved.c });
});

test("a tab moved in the strip moves only its own card, keeping its row", () => {
  const saved = { a: { x: 0, y: 0 }, b: { x: 100, y: 50 }, c: { x: 200, y: 0 }, d: { x: 300, y: 70 } };
  const order = ["a", "c", "d", "b"];
  const out = reconcilePositions(order, saved);
  assert.deepEqual(projectOrder(order, out), order);
  for (const k of ["a", "c", "d"]) assert.deepEqual(out[k], saved[k as keyof typeof saved], k);
  assert.equal(out.b!.y, 50);
  assert.ok(out.b!.x > 300);
});

test("a new tab lands after its left neighbour, a row down", () => {
  const saved = { a: { x: 0, y: 0 }, b: { x: 400, y: 0 } };
  const out = reconcilePositions(["a", "n", "b"], saved);
  assert.deepEqual(out.n, { x: 200, y: STEP_Y });
  assert.deepEqual(projectOrder(["a", "n", "b"], out), ["a", "n", "b"]);
});

test("ties that can't be kept are spread apart so the projection still holds", () => {
  const saved = { a: { x: 0, y: 10 }, b: { x: 0, y: 0 } };
  const order = ["a", "b"];
  const out = reconcilePositions(order, saved);
  assert.deepEqual(projectOrder(order, out), order);
});

test("the projection always equals the order, whatever the saved layout", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let trial = 0; trial < 300; trial++) {
    const n = 1 + Math.floor(rnd() * 9);
    const keys = Array.from({ length: n }, (_, i) => `k${i}`);
    const saved: Record<string, Pt> = {};
    for (const k of keys) {
      if (rnd() < 0.7) saved[k] = { x: Math.floor(rnd() * 4) * 50, y: Math.floor(rnd() * 3) * 40 };
    }
    const order = [...keys].sort(() => rnd() - 0.5);
    const out = reconcilePositions(order, saved);
    assert.deepEqual(projectOrder(order, out), order, JSON.stringify({ saved, order }));
  }
});

test("suggested groups become columns the strip reads group by group", () => {
  const groups = [["a", "b"], ["c"], ["d", "e", "f"]];
  const { pos, heads } = columnLayout(groups);
  assert.deepEqual(projectOrder(Object.keys(pos), pos), groups.flat());
  assert.equal(heads.length, 3);
  assert.ok(heads[1]!.x > pos.b!.x && heads[1]!.x === pos.c!.x);
});
