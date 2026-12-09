// Tests for side-panel.ts — which view the slot opens on, and its one width.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadSideState, loadSideWidth, sideWidthFromPointer, viewOnSwitch, SIDE_DEFAULT_W, SIDE_MAX_W, SIDE_MIN_W } from "./side-panel.ts";

const from = (o: Record<string, string>) => (k: string) => o[k] ?? null;

test("loadSideState: saved state wins; before it, the old toggles (artifact first)", () => {
  assert.deepEqual(loadSideState(from({ "eigenform:term:side:v1": '{"open":true,"view":"peek"}' })), {
    open: true,
    view: "peek",
  });
  assert.deepEqual(
    loadSideState(from({ "eigenform:term:drawer:v1": "1", "eigenform:term:artifact:v1": "1" })),
    { open: true, view: "artifact" },
  );
  assert.deepEqual(loadSideState(from({})), { open: false, view: "inspect" });
});

test("loadSideWidth: one saved width for every view; before it, the opening view's old one", () => {
  const old = { "eigenform:term:drawer-w:v1": "400", "eigenform:term:artifact-w:v1": "700" };
  assert.equal(loadSideWidth(from(old), "inspect"), 400);
  assert.equal(loadSideWidth(from(old), "artifact"), 700);
  assert.equal(loadSideWidth(from({ ...old, "eigenform:term:side-w:v1": "610" }), "inspect"), 610);
  assert.equal(loadSideWidth(from({}), "peek"), SIDE_DEFAULT_W);
  assert.equal(loadSideWidth(from({ "eigenform:term:side-w:v1": "99999" }), "peek"), SIDE_MAX_W);
  assert.equal(loadSideWidth(from({ "eigenform:term:side-w:v1": "junk" }), "peek"), SIDE_DEFAULT_W);
});

test("sideWidthFromPointer: grows left from the right edge, clamped and rounded", () => {
  assert.equal(sideWidthFromPointer(599.4, 1000), 401);
  assert.equal(sideWidthFromPointer(995, 1000), SIDE_MIN_W);
  assert.equal(sideWidthFromPointer(-9999, 1000), SIDE_MAX_W);
});

test("viewOnSwitch: a session comes back to its own view; one that never had one opens on Inspect", () => {
  assert.equal(viewOnSwitch(undefined), "inspect");
  assert.equal(viewOnSwitch({ view: "peek", peek: { url: "u" } }), "peek");
  assert.equal(viewOnSwitch({ view: "artifact", peek: null }), "artifact");
});
