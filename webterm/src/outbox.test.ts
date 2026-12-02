// Tests for outbox.ts — what needs the operator, what's new, and how inputs read.
// Run: `node --test` (native TS via --experimental-strip-types in Node 22+).
import { test } from "node:test";
import assert from "node:assert/strict";
import { freshIds, outboxFileUrl, pendingOutboxes, readableFile, readableInput } from "./outbox.ts";
import type { Outbox } from "./outbox.ts";

function box(id: string, createdAt: string, extra: Partial<Outbox> = {}): Outbox {
  return {
    id,
    title: id,
    status: "pending",
    sessionId: "s",
    ptyId: "1",
    cwd: "/w",
    dir: "/w/.outbox",
    brief: null,
    createdAt,
    live: true,
    files: [],
    items: [],
    ...extra,
  };
}

test("pendingOutboxes: pending and live only, oldest first", () => {
  const list = [
    box("b", "2026-12-02T10:00:00Z"),
    box("a", "2026-12-02T09:00:00Z"),
    box("approved", "2026-12-02T08:00:00Z", { status: "approved" }),
    box("ended", "2026-12-02T08:00:00Z", { live: false }),
  ];
  assert.deepEqual(pendingOutboxes(list).map((o) => o.id), ["a", "b"]);
});

test("freshIds: each id once", () => {
  const seen = new Set<string>();
  assert.deepEqual(freshIds(seen, [box("a", ""), box("b", "")]), ["a", "b"]);
  assert.deepEqual(freshIds(seen, [box("a", ""), box("c", "")]), ["c"]);
});

test("outboxFileUrl encodes both parts", () => {
  assert.equal(outboxFileUrl({ id: "ob1" }, "a b.html"), "/api/outboxes/ob1/file/a%20b.html");
});

test("readableInput: strings verbatim, multi-line indented, others as JSON", () => {
  const text = readableInput({ channel_id: "C1", message: "hi\nthere", n: 2 });
  assert.equal(text, "channel_id: C1\nmessage:\n  hi\n  there\nn: 2");
});

test("readableFile: unescapes a JSON object's strings, leaves other text alone", () => {
  assert.equal(readableFile("r.json", '{"event":"COMMENT","body":"a\\nb"}'), "event: COMMENT\nbody:\n  a\n  b");
  assert.equal(readableFile("r.json", "not json"), "not json");
  assert.equal(readableFile("note.md", '{"x":1}'), '{"x":1}');
});

test("readableInput: review comments read one per item, without JSON quoting", () => {
  const text = readableInput({
    comments: [{ path: "src/a.ts", line: 12, body: "What if id is undefined?" }, { path: "b.ts", line: 3, body: "x" }],
  });
  assert.equal(
    text,
    "comments:\n  - path: src/a.ts\n    line: 12\n    body: What if id is undefined?\n  - path: b.ts\n    line: 3\n    body: x",
  );
  assert.equal(readableInput({ empty: [], none: null }), "empty: []\nnone: null");
});
