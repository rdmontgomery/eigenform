// Tests for highlight.ts — format detection and the syntax tokenizer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileOfCommand, formatFor, stripLineNumbers, tokenize } from "./highlight.ts";
import type { Lang, TokKind } from "./highlight.ts";

const kinds = (src: string, lang: Lang) =>
  tokenize(src, lang).filter((t) => t.k).map((t) => [t.text, t.k] as [string, TokKind]);

test("formatFor: maps extensions, ignores the rest", () => {
  assert.equal(formatFor("/a/b/brief.md"), "md");
  assert.equal(formatFor("src/x.tsx"), "ts");
  assert.equal(formatFor("score.py"), "py");
  assert.equal(formatFor("lib.rs"), "rust");
  assert.equal(formatFor("package.json"), "json");
  assert.equal(formatFor("Makefile"), null);
  assert.equal(formatFor("notes.txt"), null);
});

test("fileOfCommand: finds the file a reader prints", () => {
  assert.equal(fileOfCommand("cat /x/notes.md; ls /x/"), "/x/notes.md");
  assert.equal(fileOfCommand("cd lib && sed -n 1,40p score.py"), "score.py");
  assert.equal(fileOfCommand("head -50 'src/a.ts' | tail -5"), "src/a.ts");
  assert.equal(fileOfCommand("cat a.txt b.md"), "b.md");
});

test("fileOfCommand: writes and non-readers give null", () => {
  assert.equal(fileOfCommand("cat > out.md <<EOF\n# hi\nEOF"), null);
  assert.equal(fileOfCommand("cat <<'EOF' > x.py"), null);
  assert.equal(fileOfCommand("git diff a.ts"), null);
  assert.equal(fileOfCommand("ls; cat a.md"), null);
  assert.equal(fileOfCommand("cat notes.txt"), null);
});

test("stripLineNumbers: drops Read's tab and arrow numbering only when every line has it", () => {
  assert.equal(stripLineNumbers("1\tconst a = 1;\n2\t\n3\treturn a;"), "const a = 1;\n\nreturn a;");
  assert.equal(stripLineNumbers("     9→x\n    10→y"), "x\ny");
  assert.equal(stripLineNumbers("1\tok\nnot numbered"), "1\tok\nnot numbered");
});

test("tokenize: round-trips its input exactly", () => {
  const src = 'export async function f(a: Foo): Promise<void> {\n  // hi\n  return `x${1}` + "y" ?? 0x1f;\n}';
  for (const lang of ["ts", "py", "rust", "sh", "json"] as const) {
    assert.equal(tokenize(src, lang).map((t) => t.text).join(""), src);
  }
});

test("tokenize ts: keywords, strings, comments, types, calls", () => {
  assert.deepEqual(kinds('const x: Foo = bar("s"); // c', "ts"), [
    ["const", "kw"], ["Foo", "type"], ["bar", "fn"], ['"s"', "str"], ["// c", "com"],
  ]);
  assert.deepEqual(kinds("if (a === null) return 1.5e3;", "ts"), [
    ["if", "kw"], ["null", "lit"], ["return", "kw"], ["1.5e3", "num"],
  ]);
});

test("tokenize py: def, decorators, triple-quoted strings, comments", () => {
  assert.deepEqual(kinds('@cache\ndef f(self):\n    """doc\n    more"""\n    return None  # n', "py"), [
    ["@cache", "dec"], ["def", "kw"], ["f", "fn"], ["self", "lit"],
    ['"""doc\n    more"""', "str"], ["return", "kw"], ["None", "lit"], ["# n", "com"],
  ]);
  assert.deepEqual(kinds("x = f'{a}' if b else 2", "py"), [
    ["f'{a}'", "str"], ["if", "kw"], ["else", "kw"], ["2", "num"],
  ]);
});

test("tokenize rust: macros, lifetimes, attributes", () => {
  assert.deepEqual(kinds('#[derive(Debug)]\nfn f<\'a>(s: &\'a str) { println!("{}", s) }', "rust"), [
    ["#[derive(Debug)]", "dec"], ["fn", "kw"], ["'a", "lit"], ["'a", "lit"], ["println!", "fn"], ['"{}"', "str"],
  ]);
  assert.deepEqual(kinds("let v = vec![1]; 'a: loop {}", "rust"), [
    ["let", "kw"], ["vec!", "fn"], ["1", "num"], ["'a", "lit"], ["loop", "kw"],
  ]);
});

test("tokenize sh: # is a comment only at a word start", () => {
  assert.deepEqual(kinds('echo "$HOME" # c', "sh"), [['"$HOME"', "str"], ["# c", "com"]]);
  assert.deepEqual(kinds("echo a#b $1", "sh"), [["$1", "lit"]]);
});

test("tokenize json: keys differ from string values", () => {
  assert.deepEqual(kinds('{"a": "b", "n": -1.5, "t": true}', "json"), [
    ['"a"', "prop"], ['"b"', "str"], ['"n"', "prop"], ["-1.5", "num"], ['"t"', "prop"], ["true", "lit"],
  ]);
});
