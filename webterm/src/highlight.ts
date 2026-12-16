/**
 * highlight.ts — a small syntax tokenizer for the transcript's code views:
 * TypeScript/JavaScript, Python, Rust, shell and JSON. It colours keywords,
 * strings, comments, numbers, types, calls and decorators; it does not parse.
 *
 * PURE: no DOM. Tokens are rendered with textContent (rich.ts), never innerHTML.
 */

export type Lang = "ts" | "py" | "rust" | "sh" | "json";
/** What a file's text should render as: a language, or markdown. */
export type Format = Lang | "md";

export type TokKind = "kw" | "str" | "com" | "num" | "lit" | "type" | "fn" | "dec" | "prop";

export interface Tok {
  text: string;
  k?: TokKind;
}

const EXT: Record<string, Format> = {
  ts: "ts", tsx: "ts", mts: "ts", cts: "ts", js: "ts", jsx: "ts", mjs: "ts", cjs: "ts",
  py: "py", pyi: "py",
  rs: "rust",
  sh: "sh", bash: "sh", zsh: "sh",
  json: "json", jsonc: "json", jsonl: "json",
  md: "md", markdown: "md", mdx: "md",
};

/** The format a path's extension names, or null for anything else. */
export function formatFor(path: string): Format | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(path.trim());
  return m ? (EXT[m[1]!.toLowerCase()] ?? null) : null;
}

const READERS = new Set(["cat", "head", "tail", "sed", "bat", "less", "more"]);

/**
 * The file a shell command prints, when the command starts by reading one
 * (`cat x.md`, `sed -n 1,40p y.py`, `cd d && head z.ts`). A write such as
 * `cat > f` or `cat <<EOF` prints nothing worth formatting, so it gives null.
 */
