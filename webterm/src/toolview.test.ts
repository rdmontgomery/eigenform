// Tests for toolview.ts — pure per-type tool presentation.
// Run: `node --test` (native TS via --experimental-strip-types in Node 22+).
import { test } from "node:test";
import assert from "node:assert/strict";
import { toolView, miniDiff, patchDiff, toolsSummary } from "./toolview.ts";
import type { Tool } from "./turns.ts";

function tool(overrides: Partial<Tool> & { kind: string }): Tool {
  return { arg: "", delta: "", ...overrides };
}

// ---------------------------------------------------------------------------
// kind → type mapping
// ---------------------------------------------------------------------------

test("toolView: maps real kinds to types", () => {
  assert.equal(toolView(tool({ kind: "Bash" })).type, "bash");
  assert.equal(toolView(tool({ kind: "Read" })).type, "read");
  assert.equal(toolView(tool({ kind: "Edit" })).type, "edit");
  assert.equal(toolView(tool({ kind: "Write" })).type, "write");
  assert.equal(toolView(tool({ kind: "Grep" })).type, "grep");
  assert.equal(toolView(tool({ kind: "Glob" })).type, "grep");
  assert.equal(toolView(tool({ kind: "WebFetch" })).type, "fetch");
  assert.equal(toolView(tool({ kind: "WebSearch" })).type, "fetch");
  assert.equal(toolView(tool({ kind: "TodoWrite" })).type, "todo");
  assert.equal(toolView(tool({ kind: "Skill" })).type, "skill");
  assert.equal(toolView(tool({ kind: "Task" })).type, "task");
  assert.equal(toolView(tool({ kind: "TaskCreate" })).type, "task");
  assert.equal(toolView(tool({ kind: "AskUserQuestion" })).type, "other");
  assert.equal(toolView(tool({ kind: "ToolSearch" })).type, "other");
  assert.equal(toolView(tool({ kind: "advisor" })).type, "advisor");
});

// ---------------------------------------------------------------------------
// headlines
// ---------------------------------------------------------------------------

test("toolView: bash headline is the command's first line", () => {
  const v = toolView(tool({
    kind: "Bash",
    arg: "long arg",
    input: { command: "npm test\necho done", description: "run tests" },
  }));
  assert.equal(v.headline, "npm test");
  assert.equal(v.mono, true);
});

test("toolView: read headline is basename plus line range from offset/limit", () => {
  const v = toolView(tool({
    kind: "Read",
    input: { file_path: "/home/u/proj/src/main.ts", offset: 10, limit: 20 },
  }));
  assert.equal(v.headline, "main.ts · lines 10–29");
});

test("toolView: read headline without offset/limit is just the basename", () => {
  const v = toolView(tool({ kind: "Read", input: { file_path: "/a/b/style.css" } }));
  assert.equal(v.headline, "style.css");
});

test("toolView: edit headline is the file basename; accessory is the diff stat", () => {
  const v = toolView(tool({
    kind: "Edit",
    input: { file_path: "/p/style.css", old_string: "a\nb", new_string: "a\nc\nd" },
  }));
  assert.equal(v.headline, "style.css");
  assert.deepEqual(v.accessory, { kind: "stat", add: 2, del: 1 });
});

test("toolView: write accessory counts all content lines as additions", () => {
  const v = toolView(tool({
    kind: "Write",
    input: { file_path: "/p/new.ts", content: "l1\nl2\nl3" },
  }));
  assert.deepEqual(v.accessory, { kind: "stat", add: 3, del: 0 });
});

test("toolView: grep headline is the pattern; accessory counts output lines", () => {
  const v = toolView(tool({
    kind: "Grep",
    input: { pattern: "foo.*bar" },
    output: "a.ts:1:foo bar\nb.ts:9:foo bar",
  }));
  assert.equal(v.headline, "foo.*bar");
  assert.deepEqual(v.accessory, { kind: "count", n: 2 });
});

test("toolView: todo headline is done/total; items map statuses", () => {
  const v = toolView(tool({
    kind: "TodoWrite",
    input: { todos: [
      { content: "one", status: "completed" },
      { content: "two", status: "in_progress" },
      { content: "three", status: "pending" },
    ] },
  }));
  assert.equal(v.headline, "1/3 complete");
  assert.equal(v.body.kind, "todos");
  if (v.body.kind === "todos") {
    assert.deepEqual(v.body.items.map((i) => i.s), ["done", "doing", "todo"]);
  }
});

