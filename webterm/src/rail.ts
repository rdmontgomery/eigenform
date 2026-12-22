// The rail: search box + age-grouped session roster + footer. Owns the rows'
// presentation state — search query, folded groups, keyboard selection and the
// preview float, inline-rename label overrides. What a row *does* (launch,
// fork, which one backs the active tab) is the shell's, passed in as callbacks.

import { el, KeyedEls, setText, setTitle, syncChildren } from "./dom.ts";
import { icon } from "./icons.ts";
import { createForestPreview } from "./forest-preview.ts";
import type { ForestPreviewHandle } from "./forest-preview.ts";
import { adoptPtyOverrides, filterRows, type RosterRow } from "./roster.ts";
import { splitPinned } from "./pins.ts";
import { ageGroup, relativeRecency, type AgeGroup } from "./shell-helpers.ts";
import { dotClasses, dotTitle, inkVar, livenessTag } from "./status.ts";
import { noteLine } from "./notes.ts";
import { matchesFacets, parseQuery } from "./facets.ts";
import {
  createTranscriptSearch,
  markWords,
  widerWindow,
  windowLabel,
  withWindow,
  type TranscriptHit,
  type TranscriptState,
} from "./transcript-search.ts";

const LS_OVERRIDES = "eigenform:term:overrides:v1";
const LS_GROUPS = "eigenform:term:rail-groups:v1";

/** A rail group: the pinned sessions on top, an age bucket for interactive sessions,
 *  or the one "headless" bucket that gathers every `claude -p` / SDK run regardless
 *  of age. */
type RailGroup = "pinned" | AgeGroup | "headless" | "transcripts";

const GROUP_LABELS: Record<RailGroup, string> = {
  pinned: "Pinned",
  today: "Today",
  week: "This week",
  earlier: "Earlier",
  headless: "Headless",
  transcripts: "In transcripts",
};
/** Groups that start folded until the user opens them. Headless runs are
 *  scripted noise next to the sessions you're driving by hand. */
const FOLDED_BY_DEFAULT: ReadonlySet<RailGroup> = new Set(["headless"]);
const GROUP_ORDER: AgeGroup[] = ["today", "week", "earlier"];

export interface RailElements {
  scroll: HTMLElement;
  foot: HTMLElement;
  searchInput: HTMLInputElement;
  searchClear: HTMLButtonElement;
}

export interface RailDeps {
  /** True when this row backs the active tab. */
  isActive: (row: RosterRow) => boolean;
  /** Launch/attach the row's session (double-click, Enter, preview Launch). */
  onLaunch: (row: RosterRow) => void;
  /** The preview forked the session at a turn: open the branch with `text` staged. */
  onFork: (newUuid: string, text: string) => void;
  /** Re-fetch the roster (after a rename commits or is cancelled). */
  onRefresh: () => void;
  /** True when Claude is waiting on this row's plan (plan gate). */
  hasPlanReview?: (row: RosterRow) => boolean;
  /** True when this row's session submitted an outbox that waits on the operator. */
  hasOutbox?: (row: RosterRow) => boolean;
  /** Pin or unpin the row's session (the row's pin toggle, the preview's Pin button). */
  onTogglePin?: (row: RosterRow) => void;
  /** True when an overstory tab holds the row's session (the preview says so). */
  hasTab?: (row: RosterRow) => boolean;
  /** Your note to self on a session (notes.ts): shown on its row, edited in the preview. */
  notes?: { get(uuid: string): string | null; set(uuid: string, text: string): void };
}

export interface RailHandle {
  /** Replace the roster and re-render. */
  setRows(rows: RosterRow[]): void;
  /** The latest roster (unfiltered). */
  rows(): RosterRow[];
  /** Re-render from current state (e.g. the active tab changed). */
  render(): void;
  /** User label overrides (uuid or ptyId → label), for buildRoster + tab titles. */
  overrides(): Readonly<Record<string, string>>;
  /** Scroll a row into view, if it's rendered (not folded away or filtered out). */
  reveal(key: string): void;
  /** Replace the pinned session uuids (oldest pin first) and re-render. */
  setPins(uuids: readonly string[]): void;
  isPinned(row: RosterRow): boolean;
  /** Redraw the open preview's changeable parts (its pin, place, note). */
  refreshPreview(): void;
}