export function fileOfCommand(command: string): string | null {
  for (const seg of command.split(/&&|\|\||;|\n|\|/)) {
    const words = seg.trim().split(/\s+/).filter((w) => w !== "");
    if (words.length === 0) continue;
    if (words[0] === "cd") continue;
    if (!READERS.has(words[0]!)) return null;
    if (words.some((w) => w.startsWith(">") || w.startsWith("<"))) return null;
    for (const w of words.slice(1)) {
      const path = w.replace(/^["']|["']$/g, "");
      if (!path.startsWith("-") && formatFor(path) !== null) return path;
    }
    return null;
  }
  return null;
}

/** Read's output numbers each line (`12\t…` or `    12→…`); drop the numbers. */
export function stripLineNumbers(out: string): string {
  const lines = out.split("\n");
  const numbered = /^\s*\d+(\t|→)/;
  const body = lines.filter((l) => l !== "");
  if (body.length === 0 || !body.every((l) => numbered.test(l))) return out;
  return lines.map((l) => l.replace(numbered, "")).join("\n");
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

interface Rule {
  re: RegExp;
  k: TokKind | "ident";
  /** Only match where this holds (shell's `#` needs a word boundary before it). */
  when?: (src: string, i: number) => boolean;
}

interface Spec {
  rules: Rule[];
  kw: Set<string>;
  lit: Set<string>;
  /** Treat Capitalised identifiers as types. */
  capsAreTypes: boolean;
}

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

const NUM = /(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[a-zA-Z_\d]*/y;

const SPECS: Record<Lang, Spec> = {
  ts: {
    rules: [
      { re: /\/\/[^\n]*/y, k: "com" },
      { re: /\/\*[\s\S]*?(?:\*\/|$)/y, k: "com" },
      { re: /"(?:\\.|[^"\\\n])*"?/y, k: "str" },
      { re: /'(?:\\.|[^'\\\n])*'?/y, k: "str" },
      { re: /`(?:\\[\s\S]|[^`\\])*`?/y, k: "str" },
      { re: /@[A-Za-z_$][\w$]*/y, k: "dec" },
      { re: NUM, k: "num" },
      { re: /[A-Za-z_$][\w$]*/y, k: "ident" },
    ],
    kw: words(`abstract as async await break case catch class const continue debugger declare
      default delete do else enum export extends finally for from function get if implements
      import in infer instanceof interface keyof let namespace new of private protected public
      readonly return satisfies set static super switch throw try type typeof var void while
      with yield`),
    lit: words("true false null undefined this NaN Infinity"),
    capsAreTypes: true,
  },
  py: {
    rules: [
      { re: /#[^\n]*/y, k: "com" },
      { re: /[rRbBuUfF]{0,2}("""|''')[\s\S]*?(?:\1|$)/y, k: "str" },
      { re: /[rRbBuUfF]{0,2}"(?:\\.|[^"\\\n])*"?/y, k: "str" },
      { re: /[rRbBuUfF]{0,2}'(?:\\.|[^'\\\n])*'?/y, k: "str" },
      { re: /@[A-Za-z_][\w.]*/y, k: "dec" },
      { re: NUM, k: "num" },
      { re: /[A-Za-z_]\w*/y, k: "ident" },
    ],
    kw: words(`and as assert async await break class continue def del elif else except finally
      for from global if import in is lambda match case nonlocal not or pass raise return try
      while with yield`),
    lit: words("True False None self cls"),
    capsAreTypes: true,
  },
  rust: {
    rules: [
      { re: /\/\/[^\n]*/y, k: "com" },
      { re: /\/\*[\s\S]*?(?:\*\/|$)/y, k: "com" },
      { re: /b?r(#*)"[\s\S]*?(?:"\1|$)/y, k: "str" },
      { re: /b?"(?:\\[\s\S]|[^"\\])*"?/y, k: "str" },
      { re: /b?'(?:\\.|[^'\\\n])'/y, k: "str" },
      { re: /'[A-Za-z_]\w*/y, k: "lit" },
      { re: /#!?\[[^\]\n]*\]/y, k: "dec" },
      { re: NUM, k: "num" },
      { re: /[A-Za-z_]\w*!?/y, k: "ident" },
    ],
    kw: words(`as async await break const continue crate dyn else enum extern fn for if impl in
      let loop match mod move mut pub ref return static struct super trait type unsafe use where
      while`),
    lit: words("true false self Self None Some Ok Err"),
    capsAreTypes: true,
  },
  sh: {
    rules: [
      { re: /#[^\n]*/y, k: "com", when: (s, i) => i === 0 || /\s/.test(s[i - 1]!) },
      { re: /"(?:\\[\s\S]|[^"\\])*"?/y, k: "str" },
      { re: /'[^']*'?/y, k: "str" },
      { re: /\$\{[^}\n]*\}?|\$[A-Za-z_]\w*|\$[0-9#?@*$!-]/y, k: "lit" },
      { re: /\b\d+\b/y, k: "num" },
      { re: /[A-Za-z_][\w-]*/y, k: "ident" },
    ],
    kw: words(`if then else elif fi for while until do done case esac in function return export
      local readonly set unset shift exit break continue source`),
    lit: words("true false"),
    capsAreTypes: false,
  },
  json: {
    rules: [
      { re: /"(?:\\.|[^"\\\n])*"(?=\s*:)/y, k: "prop" },
      { re: /"(?:\\.|[^"\\\n])*"?/y, k: "str" },
      { re: /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y, k: "num" },
      { re: /[A-Za-z_]\w*/y, k: "ident" },
    ],
    kw: new Set(),
    lit: words("true false null"),
    capsAreTypes: false,
  },
};

function classify(word: string, src: string, end: number, spec: Spec): TokKind | undefined {
  if (spec.kw.has(word)) return "kw";
  if (spec.lit.has(word)) return "lit";
  if (word.endsWith("!")) return "fn";
  if (/^\s*\(/.test(src.slice(end, end + 8))) return "fn";
  if (spec.capsAreTypes && /^[A-Z]/.test(word)) return "type";
  return undefined;
}

/** Split `src` into tokens whose texts concatenate back to `src` exactly. */
export function tokenize(src: string, lang: Lang): Tok[] {
  const spec = SPECS[lang];
  const out: Tok[] = [];
  let plain = "";
  const flush = () => {
    if (plain) out.push({ text: plain });
    plain = "";
  };
  let i = 0;
  outer: while (i < src.length) {
    for (const r of spec.rules) {
      if (r.when && !r.when(src, i)) continue;
      r.re.lastIndex = i;
      const m = r.re.exec(src);
      if (!m || m[0] === "") continue;
      const text = m[0];
      const end = i + text.length;
      const k = r.k === "ident" ? classify(text, src, end, spec) : r.k;
      if (k === undefined) {
        plain += text;
      } else {
        flush();
        out.push({ text, k });
      }
      i = end;
      continue outer;
    }
    plain += src[i];
    i++;
  }
  flush();
  return out;
}