test("toolView: skill headline prefers input.skill; unknown kinds fall back to arg + raw body", () => {
  assert.equal(toolView(tool({ kind: "Skill", input: { skill: "loop" }, arg: "x" })).headline, "loop");
  const other = toolView(tool({ kind: "ToolSearch", arg: "select:Foo" }));
  assert.equal(other.headline, "select:Foo");
  assert.equal(other.body.kind, "raw");
});

test("toolView: malformed input (string where object expected) degrades to arg + raw", () => {
  const v = toolView(tool({ kind: "Bash", arg: "fallback", input: "not-an-object" }));
  assert.equal(v.headline, "fallback");
  assert.equal(v.body.kind, "raw");
});

// ---------------------------------------------------------------------------
// subagent (Agent tool launches)
// ---------------------------------------------------------------------------

test("toolView: a resolved subagent surfaces its nested exchanges as a subagent body", () => {
  const v = toolView(tool({
    kind: "Agent",
    arg: "Survey branches",
    input: { description: "Survey branches" },
    subagent: {
      agentType: "general-purpose",
      description: "Survey branches for PR candidates",
      exchanges: [{ n: 1, tok: 0, user: "survey the branches", assistant: "three branches have PRs" }],
    },
  }));
  assert.equal(v.type, "task");
  assert.equal(v.body.kind, "subagent");
  if (v.body.kind === "subagent") {
    assert.equal(v.body.agentType, "general-purpose");
    assert.equal(v.body.exchanges.length, 1);
    assert.equal(v.body.exchanges[0]!.assistant, "three branches have PRs");
  }
});

test("toolView: an Agent launch without a resolved subagent keeps the raw fallback body", () => {
  const v = toolView(tool({ kind: "Agent", arg: "still running", input: { description: "still running" } }));
  assert.equal(v.type, "task");
  assert.equal(v.body.kind, "raw");
});

test("toolView: a resolved subagent gets a turn-count accessory, visible while collapsed", () => {
  const v = toolView(tool({
    kind: "Agent",
    arg: "Survey branches",
    subagent: {
      agentType: "general-purpose",
      description: "Survey branches",
      exchanges: [
        { n: 1, tok: 0, user: "go", assistant: "ok" },
        { n: 2, tok: 0, user: "", tool: { kind: "Bash", arg: "ls", delta: "" } },
      ],
    },
  }));
  assert.deepEqual(v.accessory, { kind: "subagent", turns: 2 });
});

test("toolView: an Agent launch without a resolved subagent has no accessory", () => {
  const v = toolView(tool({ kind: "Agent", arg: "still running" }));
  assert.equal(v.accessory, undefined);
});

// ---------------------------------------------------------------------------
// advisor
// ---------------------------------------------------------------------------

test("toolView: advisor gets its own verb/icon/tint and a consult body", () => {
  const v = toolView(tool({ kind: "advisor", output: "Looks solid, ship it." }));
  assert.equal(v.type, "advisor");
  assert.equal(v.verb, "Consult");
  assert.equal(v.icon, "brain");
  assert.equal(v.tint, "violet");
  assert.equal(v.body.kind, "inset");
  if (v.body.kind === "inset") {
    assert.equal(v.body.label, "consult");
    assert.equal(v.body.text, "Looks solid, ship it.");
  }
});

test("toolView: advisor headline is the first line of the consult text", () => {
  const v = toolView(tool({ kind: "advisor", output: "Ship it.\nOne caveat: watch the cache." }));
  assert.equal(v.headline, "Ship it.");
});

test("toolView: advisor with no output yet falls back to arg for the headline", () => {
  const v = toolView(tool({ kind: "advisor", arg: "consulting…" }));
  assert.equal(v.headline, "consulting…");
  assert.equal(v.body.kind, "raw");
});

// ---------------------------------------------------------------------------
// miniDiff
// ---------------------------------------------------------------------------

test("miniDiff: trims common leading/trailing lines", () => {
  const d = miniDiff("keep\nold line\nkeep2", "keep\nnew line\nkeep2");
  assert.deepEqual(d.lines, [
    { sign: "-", text: "old line" },
    { sign: "+", text: "new line" },
  ]);
  assert.equal(d.truncated, 0);
});

