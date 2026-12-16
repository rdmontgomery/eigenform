/**
 * markdown.ts — the inline half of the transcript's markdown view: code spans,
 * bold, italics and links within one block's text. Blocks come from mdBlocks
 * (annotate.ts); rich.ts builds the DOM with textContent.
 *
 * PURE: no DOM.
 */

export type InlineKind = "text" | "code" | "strong" | "em" | "link";

export interface Inline {
  k: InlineKind;
  text: string;
  /** link only: an http(s) URL. Any other scheme stays plain text. */
  href?: string;
}

const INLINE =
  /`([^`]+)`|\*\*([^*]+?)\*\*|__([^_]+?)__|(?<![\w*])\*(?![\s*])([^*]+?)(?<!\s)\*(?![\w*])|\[([^\]]+)\]\(([^)\s]+)\)/g;

export function inlineSpans(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  const push = (s: Inline) => {
    const prev = out[out.length - 1];
    if (s.k === "text" && prev?.k === "text") prev.text += s.text;
    else out.push(s);
  };
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) push({ k: "text", text: text.slice(last, m.index) });
    if (m[1] !== undefined) push({ k: "code", text: m[1] });
    else if (m[2] !== undefined || m[3] !== undefined) push({ k: "strong", text: (m[2] ?? m[3])! });
    else if (m[4] !== undefined) push({ k: "em", text: m[4] });
    else if (/^https?:\/\//i.test(m[6]!)) push({ k: "link", text: m[5]!, href: m[6]! });
    else push({ k: "text", text: m[5]! });
    last = m.index + m[0].length;
  }
  if (last < text.length) push({ k: "text", text: text.slice(last) });
  return out;
}

/** A markdown table block's rows as cells, without its `|---|` alignment row. */
export function tableRows(text: string): string[][] {
  return text
    .split("\n")
    .filter((r) => !/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(r))
    .map((r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
}
