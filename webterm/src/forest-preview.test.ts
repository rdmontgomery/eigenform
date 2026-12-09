import { test } from "node:test";
import assert from "node:assert/strict";

import { copyText, PLACE_TEXT, prettyModel, previewPlace } from "./forest-preview.ts";

test("prettyModel: opus id → family + dotted version", () => {
  assert.equal(prettyModel("claude-opus-4-8"), "Opus 4.8");
});

test("prettyModel: sonnet/haiku/fable families", () => {
  assert.equal(prettyModel("claude-sonnet-4-6"), "Sonnet 4.6");
  assert.equal(prettyModel("claude-haiku-4-5-20251001"), "Haiku 4.5");
  assert.equal(prettyModel("claude-fable-5"), "Fable 5");
});

test("prettyModel: null/empty → empty string", () => {
  assert.equal(prettyModel(null), "");
  assert.equal(prettyModel(""), "");
});

test("prettyModel: unknown id strips the claude- prefix", () => {
  assert.equal(prettyModel("claude-experimental-x"), "experimental-x");
});

test("copyText: writes the text through the clipboard API", async () => {
  let written = "";
  const ok = await copyText("3f2a-uuid", { writeText: async (t: string) => void (written = t) });
  assert.equal(ok, true);
  assert.equal(written, "3f2a-uuid");
});

test("previewPlace: a tab wins, then where it runs", () => {
  assert.equal(previewPlace({ liveness: "eigenform" }, true), "tab");
  assert.equal(previewPlace({ liveness: "none" }, true), "tab"); // an exited tab is still reused
  assert.equal(previewPlace({ liveness: "eigenform" }, false), "running");
  assert.equal(previewPlace({ liveness: "external" }, false), "elsewhere");
  assert.equal(previewPlace({ liveness: "none" }, false), "stopped");
});

test("PLACE_TEXT: Launch says what it will do", () => {
  assert.equal(PLACE_TEXT.tab.launch, "Go to tab ⏎");
  assert.equal(PLACE_TEXT.running.launch, "Attach ⏎");
  assert.equal(PLACE_TEXT.stopped.launch, "Resume ⏎");
  assert.equal(PLACE_TEXT.stopped.status, "");
});