test("miniDiff: pure insertion yields only additions", () => {
  const d = miniDiff("a\nb", "a\nx\nb");
  assert.deepEqual(d.lines, [{ sign: "+", text: "x" }]);
});

test("miniDiff: caps emitted lines and reports the overflow", () => {
  const oldS = Array.from({ length: 30 }, (_, i) => `o${i}`).join("\n");
  const newS = Array.from({ length: 30 }, (_, i) => `n${i}`).join("\n");
  const d = miniDiff(oldS, newS, 10);
  assert.equal(d.lines.length, 10);
  assert.equal(d.truncated, 50);
});

// ---------------------------------------------------------------------------
// toolsSummary
// ---------------------------------------------------------------------------

test("toolsSummary: unique verbs in first-seen order", () => {
  const tools = [
    tool({ kind: "Skill" }),
    tool({ kind: "Bash" }),
    tool({ kind: "Bash" }),
    tool({ kind: "Edit" }),
  ];
  assert.equal(toolsSummary(tools), "Skill · Bash · Edit");
});

test("toolsSummary: empty list yields empty string", () => {
  assert.equal(toolsSummary([]), "");
});

// ---------------------------------------------------------------------------
// Codex workers (daemon maps Codex tools onto Bash/Edit/Write)
// ---------------------------------------------------------------------------

test("toolView: a Bash call that spawned a Codex worker renders its transcript", () => {
  const v = toolView(tool({
    kind: "Bash",
    input: { command: "codex-worker spawn retry-fix -- 'fix it'" },
    output: "codex-thread: 0199a1b2",
    subagent: { agentType: "codex", description: "fix it", threadId: "0199a1b2", exchanges: [] },
  }));
  assert.equal(v.type, "bash");
  assert.equal(v.headline, "fix it");
  assert.equal(v.body.kind, "subagent");
  assert.deepEqual(v.accessory, { kind: "subagent", turns: 0 });
});

test("toolView: a Codex apply_patch section renders as a diff with stats", () => {
  const v = toolView(tool({
    kind: "Edit",
    input: {
      file_path: "/w/src/retry.rs",
      patch: "*** Update File: src/retry.rs\n@@\n ctx\n-sleep(10)\n+sleep(backoff)\n",
    },
  }));
  assert.equal(v.headline, "retry.rs");
  assert.deepEqual(v.accessory, { kind: "stat", add: 1, del: 1 });
  assert.equal(v.body.kind, "diff");
});

test("patchDiff: drops headers, hunk markers, and context", () => {
  const d = patchDiff("*** Add File: a.txt\n+one\n+two\n");
  assert.equal(d.add, 2);
  assert.equal(d.del, 0);
  assert.deepEqual(d.lines.map((l) => l.text), ["one", "two"]);
});

// ---------------------------------------------------------------------------
// output formats (highlight.ts)
// ---------------------------------------------------------------------------

test("toolView bash: a cat of a markdown file renders as markdown", () => {
  const v = toolView(tool({ kind: "Bash", input: { command: "cat /x/brief.md" }, output: "# Brief" }));
  assert.deepEqual(v.body, { kind: "command", command: "cat /x/brief.md", output: "# Brief", format: "md" });
});

test("toolView bash: other commands' output stays plain", () => {
  const v = toolView(tool({ kind: "Bash", input: { command: "git status" }, output: "clean" }));
  assert.equal((v.body as { format?: unknown }).format, null);
});

test("toolView read: carries the file's content without Read's line numbers", () => {
  const v = toolView(tool({ kind: "Read", input: { file_path: "/s/score.py" }, output: "1\tdef f():\n2\t    pass" }));
  assert.deepEqual(v.body, { kind: "readinfo", file: "/s/score.py", lines: 2, content: "def f():\n    pass", format: "py" });
});

test("toolView edit: diff lines know their file's language", () => {
  const v = toolView(tool({ kind: "Edit", input: { file_path: "a.ts", old_string: "a", new_string: "b" } }));
  assert.equal((v.body as { lang?: unknown }).lang, "ts");
  const md = toolView(tool({ kind: "Edit", input: { file_path: "a.md", old_string: "a", new_string: "b" } }));
  assert.equal((md.body as { lang?: unknown }).lang, null);
});