export function mountRail(els: RailElements, deps: RailDeps): RailHandle {
  const { scroll: railScroll, foot: railFoot, searchInput, searchClear } = els;


  let overrides: Record<string, string> = {};
  try {
    overrides = JSON.parse(localStorage.getItem(LS_OVERRIDES) ?? "{}") as Record<string, string>;
  } catch {
    overrides = {};
  }

  function saveOverride(key: string, value: string | null) {
    if (value === null) delete overrides[key];
    else overrides[key] = value;
    localStorage.setItem(LS_OVERRIDES, JSON.stringify(overrides));
  }

  /** Swap a row's label for an inline editor. Enter or blur commits; Esc
   *  cancels. An empty name drops the override (back to the automatic title);
   *  an unchanged one stores nothing, so a later AI title can still land. */
  function startRename(row: RosterRow, labelEl: HTMLElement) {
    const input = document.createElement("input");
    input.className = "rail-rename-input";
    input.value = row.label;
    input.spellcheck = false;
    labelEl.replaceWith(input);
    input.focus();
    input.select();

    let done = false;
    const finish = (save: boolean) => {
      if (done) return;
      done = true;
      const key = row.uuid ?? row.ptyId;
      const next = input.value.trim();
      if (save && key && next !== row.label) saveOverride(key, next || null);
      if (document.activeElement === input) input.blur();
      // Back to the plain label now; the refresh then re-renders from the
      // roster (the renderRail guard only holds off while the input has focus).
      input.replaceWith(labelEl);
      deps.onRefresh();
    };

    input.addEventListener("blur", () => {
      // The window losing focus (alt-tab, devtools) blurs the input too; that
      // isn't the user leaving the field, and focus comes back to it.
      if (!document.hasFocus()) return;
      finish(true);
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === "Escape") {
        // Keep these off the rail's keydown: Enter there launches the row.
        ev.preventDefault();
        ev.stopPropagation();
        finish(ev.key === "Enter");
      }
    });
    // Pointer events inside the editor are the editor's: a click would
    // reselect the row (pulling focus off the input and committing mid-edit),
    // a double-click to select a word would launch the session.
    for (const type of ["pointerdown", "mousedown", "click", "dblclick"] as const) {
      input.addEventListener(type, (ev) => ev.stopPropagation());
    }
  }

  /** Folded rail groups (true = collapsed). Persisted across reloads; a group
   *  never toggled falls back to FOLDED_BY_DEFAULT. */
  let foldedGroups: Partial<Record<RailGroup, boolean>> = {};
  try {
    foldedGroups = JSON.parse(localStorage.getItem(LS_GROUPS) ?? "{}") as Partial<
      Record<RailGroup, boolean>
    >;
  } catch {
    foldedGroups = {};
  }

  function isFolded(group: RailGroup): boolean {
    return foldedGroups[group] ?? FOLDED_BY_DEFAULT.has(group);
  }

  function toggleGroup(group: RailGroup) {
    foldedGroups[group] = !isFolded(group);
    localStorage.setItem(LS_GROUPS, JSON.stringify(foldedGroups));
    renderRail();
  }

  /** Latest fetched roster — re-rendered locally on search input / tab switch. */
  let lastRows: RosterRow[] = [];
  let searchQuery = "";

  // Search through what was said, below the title matches (transcript-search.ts).
  const transcript = createTranscriptSearch({ onUpdate: () => renderSoon() });
  /** Rows shown under "In transcripts": their preview marks the words. */
  const transcriptRows = new Set<string>();
  const transcriptWords = (): readonly string[] | undefined => {
    const st = transcript.state();
    return st.status === "idle" ? undefined : st.query.words;
  };

  // ── Forest selection + preview float ──────────────────────────────────────
  // Focusing a row (click or ↑/↓) selects it and previews its transcript; launch
  // is a separate commit (Enter / double-click / the float's Launch button).
  let selectedKey: string | null = null;
  /** Flattened, group-ordered visible rows — the keyboard-nav order. */
  let visibleRows: RosterRow[] = [];
  /** row.key → its rendered rail button, for focus/scroll + selected styling. */
  const rowEls = new Map<string, HTMLElement>(); // the rows shown now, by key
  const rowCache = new KeyedEls();
  const latestRows = new Map<string, RosterRow>();
  const headerEls = new Map<RailGroup, { header: HTMLElement; count: HTMLElement }>();
  const emptyEl = el("div", "rail-empty");

  let pins: readonly string[] = [];
  const isPinned = (row: RosterRow) => !!row.uuid && pins.includes(row.uuid);

  const preview: ForestPreviewHandle = createForestPreview({
    onLaunch: (row) => {
      deps.onLaunch(row);
      preview.hide();
    },
    onFork: (newUuid, text) => deps.onFork(newUuid, text),
    ...(deps.onTogglePin ? { onTogglePin: deps.onTogglePin, isPinned } : {}),
    ...(deps.hasTab ? { hasTab: deps.hasTab } : {}),
    ...(deps.notes ? { notes: deps.notes } : {}),
    onRename: (row) => renameRow(row),
  });

  /** Rename a shown row in place (its label turns into the editor). */
  function renameRow(row: RosterRow) {
    const labelEl = rowEls.get(row.key)?.querySelector<HTMLElement>(".rail-row-label");
    if (labelEl) startRename(latestRows.get(row.key) ?? row, labelEl);
  }

  /** Focus a row: mark it selected and float its preview. */
  function selectRow(row: RosterRow) {
    selectedKey = row.key;
    for (const [key, elm] of rowEls) {
      elm.classList.toggle("rail-row--selected", key === selectedKey);
    }
    const anchor = rowEls.get(row.key);
    if (anchor) {
      anchor.focus({ preventScroll: true });
      anchor.scrollIntoView({ block: "nearest" });
      preview.show(row, anchor, transcriptRows.has(row.key) ? transcriptWords() : undefined);
    }
  }

  /** Clear selection and dismiss the preview float. */
  function clearSelection() {
    selectedKey = null;
    for (const elm of rowEls.values()) elm.classList.remove("rail-row--selected");
    preview.hide();
  }

  /** Move selection by `delta` through the visible rows (clamped at the ends). */
  function moveSelection(delta: number) {
    if (visibleRows.length === 0) return;
    const i = visibleRows.findIndex((r) => r.key === selectedKey);
    const next = i === -1 ? (delta > 0 ? 0 : visibleRows.length - 1)
                         : Math.min(visibleRows.length - 1, Math.max(0, i + delta));
    selectRow(visibleRows[next]!);
  }

  // Keyboard nav for the forest: ↑/↓ move selection (driving the preview),
  // Enter launches, F2 renames, Esc dismisses. Ignored while a rename input has focus so
  // typing is never hijacked. The search box is a sibling of railScroll, so its
  // own typing is unaffected; ArrowDown from search jumps into the list.
  railScroll.addEventListener("keydown", (e) => {
    if (document.activeElement instanceof HTMLInputElement) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveSelection(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveSelection(-1);
    } else if (e.key === "Enter") {
      const row = visibleRows.find((r) => r.key === selectedKey);
      if (row) {
        e.preventDefault();
        deps.onLaunch(row);
        preview.hide();
      }
    } else if (e.key === "F2") {
      const row = visibleRows.find((r) => r.key === selectedKey);
      if (row) {
        e.preventDefault();
        renameRow(row);
      }
    } else if (e.key === " ") {
      // What Space did when rows were <button>s: select the focused row.
      const t = e.target as HTMLElement | null;
      const key = t && [...rowEls].find(([, elm]) => elm === t)?.[0];
      const row = key ? visibleRows.find((r) => r.key === key) : undefined;
      if (row) {
        e.preventDefault();
        selectRow(row);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      clearSelection();
    }
  });

  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" && visibleRows.length > 0) {
      e.preventDefault();
      selectRow(visibleRows[0]!);
    }
  });

  // Dismiss the preview when clicking outside it and outside the rail rows
  // (clicking another row re-selects via that row's own handler).
  document.addEventListener("pointerdown", (e) => {
    if (!preview.isOpen()) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.closest(".forest-preview") || t.closest(".rail-row"))) return;
    clearSelection();
  });

  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value.trim().toLowerCase();
    searchClear.hidden = searchInput.value === "";
    transcript.set(searchInput.value);
    renderSoon();
  });

  // Filtering thousands of rows takes longer than a frame. Rendering after the next
  // paint lets the typed letter show first, and folds a burst of keystrokes and
  // search updates into one render.
  let renderQueued = false;
  function renderSoon() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() =>
      setTimeout(() => {
        if (renderQueued) renderRail();
      }),
    );
  }

  searchClear.addEventListener("click", () => {
    searchInput.value = "";
    searchInput.dispatchEvent(new Event("input"));
    searchInput.focus();
  });

  function renderRail() {
    renderQueued = false;
    // Guard: don't clobber an active inline-rename input.
    if (railScroll.contains(document.activeElement) &&
        document.activeElement instanceof HTMLInputElement &&
        document.activeElement.classList.contains("rail-rename-input")) {
      return;
    }
    const now = Date.now();
    rowEls.clear();
    visibleRows = [];
    // Rows and group headers keep their elements across renders (the roster poll
    // re-renders every 3s and on each forest push): a rebuilt row eats a click or a
    // double-click that straddles the render. A row is rebuilt only when what it
    // shows changes; its listeners read the latest row by key.
    const want: HTMLElement[] = [];

    const rows = searchQuery ? filterRows(lastRows, searchQuery) : lastRows;
    for (const r of rows) latestRows.set(r.key, r);

    const tstate = searchQuery ? transcript.state() : ({ status: "idle" } as const);
    if (rows.length === 0 && tstate.status === "idle") {
      setText(emptyEl, searchQuery ? "no matching sessions" : "no sessions");
      want.push(emptyEl);
    }

    // Pinned sessions sit above everything, in pin order. The rest bucket by age;
    // headless runs share one group at the bottom so a batch of `claude -p` jobs
    // never buries the sessions you drive.
    const { pinned, rest } = splitPinned(rows, pins);
    const buckets: [RailGroup, RosterRow[]][] = [["pinned", pinned]];
    for (const g of GROUP_ORDER) {
      buckets.push([g, rest.filter((r) => !r.headless && ageGroup(r.recency, now) === g)]);
    }
    buckets.push(["headless", rest.filter((r) => r.headless)]);

    for (const [group, groupRows] of buckets) {
      if (groupRows.length === 0) continue;

      // A fold hides the group's rows (the count still says how many). While a
      // search is active, folds are ignored — hiding matches inside a folded
      // group would make the search read as "no results" for no visible reason.
      const folded = !searchQuery && isFolded(group);
      // A folded headless group still says how many of its runs are live.
      const liveCount = groupRows.filter((r) => r.liveness !== "none").length;
      const countText =
        group === "headless" && liveCount > 0 ? `${liveCount} live · ${groupRows.length}` : String(groupRows.length);
      want.push(groupHeader(group, folded, countText));

      if (folded) continue;

      for (const row of groupRows) {
        visibleRows.push(row);
        const item = railRow(row, now);
        rowEls.set(row.key, item);
        want.push(item);
      }
    }
    transcriptRows.clear();
    if (tstate.status !== "idle") renderTranscriptHits(tstate, want, now);

    // A row the search hides keeps its element while its session is in the roster:
    // rebuilding thousands of rows when the search clears takes about a second.
    const inRoster = new Set(lastRows.map((r) => r.key));
    rowCache.sweep((k) => inRoster.has(k));
    for (const k of latestRows.keys()) if (!rowEls.has(k)) latestRows.delete(k);
    syncChildren(railScroll, want);

    // Preserve selection across re-renders; drop it (and the float) if the
    // selected row is gone (e.g. filtered out or no longer in the roster).
    for (const [key, item] of rowEls) {
      item.classList.toggle("rail-row--selected", key === selectedKey);
      item.classList.toggle("rail-row--active", deps.isActive(latestRows.get(key)!));
    }
    if (selectedKey !== null && !rowEls.has(selectedKey)) clearSelection();

    renderRailFoot();
  }

  /** A group's header, kept across renders and updated in place. */
  function groupHeader(group: RailGroup, folded: boolean, countText: string): HTMLElement {
    let h = headerEls.get(group);
    if (!h) {
      const header = el("button", "rail-group-header");
      const caret = el("span", "rail-group-caret");
      caret.append(icon("chevron", 11));
      const label = el("span", "rail-group-label");
      label.textContent = GROUP_LABELS[group];
      const rule = el("span", "rail-group-rule");
      const count = el("span", "rail-group-count");
      header.append(caret, label, rule, count);
      header.addEventListener("click", () => toggleGroup(group));
      h = { header, count };
      headerEls.set(group, h);
    }
    h.header.classList.toggle("rail-group-header--folded", folded);
    setTitle(h.header, folded ? "Show group" : "Hide group");
    setText(h.count, countText);
    return h.header;
  }

  /** The row's element: the one it had while what it shows is unchanged. */
  const noteOf = (row: RosterRow) => (row.uuid ? (deps.notes?.get(row.uuid) ?? null) : null);

  /** Sessions whose conversation holds the words, under the title matches: each one
   *  not already listed above, with the passage that matched. Then a line saying
   *  how far back it looked, with a button to look further. */
  function renderTranscriptHits(
    st: Exclude<TranscriptState, { status: "idle" }>,
    want: HTMLElement[],
    now: number,
  ) {
    const result = st.status === "done" ? st.result : st.status === "searching" ? st.prev : undefined;
    const byUuid = new Map<string, RosterRow>();
    for (const r of lastRows) if (r.uuid) byUuid.set(r.uuid, r);
    const { facets } = parseQuery(searchQuery);
    const shown: [RosterRow, TranscriptHit][] = [];
    for (const hit of result?.results ?? []) {
      const row = byUuid.get(hit.uuid);
      if (!row || rowEls.has(row.key) || !matchesFacets(facets, row.facets)) continue;
      shown.push([row, hit]);
    }
    if (shown.length > 0 || st.status !== "searching") {
      want.push(groupHeader("transcripts", false, String(shown.length)));
    }
    for (const [row, hit] of shown) {
      latestRows.set(row.key, row);
      visibleRows.push(row);
      transcriptRows.add(row.key);
      const item = transcriptRow(row, hit, st.query.words, now);
      rowEls.set(row.key, item);
      want.push(item);
    }
    want.push(transcriptFoot(st, shown.length));
  }

  function transcriptRow(row: RosterRow, hit: TranscriptHit, words: readonly string[], now: number): HTMLElement {
    const sig = JSON.stringify([rowSig(row, now), hit.snippet, hit.role, hit.hits, words]);
    return rowCache.get(`t:${row.key}`, sig, () => {
      const item = renderRailRow(row, now);
      item.classList.add("rail-row--hit");
      const snip = el("span", "rail-row-snippet");
      const who = el("span", "rail-row-snippet-who");
      who.textContent = hit.role === "user" ? "you" : "claude";
      snip.append(who);
      for (const part of markWords(hit.snippet, words)) {
        if (part.hit) {
          const m = el("mark");
          m.textContent = part.text;
          snip.append(m);
        } else {
          snip.append(document.createTextNode(part.text));
        }
      }
      snip.title = `${hit.hits} message${hit.hits === 1 ? "" : "s"} mention ${words.join(" / ")}`;
      item.querySelector(".rail-row-body")?.append(snip);
      return item;
    });
  }

  function transcriptFoot(st: Exclude<TranscriptState, { status: "idle" }>, shown: number): HTMLElement {
    const since = st.query.since;
    const span = windowLabel(since);
    let text: string;
    if (st.status === "searching") text = `searching ${span}…`;
    else if (st.status === "error") text = "transcript search failed";
    else if (st.result.truncated) text = `newest ${st.result.results.length} from ${span}`;
    else text = shown === 0 ? `nothing in ${span}` : `${span} · ${st.result.scanned} sessions read`;
    const wider = st.status === "done" && !st.result.truncated ? widerWindow(since) : null;
    const sig = JSON.stringify([text, wider]);
    return rowCache.get("transcript-foot", sig, () => {
      const foot = el("div", "rail-transcript-foot");
      const label = el("span", "rail-transcript-foot-text");
      label.textContent = text;
      foot.append(label);
      if (wider) {
        const btn = el("button", "rail-transcript-wider");
        btn.type = "button";
        btn.textContent = `search ${windowLabel(wider)}`;
        btn.title = `Adds in:${wider} to the search; in:all reaches every session`;
        btn.addEventListener("click", () => {
          searchInput.value = withWindow(searchInput.value, wider);
          searchInput.dispatchEvent(new Event("input"));
        });
        foot.append(btn);
      }
      return foot;
    });
  }

  function rowSig(row: RosterRow, now: number): string {
    return JSON.stringify([
      row.label,
      row.cwd,
      row.cwdChip,
      row.activity,
      row.liveness,
      !!deps.hasPlanReview?.(row),
      !!deps.hasOutbox?.(row),
      row.engine,
      row.peer,
      row.msgCount,
      relativeRecency(row.recency, now),
      isPinned(row),
      !!row.uuid,
      deps.hasTab?.(row) ?? true,
      noteOf(row),
    ]);
  }

  function railRow(row: RosterRow, now: number): HTMLElement {
    return rowCache.get(row.key, rowSig(row, now), () => renderRailRow(row, now));
  }

  function renderRailRow(row: RosterRow, now: number): HTMLElement {
    // Not a <button>: the rename editor nests an <input> inside the row, and a
    // button's activation behavior turns a Space typed in that input into a
    // click on the row (stealing focus, committing the rename mid-word).
    const item = el("div", "rail-row");
    item.tabIndex = 0;
    item.setAttribute("role", "button");
    item.style.setProperty("--row-ink", inkVar(row.cwd, row.cwdChip));

    const dotWrap = el("span", "rail-row-dot");
    const dot = el("span", dotClasses(row.activity, row.liveness));
    dot.title = dotTitle(row.activity, row.liveness);
    dotWrap.append(dot);

    const body = el("span", "rail-row-body");
    const labelEl = el("span", "rail-row-label");
    labelEl.textContent = row.label;
    const meta = el("span", "rail-row-meta");
    const project = el("span", "rail-row-project");
    project.textContent = row.cwdChip;
    meta.append(project);
    if (deps.hasPlanReview?.(row)) {
      const pending = el("span", "rail-row-review");
      pending.textContent = "plan review";
      pending.title = "Claude is waiting on plan approval: open the session to review it";
      meta.append(pending);
    }
    if (deps.hasOutbox?.(row)) {
      const pending = el("span", "rail-row-review");
      pending.textContent = "to approve";
      pending.title = "This session is waiting on you to approve what it would send";
      meta.append(pending);
    }
    if (row.engine) {
      const engine = el("span", "rail-row-engine");
      engine.textContent = row.engine;
      engine.title = "OpenAI Codex CLI thread — opens with `codex resume`";
      meta.append(engine);
    }
    // A note to self takes the place of the peer name and count: it's what you need
    // when you come back, and why you might not yet.
    const note = noteOf(row);
    if (note) {
      item.classList.add("rail-row--noted");
      const n = el("span", "rail-row-note");
      n.append(icon("note", 10));
      const text = el("span", "rail-row-note-text");
      text.textContent = noteLine(note);
      n.append(text);
      n.title = `Note to self:\n${note}`;
      meta.append(n);
    } else if (row.peer) {
      const peer = el("span", "rail-row-peer");
      peer.textContent = row.peer;
      peer.title = "The name other Claude sessions use to message this one";
      meta.append(peer);
    }
    if (!note && row.msgCount !== undefined) {
      const count = el("span", "rail-row-count");
      count.textContent = `~${row.msgCount}`;
      meta.append(count);
    }
    const tag = livenessTag(row.activity, row.liveness, deps.hasTab?.(row) ?? true);
    if (tag) {
      const live = el("span", "rail-row-live");
      if (row.liveness === "external") live.classList.add("rail-row-live--external");
      if (row.activity !== "idle") live.classList.add(`rail-row-live--${row.activity}`);
      live.textContent = tag;
      live.title =
        tag === "· detached"
          ? "Running in eigenform with no tab open: double-click attaches one"
          : dotTitle(row.activity, row.liveness);
      meta.append(live);
    }
    body.append(labelEl, meta);

    const recencyEl = el("span", "rail-row-recency");
    recencyEl.textContent = relativeRecency(row.recency, now);

    item.append(dotWrap, body, recencyEl, pinToggle(row));

    if (isPinned(row)) item.classList.add("rail-row--pinned");

    // Single click / focus → select + preview (no launch). Launch is a separate
    // commit: double-click (the label included), Enter, or the float's Launch button.
    // Rename lives in the preview (and F2), not on a double-click: reopening is
    // what a double-click on a session is for.
    const key = row.key;
    const current = () => latestRows.get(key) ?? row;
    item.addEventListener("click", () => selectRow(current()));
    item.addEventListener("dblclick", (e) => {
      e.preventDefault();
      deps.onLaunch(current());
      preview.hide();
    });

    return item;
  }

  /** The row's pin toggle: always shown (faint until pinned), so pinning is found by
   *  looking, not by hovering. A row with no session uuid yet gets an empty slot. */
  function pinToggle(row: RosterRow): HTMLElement {
    if (!deps.onTogglePin || !row.uuid) return el("span", "rail-row-pin rail-row-pin--none");
    const on = isPinned(row);
    const btn = el("button", `rail-row-pin${on ? " rail-row-pin--on" : ""}`);
    btn.type = "button";
    btn.tabIndex = -1;
    btn.title = on ? "Unpin" : "Pin to the top of the rail";
    btn.setAttribute("aria-label", btn.title);
    btn.setAttribute("aria-pressed", String(on));
    btn.append(icon("pin", 12));
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      deps.onTogglePin!(latestRows.get(row.key) ?? row);
    });
    btn.addEventListener("dblclick", (e) => e.stopPropagation());
    return btn;
  }

  function renderRailFoot() {
    railFoot.innerHTML = "";
    const working = lastRows.filter((r) => r.liveness !== "none" && r.activity === "working").length;
    const dot = el(
      "span",
      working > 0 ? dotClasses("working", "eigenform") : dotClasses("idle", "eigenform"),
    );
    const label = el("span");
    label.textContent = `${working} working`;
    const total = el("span", "rail-foot-total");
    total.textContent = `${lastRows.length} sessions`;
    railFoot.append(dot, label, total);
    railFoot.title = "Show active sessions";
  }

  return {
    setRows(rows) {
      if (adoptPtyOverrides(rows, overrides)) {
        localStorage.setItem(LS_OVERRIDES, JSON.stringify(overrides));
      }
      lastRows = rows;
      renderRail();
      preview.refresh(); // a tab may have opened or closed on it
    },
    rows: () => lastRows,
    render: renderRail,
    overrides: () => overrides,
    reveal(key) {
      rowEls.get(key)?.scrollIntoView({ block: "nearest" });
    },
    setPins(uuids) {
      if (uuids.length === pins.length && uuids.every((u, i) => u === pins[i])) return;
      pins = [...uuids];
      renderRail();
      preview.refresh();
    },
    isPinned,
    refreshPreview: () => preview.refresh(),
  };
}
