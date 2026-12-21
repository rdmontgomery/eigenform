/**
 * transcript-search.ts — the rail's search through what was said in sessions, not
 * just their titles. The rail's query goes to `GET /api/search` (crates/daemon/src/
 * search.rs) once typing pauses; the plain words must all appear in the session's
 * conversation. The `in:` term (facets.ts) sets how far back it reaches: the last
 * 7 days unless it says `in:30d`, `in:12h` or `in:all`.
 *
 * Each new query aborts the one in flight, so the daemon stops scanning for it.
 */

import { parseQuery } from "./facets.ts";

export interface TranscriptHit {
  uuid: string;
  /** The session file's mtime, ms since the epoch. */
  mtime: number;
  /** Messages holding at least one of the words. */
  hits: number;
  role: "user" | "assistant";
  snippet: string;
}

export interface TranscriptResult {
  results: TranscriptHit[];
  scanned: number;
  truncated: boolean;
  elapsed_ms: number;
}

export interface TranscriptQuery {
  q: string;
  since: string;
  words: string[];
}

export type TranscriptState =
  | { status: "idle" }
  | { status: "searching"; query: TranscriptQuery; prev?: TranscriptResult }
  | { status: "done"; query: TranscriptQuery; result: TranscriptResult }
  | { status: "error"; query: TranscriptQuery };

/** Fewer letters than this match too much to be worth a scan. */
export const MIN_QUERY = 3;
export const PAUSE_MS = 250;
export const DEFAULT_WINDOW = "7d";

/** What the daemon is asked for, or null when the rail query has too little to search. */
export function transcriptQuery(query: string): TranscriptQuery | null {
  const { words, window } = parseQuery(query);
  if (words.join("").length < MIN_QUERY) return null;
  return { q: words.join(" "), since: window ?? DEFAULT_WINDOW, words };
}

/** The next window to offer when this one is exhausted, or null at `all`. */
export function widerWindow(since: string): string | null {
  if (since === "all") return null;
  const m = /^(\d+)([dh])$/.exec(since);
  const hours = m ? Number(m[1]) * (m[2] === "d" ? 24 : 1) : 7 * 24;
  if (hours < 7 * 24) return "7d";
  if (hours < 30 * 24) return "30d";
  return "all";
}

export function windowLabel(since: string): string {
  if (since === "all") return "all time";
  const m = /^(\d+)([dh])$/.exec(since);
  if (!m) return since;
  const n = Number(m[1]);
  const unit = m[2] === "d" ? "day" : "hour";
  return n === 1 ? `the last ${unit}` : `the last ${n} ${unit}s`;
}

/** The query with its `in:` term set to `since` (replacing any there). */
export function withWindow(query: string, since: string): string {
  const rest = query.split(/\s+/).filter((t) => t && !/^in:(\d+[dh]|all)$/i.test(t));
  return [...rest, `in:${since}`].join(" ");
}

/** `text` cut into runs, each marked whether it is one of `words` (case ignored). */
export function markWords(text: string, words: readonly string[]): { text: string; hit: boolean }[] {
  const ws = words.filter(Boolean).map(escapeRegExp);
  if (ws.length === 0) return text ? [{ text, hit: false }] : [];
  const re = new RegExp(`(${ws.sort((a, b) => b.length - a.length).join("|")})`, "gi");
  return text
    .split(re)
    .filter((part) => part !== "")
    .map((part) => ({ text: part, hit: isHit(part, words) }));
}

function isHit(part: string, words: readonly string[]): boolean {
  const lower = part.toLowerCase();
  return words.some((w) => w === lower);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface TranscriptSearchOptions {
  onUpdate: (state: TranscriptState) => void;
  fetch?: typeof fetch;
  pauseMs?: number;
}

export interface TranscriptSearch {
  /** The rail's query changed. A query equal to the current one does nothing. */
  set(query: string): void;
  state(): TranscriptState;
  dispose(): void;
}

export function createTranscriptSearch(opts: TranscriptSearchOptions): TranscriptSearch {
  const doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const pauseMs = opts.pauseMs ?? PAUSE_MS;
  let state: TranscriptState = { status: "idle" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: AbortController | null = null;

  const key = (q: TranscriptQuery) => `${q.since}\u0000${q.q}`;
  const update = (next: TranscriptState) => {
    state = next;
    opts.onUpdate(state);
  };
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
    inflight?.abort();
    inflight = null;
  };

  async function run(query: TranscriptQuery) {
    const ctl = new AbortController();
    inflight = ctl;
    const url = `/api/search?q=${encodeURIComponent(query.q)}&since=${encodeURIComponent(query.since)}`;
    try {
      const res = await doFetch(url, { signal: ctl.signal });
      if (!res.ok) throw new Error(String(res.status));
      const result = (await res.json()) as TranscriptResult;
      if (inflight !== ctl) return;
      inflight = null;
      update({ status: "done", query, result });
    } catch {
      if (inflight !== ctl) return; // aborted for a newer query
      inflight = null;
      update({ status: "error", query });
    }
  }

  return {
    set(raw) {
      const query = transcriptQuery(raw);
      if (!query) {
        stop();
        if (state.status !== "idle") update({ status: "idle" });
        return;
      }
      if (state.status !== "idle" && key(state.query) === key(query)) return;
      stop();
      const prev =
        state.status === "done" ? state.result : state.status === "searching" ? state.prev : undefined;
      update(prev ? { status: "searching", query, prev } : { status: "searching", query });
      timer = setTimeout(() => void run(query), pauseMs);
    },
    state: () => state,
    dispose: stop,
  };
}

/**
 * Highlight `words` in a rendered transcript and scroll to the first message that
 * holds them all (else the first holding any). Uses the CSS Custom Highlight API
 * (`::highlight(transcript-hit)`), so the transcript's DOM is left as it is.
 */
export function revealWords(root: HTMLElement, words: readonly string[]): void {
  const ws = words.filter(Boolean);
  if (ws.length === 0) return;
  const blocks = [...root.querySelectorAll<HTMLElement>(".turn-text")];
  const textOf = (e: HTMLElement) => (e.textContent ?? "").toLowerCase();
  const target =
    blocks.find((b) => ws.every((w) => textOf(b).includes(w))) ??
    blocks.find((b) => ws.some((w) => textOf(b).includes(w)));
  target?.scrollIntoView({ block: "center" });

  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const HighlightCtor = (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (!registry || !HighlightCtor) return;
  const ranges: Range[] = [];
  for (const block of blocks) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = (n.textContent ?? "").toLowerCase();
      for (const w of ws) {
        for (let i = text.indexOf(w); i !== -1; i = text.indexOf(w, i + w.length)) {
          const r = document.createRange();
          r.setStart(n, i);
          r.setEnd(n, i + w.length);
          ranges.push(r);
        }
      }
    }
  }
  registry.set("transcript-hit", new HighlightCtor(...ranges));
}

/** Drop the transcript highlight (the preview moved on or closed). */
export function clearRevealedWords(): void {
  (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.delete("transcript-hit");
}
