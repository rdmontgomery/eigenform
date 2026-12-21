import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createTranscriptSearch,
  markWords,
  transcriptQuery,
  widerWindow,
  windowLabel,
  withWindow,
  type TranscriptResult,
  type TranscriptState,
} from "./transcript-search.ts";
import { parseQuery } from "./facets.ts";

test("the query keeps plain words and reads the window from in:", () => {
  assert.deepEqual(transcriptQuery("Worktree rebase"), {
    q: "worktree rebase",
    since: "7d",
    words: ["worktree", "rebase"],
  });
  assert.deepEqual(transcriptQuery("pr:56 flaky in:30d"), { q: "flaky", since: "30d", words: ["flaky"] });
  assert.equal(transcriptQuery("ab"), null);
  assert.equal(transcriptQuery("repo:app in:all"), null);
});

test("in: is not a word the title filter has to find", () => {
  assert.deepEqual(parseQuery("flaky in:30d"), { words: ["flaky"], facets: [], window: "30d" });
  assert.deepEqual(parseQuery("in:soon").words, ["in:soon"]);
});

test("windows widen 7d → 30d → all", () => {
  assert.equal(widerWindow("12h"), "7d");
  assert.equal(widerWindow("7d"), "30d");
  assert.equal(widerWindow("14d"), "30d");
  assert.equal(widerWindow("30d"), "all");
  assert.equal(widerWindow("all"), null);
  assert.equal(windowLabel("7d"), "the last 7 days");
  assert.equal(windowLabel("1d"), "the last day");
  assert.equal(windowLabel("all"), "all time");
});

test("withWindow replaces the in: term", () => {
  assert.equal(withWindow("flaky test", "30d"), "flaky test in:30d");
  assert.equal(withWindow("in:30d flaky", "all"), "flaky in:all");
});

test("markWords marks each word, case ignored", () => {
  assert.deepEqual(markWords("Fix the flaky Test", ["flaky", "test"]), [
    { text: "Fix the ", hit: false },
    { text: "flaky", hit: true },
    { text: " ", hit: false },
    { text: "Test", hit: true },
  ]);
  assert.deepEqual(markWords("a.b axb", ["a.b"]), [
    { text: "a.b", hit: true },
    { text: " axb", hit: false },
  ]);
});

const RESULT: TranscriptResult = { results: [], scanned: 3, truncated: false, elapsed_ms: 5 };

function harness() {
  const calls: string[] = [];
  const aborted: string[] = [];
  const states: TranscriptState[] = [];
  const fetch = ((url: string, init?: RequestInit) => {
    calls.push(url);
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted.push(url);
        reject(new Error("aborted"));
      });
      setTimeout(() => resolve(new Response(JSON.stringify(RESULT))), 5);
    });
  }) as typeof globalThis.fetch;
  const search = createTranscriptSearch({ fetch, pauseMs: 10, onUpdate: (s) => states.push(s) });
  return { search, calls, aborted, states };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("typing fires one request after the pause", async () => {
  const h = harness();
  h.search.set("fla");
  h.search.set("flak");
  h.search.set("flaky");
  await wait(40);
  assert.deepEqual(h.calls, ["/api/search?q=flaky&since=7d"]);
  assert.equal(h.search.state().status, "done");
});

test("a new query aborts the one in flight; the same query does nothing", async () => {
  const h = harness();
  h.search.set("flaky");
  await wait(12);
  h.search.set("flaky  ");
  h.search.set("flaky test");
  await wait(40);
  assert.deepEqual(h.aborted, ["/api/search?q=flaky&since=7d"]);
  assert.deepEqual(h.calls.at(-1), "/api/search?q=flaky%20test&since=7d");
  const s = h.search.state();
  assert.equal(s.status, "done");
  assert.equal(s.status === "done" && s.query.q, "flaky test");
});

test("clearing the query goes idle and cancels", async () => {
  const h = harness();
  h.search.set("flaky");
  h.search.set("");
  await wait(30);
  assert.deepEqual(h.calls, []);
  assert.equal(h.search.state().status, "idle");
});

test("while searching, the last results stay on show", async () => {
  const h = harness();
  h.search.set("flaky");
  await wait(30);
  h.search.set("flaky test");
  const s = h.search.state();
  assert.equal(s.status, "searching");
  assert.deepEqual(s.status === "searching" && s.prev, RESULT);
  h.search.dispose();
});
