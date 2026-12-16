// Tests for markdown.ts — inline spans and table rows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inlineSpans, tableRows } from "./markdown.ts";

test("inlineSpans: code, bold, italics", () => {
  assert.deepEqual(inlineSpans("Read `rules.md` **first**, then *act*."), [
    { k: "text", text: "Read " },
    { k: "code", text: "rules.md" },
    { k: "text", text: " " },
    { k: "strong", text: "first" },
    { k: "text", text: ", then " },
    { k: "em", text: "act" },
    { k: "text", text: "." },
  ]);
});

test("inlineSpans: a bare asterisk or snake_case is not emphasis", () => {
  assert.deepEqual(inlineSpans("a * b * c and run_the_score"), [{ k: "text", text: "a * b * c and run_the_score" }]);
});

test("inlineSpans: http(s) links keep their href; other schemes stay text", () => {
  assert.deepEqual(inlineSpans("[docs](https://example.com/x) [bad](javascript:alert(1))"), [
    { k: "link", text: "docs", href: "https://example.com/x" },
    { k: "text", text: " bad)" },
  ]);
});

test("tableRows: drops the alignment row", () => {
  assert.deepEqual(tableRows("| a | b |\n|---|:--:|\n| 1 | `2` |"), [["a", "b"], ["1", "`2`"]]);
});
