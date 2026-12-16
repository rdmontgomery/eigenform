/**
 * rich.ts — DOM for the transcript's readable outputs: syntax-highlighted code,
 * rendered markdown, and a drag grip that resizes an output box.
 *
 * Agent-written text reaches the DOM only through textContent; a link gets an
 * href only when it is http(s).
 */

import { el } from "./dom.ts";
import { formatFor, tokenize } from "./highlight.ts";
import type { Format, Lang } from "./highlight.ts";
import { mdBlocks } from "./annotate.ts";
import { inlineSpans, tableRows } from "./markdown.ts";

/** Fill `parent` with `src` coloured as `lang`. */
export function appendCode(parent: HTMLElement, src: string, lang: Lang): void {
  for (const t of tokenize(src, lang)) {
    if (t.k === undefined) {
      parent.append(document.createTextNode(t.text));
    } else {
      const s = el("span", `hl-${t.k}`);
      s.textContent = t.text;
      parent.append(s);
    }
  }
}

function appendInline(parent: HTMLElement, text: string): void {
  for (const s of inlineSpans(text)) {
    if (s.k === "text") {
      parent.append(document.createTextNode(s.text));
    } else if (s.k === "link") {
      const a = el("a", "md-link");
      a.textContent = s.text;
      a.href = s.href!;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      parent.append(a);
    } else {
      const tag = s.k === "code" ? "code" : s.k === "strong" ? "strong" : "em";
      const e = el(tag, `md-${s.k}`);
      e.textContent = s.text;
      parent.append(e);
    }
  }
}

/** A fence's info string as a language this view colours, if it is one. */
function fenceLang(info: string | undefined): Lang | null {
  if (!info) return null;
  const f = formatFor(`x.${info}`) ?? ({ typescript: "ts", javascript: "ts", python: "py", shell: "sh", console: "sh" } as Record<string, Format>)[info.toLowerCase()] ?? null;
  return f === "md" ? null : f;
}

/** Render markdown source as a block of headings, lists, code, quotes and tables. */
export function renderMarkdown(src: string): HTMLElement {
  const root = el("div", "md");
  for (const b of mdBlocks(src)) {
    switch (b.type) {
      case "code": {
        const pre = el("pre", "md-pre");
        const lang = fenceLang(b.lang);
        if (lang) appendCode(pre, b.text, lang);
        else pre.textContent = b.text;
        root.append(pre);
        break;
      }
      case "li": {
        const row = el("div", "md-li");
        row.style.paddingLeft = `${b.depth * 16 + 16}px`;
        const mark = el("span", "md-li-mark");
        mark.textContent = b.marker ?? "•";
        row.append(mark);
        appendInline(row, b.text);
        root.append(row);
        break;
      }
      case "quote": {
        const q = el("blockquote", "md-quote");
        appendInline(q, b.text);
        root.append(q);
        break;
      }
      case "table": {
        const table = el("table", "md-table");
        tableRows(b.text).forEach((cells, r) => {
          const tr = el("tr");
          for (const c of cells) {
            const td = el(r === 0 ? "th" : "td");
            appendInline(td, c);
            tr.append(td);
          }
          table.append(tr);
        });
        const scroll = el("div", "md-table-wrap");
        scroll.append(table);
        root.append(scroll);
        break;
      }
      case "p": {
        const p = el("p", "md-p");
        appendInline(p, b.text);
        root.append(p);
        break;
      }
      default: {
        const h = el(b.type, `md-h md-${b.type}`);
        appendInline(h, b.text);
        root.append(h);
      }
    }
  }
  return root;
}

/** Fill an output box with `text` rendered as `format` (plain when null). */
export function fillOutput(box: HTMLElement, text: string, format: Format | null): void {
  box.replaceChildren();
  box.classList.toggle("tool-inset-box--md", format === "md");
  if (format === "md") box.append(renderMarkdown(text));
  else if (format) appendCode(box, text, format);
  else box.textContent = text;
}

const MIN_H = 48;

/**
 * Put a drag grip under `box`. Dragging sets the box's height; double-click
 * fits it to its content, and a second double-click returns it to the default.
 * `sizes[key]` keeps the height across re-renders; `changed` persists it.
 */
export function resizeGrip(
  box: HTMLElement,
  key: string,
  sizes: Record<string, number>,
  changed: () => void,
): HTMLElement {
  const apply = (h: number | undefined) => {
    if (h === undefined) {
      box.style.removeProperty("height");
      box.style.removeProperty("max-height");
    } else {
      box.style.height = `${h}px`;
      box.style.maxHeight = "none";
    }
  };
  apply(sizes[key]);

  const grip = el("div", "tool-grip");
  grip.title = "Drag to resize · double-click to fit";
  grip.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const y0 = e.clientY;
    const h0 = box.getBoundingClientRect().height;
    grip.setPointerCapture(e.pointerId);
    grip.classList.add("tool-grip--drag");
    const move = (m: PointerEvent) => {
      sizes[key] = Math.max(MIN_H, Math.round(h0 + m.clientY - y0));
      apply(sizes[key]);
    };
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      grip.classList.remove("tool-grip--drag");
      changed();
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  });
  grip.addEventListener("click", (e) => e.stopPropagation());
  grip.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    const had = sizes[key];
    apply(undefined);
    box.style.maxHeight = "none";
    const fit = Math.max(MIN_H, Math.ceil(box.getBoundingClientRect().height));
    if (had === fit) delete sizes[key];
    else sizes[key] = fit;
    apply(sizes[key]);
    changed();
  });
  return grip;
}
