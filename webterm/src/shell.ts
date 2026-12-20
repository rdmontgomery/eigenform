/**
 * shell.ts — the composition root: skeleton DOM, the tab registry, pty
 * connect/reconnect, the overstory (the session tabs) + terminal header, and boot. Each surface
 * with its own state lives in its own module and talks back through callbacks:
 *
 *   rail.ts        session roster: search, age groups, selection + preview, rename
 *   rail-links.ts  the rail's Links section (URLs in the active tab's chat)
 *   rail-feeds.ts  the rail's Needs you section (local feeds)
 *   side-panel.ts  the one slot right of the terminal: inspect · artifact · PR
 *   dock.ts        inspect view: graph + transcript + events, splitter
 *   peek-pane.ts   PR / Jira ticket view (peek.ts: pure core; pr-watch.ts: approvals)
 *   appearance.ts  color scheme + terminal font, their popovers, ⌘ zoom keys
 *   status.ts      status-dot / ink presentation shared by rail + overstory
 *   snooze-ui.ts   tab snooze menu + snoozed-tabs shelf (snooze.ts: pure helpers)
 *
 * Layout (eigenform warm-ink design, Claude Design handoff 2026-06-12):
 *   rail (brand · search · grouped sessions · footer)
 *   │ topbar (tabs · theme toggle · global drawer toggle)
 *   │ term-area (header breadcrumb · term-host with one Terminal per tab)
 *
 * One Terminal per open tab, kept alive while the tab exists, hidden via
 * display:none when inactive. Tab switch calls fit.fit() to correct dimensions.
 *
 * Pure helpers (relativeRecency, ageGroup, inkFor, reconcileTabs, …) live in
 * shell-helpers.ts — no xterm dependency, directly testable with node --test.
 *
 * SIDE PANEL: inspect, artifact and PR views share one slot, opened by a single
 * control in the top-right and switched from a strip along its top; the
 * session-bound views follow the ACTIVE tab. Open state and width are global and
 * persist across reloads; the VIEW (and the PR it reads) is per tab and saved
 * with it: each tab comes back to the view it had last, a tab that never had one
 * opens on Inspect, and its PR view is empty until it reads one
 * (side-panel.ts viewOnSwitch). When the active tab has no
 * session uuid yet, the inspect view shows a placeholder instead of a transcript.
 *
 * THEME: a color scheme (src/themes/schemes.ts) picked from the top bar drives
 * the WHOLE surface — deriveChrome() generates every chrome token from it and
 * the same scheme colors the terminal. Persisted as a scheme id (LS_SCHEME);
 * the legacy light/dark toggle (LS_THEME) migrates to Warm Ink light/dark.
 *
 * LOCALSTORAGE SCHEMA (key "eigenform:term:tabs:v1"):
 *   JSON array of TabDescriptor. Versioned key — bump suffix if schema changes.
 *
 * ROSTER: the forest (every session on disk — the expensive scan) is PUSHED by
 * the daemon over SSE (GET /api/watch/forest) only when it changes; the rail
 * polls just GET /api/pty (the in-memory host registry, cheap) every 3s. Both
 * stop on visibilitychange → hidden and resume on show.
 */

import { newTerminal, connectPty, applyFont, applyTermTheme } from "./pty.ts";
import { buildRoster, ptyActivity } from "./roster.ts";
import type { RosterRow, Liveness } from "./roster.ts";
import type { PtyInfo, ForestItem } from "./types.ts";
import {
  relativeRecency,
  reconcileTabs,
  existingTab,
  reorderTabs,
  cycleTabId,
  reconnectQuery,
  freshRestartQuery,
  reconnectDelay,
  tabSubtitle,
  groupByDirectory,
  orderByLastPrompt,
  railFromPointer,
  RAIL_DEFAULT,
  seedDue,
  type SeedTiming,
  type TabDescriptor,
  type TabReconcileAction,
} from "./shell-helpers.ts";
import { mountPicker } from "./picker.ts";
import { createAppearance } from "./appearance.ts";
import { mountRailFeeds } from "./rail-feeds.ts";
import { mountRailLinks } from "./rail-links.ts";
import { mountTabCanvas } from "./tab-canvas.ts";
import { mountRail } from "./rail.ts";
import { eventStream } from "./event-stream.ts";
import { focusTarget, isSessionUuid, sessionFromSearch, trackWindowPresence } from "./focus.ts";
import type { FocusTarget } from "./focus.ts";
import { mountDock } from "./dock.ts";
import { mountArtifactDock } from "./artifact-dock.ts";
import { mountPeekPane } from "./peek-pane.ts";
import { peekTarget, prUrlsFromFacets, type PeekTarget, type PrStatus } from "./peek.ts";
import { mountSidePanel, showing, viewOnSwitch, type SideView } from "./side-panel.ts";
import type { PlanReview } from "./artifacts.ts";
import { stagedPayload } from "./annotate.ts";
import { cacheClock, dotClasses, dotTitle, inkVar } from "./status.ts";
import { icon } from "./icons.ts";
import { openInspect } from "./inspect.ts";
import { openClaims } from "./claims.ts";
import { el, makeDragHandle, setClass, setText, setTitle, syncChildren } from "./dom.ts";
import { mountTabSearch } from "./tab-search.ts";
import { fetchPins, setPinned } from "./pins.ts";
import { sessionLinkRef } from "./focus.ts";
import { buildRefIndex, type SessionRefIndex } from "./session-refs.ts";
import { registerPeekLinks, registerSessionLinks } from "./term-session-links.ts";
import { createPrWatch, WATCH_POLL_MS } from "./pr-watch.ts";
import { FACET_HELP } from "./facets.ts";
import { dueSnoozes, snoozableTab, type Snooze } from "./snooze.ts";
import { openSnoozeMenu, openSnoozeShelf } from "./snooze-ui.ts";
import { openTabOrderMenu, type TabOrder } from "./tab-order-ui.ts";
import { freshIds, pendingOutboxes, type Outbox } from "./outbox.ts";
import { createNotes, LS_NOTES } from "./notes.ts";

// Re-export so callers can reach pure helpers via either module.
export { relativeRecency, reconcileTabs };
export type { TabDescriptor, TabReconcileAction };

// ---------------------------------------------------------------------------
// Internal constants
// ---------------------------------------------------------------------------

const LS_KEY = "eigenform:term:tabs:v1";
const LS_RAIL = "eigenform:term:rail:v1";
const LS_RAIL_SPLITS = "eigenform:term:rail-splits:v1";
const LS_TAB_ROWS = "eigenform:term:tab-rows:v1";
/** Rows the wrapped overstory shows once it needs more than ROWS_AUTO: a count, or "all". */
const LS_TAB_ROWS_CAP = "eigenform:term:tab-rows-cap:v1";
/** Up to this many rows the wrapped bar just fits its tabs; past it, its drag handle decides. */
const ROWS_AUTO = 4;


// ---------------------------------------------------------------------------
// Tab registry type
// ---------------------------------------------------------------------------

interface TabEntry {
  /** Stable per-tab id: ptyId once known, else uuid, else ephemeral timestamp. */
  id: string;
  descriptor: TabDescriptor;
  termEl: HTMLDivElement;
  handle: ReturnType<typeof newTerminal>;
  ptyHandle: ReturnType<typeof connectPty> | null;
  state: string;
  /** true when the pty exited or an attach-miss closed the socket. */
  dead: boolean;
  /** true once the tab is intentionally closed — suppresses reconnect. */
  disposed: boolean;
  /** true while a reconnect loop is in flight (socket dropped, retrying). */
  reconnecting: boolean;
  /** Consecutive reconnect attempts so far — drives the backoff. */
  reconnectAttempt: number;
  /** Pending reconnect timer id, or null. */
  reconnectTimer: number | null;
  /** true when a snooze just reopened this tab and it hasn't been looked at yet. */
  woke: boolean;
  /**
   * true for a tab opened the moment a feed action that starts a session is pressed,
   * before the session exists. The launch's focus event adopts it (see focusSession).
   * Never saved.
   */
  pending: boolean;
}

/** One tab's element in the strip and the parts renderOverstory updates in place. */
interface TabView {
  tab: HTMLDivElement;
  badge: HTMLSpanElement;
  termIco: HTMLSpanElement;
  /** The note-to-self glyph, shown on a parked session's tab. */
  noteIco: HTMLSpanElement;
  textEl: HTMLSpanElement;
  labelEl: HTMLSpanElement;
  subEl: HTMLSpanElement;
  clockEl: HTMLSpanElement;
  ok: HTMLButtonElement;
  snooze: HTMLButtonElement;
  close: HTMLButtonElement;
  /** The search classes it carries now, to take off when they change. */
  searchCls: string[];
  /** The approved PR its ✓ opens, if any. */
  approvedPr: string | null;
}

// ---------------------------------------------------------------------------
// mountShell — entry point called by main.ts
// ---------------------------------------------------------------------------

/**
 * Build and mount the shell UI into the given element (#app).
 *
 * Performs initial fetch + roster render, restores persisted tabs, starts the
 * 3-second poll. Returns nothing — the shell owns the DOM from here on.
 *
 * Single-call contract: registers a document-level visibilitychange listener
 * and owns the #app element for the page's lifetime. There is no teardown
 * path — must be called exactly once per page load.
 */
export function mountShell(appEl: HTMLElement): void {
  /** Snoozed tabs as the daemon last reported them (see the Snooze section). */
  let snoozes: Snooze[] = [];
  /** Page title without the wake marker. */
  const baseTitle = document.title;

  // ------------------------------------------------------------------
  // Appearance — scheme + typography (applied before any layout so first
  // paint is correct); the shell supplies the per-terminal side effects.
  // ------------------------------------------------------------------
  const appearance = createAppearance({
    onScheme: (next) => {
      for (const t of tabs) applyTermTheme(t.handle.term, next.theme);
    },
    onFont: (font) => {
      for (const t of tabs) {
        applyFont(t.handle.term, font);
        // Re-measured cell → recompute cols/rows; onResize relays it to the daemon.
        try { t.handle.fit.fit(); } catch { /* zero-size element — ok */ }
      }
    },
    onChromeChange: () => renderControls(),
  });

  // ------------------------------------------------------------------
  // Skeleton DOM
  // ------------------------------------------------------------------
  appEl.innerHTML = "";
  appEl.className = "shell";

  // rail
  const rail = el("aside", "rail");
  const railBrand = el("div", "rail-brand");
  const brandWord = el("span", "brand-word");
  brandWord.append(icon("mark", 20, 2.2));
  const brandName = el("span", "brand-name");
  brandName.textContent = "eigenform";
  brandWord.append(brandName);
  const newBtn = el("button", "icon-btn icon-btn--boxed");
  newBtn.title = "New session";
  newBtn.append(icon("plus", 15));
  railBrand.append(brandWord, newBtn);

  const railSearch = el("div", "rail-search");
  const searchBox = el("div", "rail-search-box");
  searchBox.append(icon("search", 13));
  const searchInput = el("input", "rail-search-input");
  searchInput.placeholder = "Search sessions · pr: repo: ~";
  searchInput.title = FACET_HELP;
  const searchClear = el("button", "rail-search-clear");
  searchClear.title = "Clear search";
  searchClear.append(icon("x", 12));
  searchClear.hidden = true;
  searchBox.append(searchInput, searchClear);
  railSearch.append(searchBox);

  const railFeeds = el("div", "rail-feeds rail-feeds--empty");
  const railFeedsView = mountRailFeeds(railFeeds, {
    openOutbox: (o) => void openOutbox(o),
    startSession: (label) => openPendingTab(label),
  });
  const railScroll = el("div", "rail-scroll scroll");
  const railLinks = el("div", "rail-links");
  const railFoot = el("button", "rail-foot");
  railFoot.addEventListener("click", () => showClaims());
  const feedsSplit = el("div", "rail-hsplit rail-hsplit--feeds");
  const linksSplit = el("div", "rail-hsplit rail-hsplit--links");
  feedsSplit.title = linksSplit.title = "drag to resize · double-click to fit";
  rail.append(railBrand, railSearch, railFeeds, feedsSplit, railScroll, linksSplit, railLinks, railFoot);
  mountRailSplits();

  // main column
  const main = el("div", "main");
  const topbar = el("div", "topbar");
  const railBtn = el("button", "icon-btn topbar-rail-btn");
  const railBtnIcon = icon("panel", 16);
  railBtnIcon.style.transform = "scaleX(-1)"; // left-panel reading of the icon
  railBtn.append(railBtnIcon);
  const overstory = el("div", "overstory");
  // The strip's elements live across renders (renderOverstory): one per tab, plus "+".
  const tabViews = new Map<TabEntry, TabView>();
  let overstorySoon: number | null = null;
  const plusBtn = el("button", "tab-new");
  plusBtn.title = "Open new session (fuzzy launcher)";
  plusBtn.append(icon("plus", 16));
  plusBtn.addEventListener("click", () => openPicker(plusBtn));
  // Drop on the overstory's empty background (past the last tab) — append the
  // dragged tab at the end. Per-tab drop handlers (in renderOverstory) target
  // e.target === a .tab element, so this only fires on the bare overstory. In rows
  // the overstory has no box of its own (style.css), and the bare bar stands in.
  const bareStrip = (t: EventTarget | null) => t === overstory || (tabRows && t === topbar);
  topbar.addEventListener("dragover", (e) => {
    if (!dragTabId || !bareStrip(e.target)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  });
  topbar.addEventListener("drop", (e) => {
    if (!bareStrip(e.target)) return;
    e.preventDefault();
    const draggedId = dragTabId;
    dragTabId = null;
    if (!draggedId) return;
    applyTabOrder(reorderTabs(tabs.map((x) => x.id), draggedId, null, false));
    saveTabs();
    renderOverstory();
  });
  // The overstory scrolls sideways with no visible bar; let a plain wheel move it.
  overstory.addEventListener(
    "wheel",
    (e) => {
      if (tabRows) return; // wrapped rows scroll up and down on their own
      if (e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      overstory.scrollLeft += e.deltaY;
      e.preventDefault();
    },
    { passive: false },
  );
  const controls = el("div", "topbar-controls");
  // The topbar buttons, built once (renderControls updates them); listeners read
  // the state they act on when they fire.
  const controlButtons = (() => {
    const theme = el("button", "icon-btn theme-btn");
    theme.append(icon("palette", 16));
    theme.addEventListener("click", () => appearance.themePopover.toggle(theme));

    const font = el("button", "icon-btn font-btn");
    font.title = "Terminal font";
    font.append(icon("type", 16));
    font.addEventListener("click", () => appearance.fontPopover.toggle(font));

    // Config inventory — skills + memory across resolution layers, token-budgeted.
    // Scoped to the active tab's cwd when one is known, else machine-wide.
    const config = el("button", "icon-btn config-btn");
    config.title = "Config inventory (skills · memory)";
    config.append(icon("sliders", 16));
    config.addEventListener("click", () => openInspect({ cwd: activeTab()?.descriptor.cwd ?? undefined }));

    // Active sessions — every session Claude claims is running, to end or sweep.
    const claims = el("button", "icon-btn claims-btn");
    claims.title = "Active sessions (what Claude thinks is running)";
    claims.append(icon("pulse", 16));
    claims.addEventListener("click", () => showClaims());

    const sep = el("div", "topbar-sep");

    // One toggle for the side panel (side-panel.ts): it reopens the last view; the
    // strip along the panel's top switches between inspect, artifact and PR.
    const sideBtn = el("button", "icon-btn side-btn");
    sideBtn.append(icon("panel", 16));
    sideBtn.addEventListener("click", () => {
      const st = side.state();
      if (st.open) closeSide();
      else showSide(st.view);
    });

    const shelf = el("button", "icon-btn snooze-shelf-btn");
    shelf.append(icon("clock", 16));
    const shelfCount = el("span", "snooze-count");
    shelf.append(shelfCount);
    shelf.addEventListener("click", () =>
      openSnoozeShelf(shelf, snoozes, {
        onWake: (s) => void wakeSnooze(s, true),
        onCancel: (s) => void cancelSnooze(s),
      }),
    );
    return { theme, font, config, claims, sep, side: sideBtn, shelf, shelfCount };
  })();
  // Find-a-tab filter (see tab-search.ts): highlights matches, dims the rest.
  const tabSearch = mountTabSearch({
    items: () =>
      tabs.map((t) => {
        const fi = t.descriptor.uuid
          ? lastForest?.find((f) => f.uuid === t.descriptor.uuid)
          : undefined;
        return {
          id: t.id,
          label: t.descriptor.label,
          cwd: t.descriptor.cwd,
          uuid: t.descriptor.uuid,
          ptyId: t.descriptor.ptyId,
          peer: fi?.peer ?? undefined,
          facets: fi?.facets,
        };
      }),
    activate: (id) => activateTab(id),
    onChange: () => renderOverstory(),
    onClose: () => activeTab()?.handle.term.focus(),
  });
  const sortBtn = el("button", "icon-btn topbar-sort-btn");
  sortBtn.title = "Sort tabs — by last message sent, or grouped by directory";
  sortBtn.append(icon("sort", 15));
  sortBtn.addEventListener("click", () =>
    openTabOrderMenu(sortBtn, reorderTabsOnce, {
      on: tabRows,
      toggle: () => {
        tabRows = !tabRows;
        localStorage.setItem(LS_TAB_ROWS, tabRows ? "1" : "0");
        applyTabRows();
        overstory.querySelector(".tab--active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
      },
    }),
  );
  // The overstory as a 2D canvas; the strip is its left-to-right reading (tab-canvas.ts).
  const tabCanvas = mountTabCanvas({
    cards: () =>
      tabs.map((t) => {
        const item = t.dead ? undefined : forestItemFor(t);
        const liveness: Liveness = t.dead || t.state === "exited" ? "none" : "eigenform";
        const activity = ptyActivity(t.state);
        return {
          id: t.id,
          key: t.descriptor.uuid ?? t.id,
          label: t.descriptor.label,
          sub: item?.peer ?? tabSubtitle(t.descriptor.cwd, t.descriptor.label),
          ink: inkVar(t.descriptor.cwd, t.descriptor.label),
          dot: dotClasses(activity, liveness),
          dotTitle: dotTitle(activity, liveness),
          active: t.id === activeTabId,
        };
      }),
    setOrder: (ids) => {
      applyTabOrder(ids);
      saveTabs();
      renderOverstory();
    },
    activate: (id) => activateTab(id),
    onClose: () => activeTab()?.handle.term.focus(),
    describe: () =>
      tabs.map((t) => {
        const item = forestItemFor(t);
        const ago = item?.lastPromptAt ? relativeRecency(item.lastPromptAt, Date.now()) : "";
        return {
          id: t.id,
          title: t.descriptor.label,
          cwd: t.descriptor.cwd,
          uuid: t.descriptor.uuid,
          state: t.dead || t.state === "exited" ? "exited" : ptyActivity(t.state),
          lastPrompt: ago ? (ago === "just now" ? ago : `${ago} ago`) : undefined,
          facets: item?.facets?.work,
          kind: t.descriptor.kind,
        };
      }),
  });
  // The controls come before the strip so rows can float them right of the first row;
  // a single row puts them back at the end (style.css, `order`).
  topbar.append(railBtn, tabSearch.el, sortBtn, tabCanvas.button, controls, overstory);
  // Tabs wrapped into rows (the sort menu's toggle): the bar grows a row at a time once
  // they don't fit, and the terminal below re-fits whenever its height changes.
  let tabRows = localStorage.getItem(LS_TAB_ROWS) === "1";
  function applyTabRows() {
    topbar.classList.toggle("topbar--rows", tabRows);
    sortBtn.classList.toggle("icon-btn--active", tabRows);
    fitTabRows();
  }
  // Past ROWS_AUTO rows the bar stops growing on its own; the handle on its bottom edge
  // sets how many rows show, in whole rows, and the rest scroll (no visible bar). Dragged
  // to the last row, it stores "all" and keeps fitting as tabs come and go.
  const rowsHandle = el("div", "topbar-rows-handle");
  rowsHandle.title = "drag to show more or fewer rows of tabs · double-click to toggle all / 4";
  let rowsCap: number | "all" = ((): number | "all" => {
    const v = localStorage.getItem(LS_TAB_ROWS_CAP);
    if (v === "all") return "all";
    const n = Number(v);
    return v !== null && Number.isInteger(n) && n >= 2 ? n : ROWS_AUTO;
  })();
  const rowH = () => parseFloat(getComputedStyle(topbar).getPropertyValue("--tab-row-h")) || 36;
  /** Rows the tabs need at the bar's current width. */
  const neededRows = () => Math.max(1, Math.ceil((topbar.scrollHeight - 0.5) / rowH()));
  function fitTabRows() {
    const tall = tabRows && neededRows() > ROWS_AUTO;
    topbar.classList.toggle("topbar--tall", tall);
    if (!tall || rowsCap === "all") topbar.style.removeProperty("--tab-rows-cap");
    else topbar.style.setProperty("--tab-rows-cap", String(rowsCap));
  }
  const saveRowsCap = () => localStorage.setItem(LS_TAB_ROWS_CAP, String(rowsCap));
  makeDragHandle(
    rowsHandle,
    "topbar-rows-handle--dragging",
    "row-resize",
    (e) => {
      const need = neededRows();
      const want = Math.round((e.clientY - topbar.getBoundingClientRect().top) / rowH());
      rowsCap = want >= need ? "all" : Math.max(2, want);
      fitTabRows();
    },
    () => {
      saveRowsCap();
      topbar.querySelector(".tab--active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    },
  );
  rowsHandle.addEventListener("dblclick", () => {
    rowsCap = rowsCap === "all" ? ROWS_AUTO : "all";
    fitTabRows();
    saveRowsCap();
    topbar.querySelector(".tab--active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  applyTabRows();
  let topbarH = 0;
  let topbarW = 0;
  new ResizeObserver(() => {
    // A new width rewraps the rows; a new height re-fits the terminal.
    if (topbar.offsetWidth !== topbarW) {
      topbarW = topbar.offsetWidth;
      fitTabRows();
    }
    const h = topbar.offsetHeight;
    if (h === topbarH) return;
    topbarH = h;
    fitActive();
  }).observe(topbar);

  const termArea = el("div", "term-area");
  const termHeader = el("div", "term-header");
  const termHost = el("div", "term-host");
  // termStack holds the stacked term panes; the dock sits beside it (flex row)
  // and pushes it narrower when open, rather than floating over it.
  const termStack = el("div", "term-stack");
  // The inspect dock (graph + transcript + events) sits beside the stack.
  const dock = mountDock({
    onFork: (newUuid, text) => {
      openTabWithQuery(`?session=${encodeURIComponent(newUuid)}`, {
        uuid: newUuid,
        label: "fork",
        seedInput: text,
      });
      void refreshRoster();
    },
    onChange: () => renderControls(),
    statusOf: (uuid) => {
      const row = rosterRowFor(uuid);
      return row ? { activity: row.activity, liveness: row.liveness } : null;
    },
  });
  // The artifact pane (what the session made; annotate; plan reviews), one of the
  // side panel's views. See artifact-dock.ts / artifacts.ts for its sandboxing.
  const artifactDock = mountArtifactDock({
    stage: stageIntoActive,
  });
  // The approval watcher (pr-watch.ts): PRs the open sessions worked on, polled when
  // opted in; one turning approved badges its tab and the PR button.
  const prWatch = createPrWatch({
    onChange: () => {
      renderControls();
      renderOverstory();
      renderSideStrip();
      links.refresh();
    },
    onApproved: (url, status) => {
      if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
      const n = new Notification("PR approved", { body: status.title ?? url, tag: `pr-approved:${url}` });
      n.onclick = () => {
        window.focus();
        const t = peekTarget(url);
        if (t) openPeek(t);
        n.close();
      };
    },
  });
  // The PR / ticket view: a GitHub PR or Jira ticket read natively (peek-pane.ts).
  const peekPane = mountPeekPane({
    watch: { enabled: () => prWatch.enabled(), setEnabled: (on) => {
      prWatch.setEnabled(on);
      if (on) void pollPrWatch();
    } },
    openExternal: (url) => openExternal(url),
    onStatus: (url, status) => notePrStatus(url, status),
  });
  // Inspect, artifact and PR share one slot right of the terminal, one showing at a
  // time, at one width (side-panel.ts).
  const side = mountSidePanel(
    { inspect: dock.el, artifact: artifactDock.el, peek: peekPane.el },
    {
      onPick: (view) => showSide(view),
      onClose: () => closeSide(),
      onResize: () => fitActive(),
    },
  );
  termHost.append(termStack, side.resizer, side.el);
  termArea.append(termHeader, termHost, tabCanvas.el);

  main.append(topbar, rowsHandle, termArea);
  const resizer = el("div", "rail-resizer");
  resizer.title = "drag to resize the rail · drag far left to hide";
  appEl.append(rail, resizer, main);

  // ------------------------------------------------------------------
  // Needs you / Links heights: the borders they share with the roster drag like
  // the rail's edge. A height is kept per section; double-click goes back to fitting
  // the content. The roster keeps at least ROSTER_MIN_H.
  // ------------------------------------------------------------------
  function mountRailSplits() {
    const SECTION_MIN_H = 48;
    const ROSTER_MIN_H = 80;
    let heights: { feeds?: number; links?: number } = {};
    try {
      heights = JSON.parse(localStorage.getItem(LS_RAIL_SPLITS) ?? "{}") as typeof heights;
    } catch {
      heights = {};
    }
    const apply = () => {
      for (const k of ["feeds", "links"] as const) {
        const h = heights[k];
        if (typeof h === "number") rail.style.setProperty(`--rail-${k}-h`, `${h}px`);
        else rail.style.removeProperty(`--rail-${k}-h`);
      }
    };
    const save = () => localStorage.setItem(LS_RAIL_SPLITS, JSON.stringify(heights));
    apply();
    const wire = (split: HTMLElement, section: HTMLElement, k: "feeds" | "links") => {
      makeDragHandle(
        split,
        "rail-hsplit--dragging",
        "row-resize",
        (e) => {
          const box = section.getBoundingClientRect();
          const want = k === "feeds" ? e.clientY - box.top : box.bottom - e.clientY;
          const room = box.height + railScroll.getBoundingClientRect().height - ROSTER_MIN_H;
          heights[k] = Math.round(Math.max(SECTION_MIN_H, Math.min(want, room)));
          apply();
        },
        save,
      );
      split.addEventListener("dblclick", () => {
        delete heights[k];
        apply();
        save();
      });
    };
    wire(feedsSplit, railFeeds, "feeds");
    wire(linksSplit, railLinks, "links");
  }

  // ------------------------------------------------------------------
  // Rail resize / collapse — woland's splitter pattern: drag sets --rail-w
  // live, state persists on mouseup. Dragging left past the collapse
  // threshold hides the rail; the topbar button toggles it (re-expanding
  // restores the previous width), as does dragging back right.
  // ------------------------------------------------------------------

  let railW = RAIL_DEFAULT;
  let railCollapsed = false;
  try {
    const saved = JSON.parse(localStorage.getItem(LS_RAIL) ?? "{}") as {
      w?: number;
      collapsed?: boolean;
    };
    // Re-clamp through the drag mapper so a stale/garbage width can't stick.
    if (typeof saved.w === "number") railW = railFromPointer(saved.w, RAIL_DEFAULT).w;
    railCollapsed = saved.collapsed === true;
  } catch {
    // Corrupt entry — keep defaults.
  }

  function applyRail() {
    document.documentElement.style.setProperty("--rail-w", `${railW}px`);
    appEl.classList.toggle("shell--rail-collapsed", railCollapsed);
    railBtn.title = railCollapsed ? "Show sessions" : "Hide sessions";
    railBtn.classList.toggle("icon-btn--active", !railCollapsed);
  }
  applyRail();

  function saveRail() {
    localStorage.setItem(LS_RAIL, JSON.stringify({ w: railW, collapsed: railCollapsed }));
  }

  /** Re-fit the active tab's xterm after the terminal pane changes width. */
  function fitActive() {
    const t = activeTab();
    if (!t) return;
    requestAnimationFrame(() => {
      try { t.handle.fit.fit(); } catch { /* zero-size element — ok */ }
    });
  }

  // A browser-window or mobile-viewport resize does not reach xterm on its own:
  // the FitAddon only recomputes cols/rows when we call fit(). Without this the
  // grid keeps its old dimensions after a resize — claude's multi-line status bar
  // spills below the viewport and the transcript stops reflowing until an
  // unrelated re-fit (toggling the drawer) happens to nudge it. Coalesce the
  // event storm from a drag into one fit per frame. visualViewport catches the
  // mobile browser-chrome show/hide that a plain window `resize` misses.
  let refitQueued = false;
  const scheduleRefit = () => {
    if (refitQueued) return;
    refitQueued = true;
    requestAnimationFrame(() => {
      refitQueued = false;
      fitActive();
    });
  };
  window.addEventListener("resize", scheduleRefit);
  window.visualViewport?.addEventListener("resize", scheduleRefit);

  let railDragging = false;
  resizer.addEventListener("mousedown", (e) => {
    railDragging = true;
    e.preventDefault();
    resizer.classList.add("rail-resizer--dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });
  window.addEventListener("mousemove", (e) => {
    if (!railDragging) return;
    const x = e.clientX - appEl.getBoundingClientRect().left;
    const next = railFromPointer(x, railW);
    railW = next.w;
    railCollapsed = next.collapsed;
    applyRail();
  });
  window.addEventListener("mouseup", () => {
    if (!railDragging) return;
    railDragging = false;
    resizer.classList.remove("rail-resizer--dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    saveRail();
    // One clean resize at drag end (not per-mousemove — a resize storm would
    // SIGWINCH the pty on every pixel; spike 09's repaint handles the single one).
    fitActive();
  });

  railBtn.addEventListener("click", () => {
    railCollapsed = !railCollapsed;
    applyRail();
    saveRail();
    fitActive();
  });

  // ------------------------------------------------------------------
  // Tab registry
  // ------------------------------------------------------------------
  const tabs: TabEntry[] = [];
  let activeTabId: string | null = null;

  // Notes to self (notes.ts): a session with one is parked. Its tab sits back, its
  // forest row shows the note, and coming back to it raises the note over the
  // terminal until you clear it (Done) or wave it off for this visit (Keep).
  const notes = createNotes({
    onChange: () => {
      renderOverstory();
      railView.render();
      railView.refreshPreview();
      renderTermHeader();
    },
  });
  window.addEventListener("storage", (e) => {
    if (e.key === LS_NOTES) notes.reload();
  });
  const noteOfTab = (t: TabEntry | null) => notes.get(t?.descriptor.uuid)?.text ?? null;
  /** The tab whose banner you waved off (Keep) on this visit; a visit ends when you switch away. */
  let noteKeptFor: string | null = null;
  /** The banner is a note editor for the active tab (the header's note button, Edit). */
  let noteEditing = false;
  /** Id of the tab currently being drag-reordered, or null when idle. */
  let dragTabId: string | null = null;

  function activeTab(): TabEntry | null {
    return tabs.find((t) => t.id === activeTabId) ?? null;
  }

  function saveTabs() {
    // Strip seedInput: a staged prompt must never survive a reload (it would be
    // re-injected into a resumed pty on boot). It lives only in memory.
    const descriptors: TabDescriptor[] = tabs.filter((t) => !t.pending).map(({ descriptor }) => {
      const { seedInput: _seedInput, ...persisted } = descriptor;
      return persisted;
    });
    localStorage.setItem(LS_KEY, JSON.stringify(descriptors));
  }

  /** Rearrange `tabs` in place to match `order` (a permutation of tab ids). */
  function applyTabOrder(order: string[]) {
    const byId = new Map(tabs.map((t) => [t.id, t] as const));
    tabs.length = 0;
    for (const id of order) {
      const t = byId.get(id);
      if (t) tabs.push(t);
    }
  }

  function forestItemFor(t: TabEntry): ForestItem | undefined {
    return t.descriptor.uuid ? lastForest?.find((f) => f.uuid === t.descriptor.uuid) : undefined;
  }

  function reorderTabsOnce(order: TabOrder) {
    applyTabOrder(
      order === "directory"
        ? groupByDirectory(
            tabs.map((t) => ({
              id: t.id,
              cwd: t.descriptor.cwd,
              repo: lastPtys.find((p) => p.id === t.descriptor.ptyId)?.repo,
            })),
          )
        : orderByLastPrompt(
            tabs.map((t) => ({ id: t.id, lastPromptAt: forestItemFor(t)?.lastPromptAt })),
            order,
          ),
    );
    saveTabs();
    renderOverstory();
    overstory.querySelector(".tab--active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function activateTab(id: string) {
    if (id !== activeTabId) {
      noteKeptFor = null;
      noteEditing = false;
    }
    swapSideFor(id);
    for (const t of tabs) {
      const isActive = t.id === id;
      t.termEl.style.display = isActive ? "" : "none";
      if (isActive) {
        activeTabId = id;
        t.woke = false;
        // Re-fit on becoming visible so xterm dimensions are correct.
        requestAnimationFrame(() => {
          try { t.handle.fit.fit(); } catch { /* zero-size element — ok */ }
        });
      }
    }
    renderOverstory();
    overstory.querySelector(".tab--active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    renderTermHeader();
    syncDock();
    railView.render();
    syncWakeTitle();
  }

  // Ctrl+Tab / Ctrl+Shift+Tab cycle the overstory. Capture phase, so the focused
  // terminal never sees the keystroke; ⌘ shortcuts are left to the browser.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Tab" || !e.ctrlKey || e.metaKey || e.altKey) return;
      const next = cycleTabId(tabs.map((t) => t.id), activeTabId, e.shiftKey ? -1 : 1);
      if (next === null) return;
      e.preventDefault();
      e.stopPropagation();
      if (next !== activeTabId) activateTab(next);
      activeTab()?.handle.term.focus();
    },
    true,
  );

  function closeTab(id: string) {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const t = tabs[idx]!;

    // Mark disposed first so a reconnect-in-flight (or the socket's own onClose)
    // doesn't resurrect the tab we're tearing down.
    t.disposed = true;
    clearReconnect(t);

    // Detach socket — pty stays alive in the daemon.
    t.ptyHandle?.dispose();
    t.ptyHandle = null;

    // Dispose xterm Terminal to free canvas + worker resources.
    t.handle.term.dispose();
    t.termEl.remove();
    tabs.splice(idx, 1);
    saveTabs();

    if (activeTabId === id) {
      activeTabId = null;
      const next = tabs[Math.min(idx, tabs.length - 1)];
      if (next) {
        activateTab(next.id);
        return;
      }
    }
    renderOverstory();
    renderTermHeader();
    syncDock();
    railView.render();
    syncWakeTitle();
  }

  /**
   * The tab X: close the tab, and end its session too when the daemon can prove
   * nothing would be lost (turn finished, no subagents or shells running — see
   * crates/daemon/src/turns.rs). Otherwise the session keeps running, reachable from
   * the rail, exactly like a plain detach.
   */
  function closeAndEndIfIdle(id: string) {
    const ptyId = tabs.find((t) => t.id === id)?.descriptor.ptyId;
    closeTab(id);
    if (!ptyId) return;
    void fetch(`/api/pty/${ptyId}?if_safe=1`, { method: "DELETE" })
      .catch(() => {}) // best-effort: worst case the session stays running.
      .then(() => refreshRoster());
  }

  /** Shift+X: end the session regardless of what it's doing. */
  async function killTab(id: string) {
    const t = tabs.find((t) => t.id === id);
    if (!t) return;
    const ptyId = t.descriptor.ptyId;
    if (!ptyId) {
      closeTab(id);
      return;
    }
    if (!confirm(`End this session now? Anything it's still doing is lost.`)) return;
    try {
      await fetch(`/api/pty/${ptyId}`, { method: "DELETE" });
    } catch {
      // Best-effort.
    }
    closeTab(id);
    void refreshRoster();
  }

  // ------------------------------------------------------------------
  // Inspect dock (see dock.ts) — global toggle, follows the active tab.
  // ------------------------------------------------------------------

  // ------------------------------------------------------------------
  // Outbox gate: what sessions would send to people, waiting on approval
  // (crates/daemon/src/outbox.rs). Polled while hidden too, more slowly, so a new
  // one can raise a notification.
  // ------------------------------------------------------------------

  const outboxSeen = new Set<string>();
  let outboxesLoaded = false;
  let pendingOutboxCount = 0;

  async function openOutbox(o: Outbox) {
    await focusSession(o.sessionId ? { session: o.sessionId } : { pty: o.ptyId });
    setArtifactOpen(true);
  }

  function notifyOutbox(o: Outbox) {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const n = new Notification("Waiting on you to approve", { body: o.title, tag: `outbox:${o.id}` });
    n.onclick = () => {
      window.focus();
      void openOutbox(o);
      n.close();
    };
  }

  async function refreshOutboxes() {
    let list: Outbox[];
    try {
      const res = await fetch("/api/outboxes");
      if (!res.ok) return;
      list = (await res.json()) as Outbox[];
    } catch {
      return; // daemon unreachable — keep the last list
    }
    const pending = pendingOutboxes(list);
    const fresh = new Set(freshIds(outboxSeen, pending));
    // The first load only learns what is already waiting; it doesn't notify for it.
    if (outboxesLoaded && !document.hasFocus()) {
      for (const o of pending) if (fresh.has(o.id)) notifyOutbox(o);
    }
    outboxesLoaded = true;
    pendingOutboxCount = pending.length;
    syncWakeTitle();
    railFeedsView.setOutboxes(pending);
    if (artifactDock.setOutboxes(list, activeTab()?.descriptor.uuid ?? null)) {
      syncDock();
      fitActive();
    }
    railView.render();
  }

  // Notification permission needs a user gesture: ask on the first click.
  if (typeof Notification !== "undefined" && Notification.permission === "default") {
    document.addEventListener("pointerdown", () => void Notification.requestPermission(), { once: true });
  }

  function setArtifactOpen(open: boolean) {
    if (open) showSide("artifact");
    else if (showing(side.state(), "artifact")) closeSide();
  }

  // ------------------------------------------------------------------
  // Side panel (side-panel.ts): inspect · artifact · PR, one at a time.
  // ------------------------------------------------------------------

  function showSide(view: SideView) {
    side.set({ open: true, view });
    rememberSide();
    syncDock();
    fitActive();
    renderControls();
  }

  function closeSide() {
    side.set({ ...side.state(), open: false });
    syncDock();
    fitActive();
    renderControls();
  }

  /** Record what the active tab has in the side panel (saved with the tab). */
  function rememberSide(t: TabEntry | null = activeTab()) {
    if (!t) return;
    const view = side.state().view;
    const prev = t.descriptor.side;
    const peek = view === "peek" ? peekPane.current() : (prev?.peek ?? null);
    if (prev?.view === view && JSON.stringify(prev.peek) === JSON.stringify(peek)) return;
    t.descriptor = { ...t.descriptor, side: { view, peek } };
    if (!t.pending) saveTabs();
  }

  /** Put `t`'s own view (and PR) in the panel: Inspect and no PR if it never had one.
   *  Open/closed stays as it was. The caller re-syncs (syncDock). */
  function applySide(t: TabEntry) {
    const memo = t.descriptor.side;
    peekPane.show(memo?.peek ?? null);
    side.set({ ...side.state(), view: viewOnSwitch(memo) });
  }

  /** Off while boot restores tabs (it activates each in turn); boot then applies
   *  the active tab's own view, and the swaps start from there. */
  let sideSwaps = false;

  /** Switching tabs: stash the outgoing tab's view, bring back the incoming one's. */
  function swapSideFor(id: string) {
    const out = activeTab();
    const incoming = tabs.find((t) => t.id === id);
    if (!sideSwaps || !incoming || out === incoming) return;
    rememberSide(out);
    applySide(incoming);
  }

  /** Read a PR or Jira ticket in the side panel. */
  function openPeek(target: PeekTarget) {
    if (target.kind === "pr") prWatch.ack(target.url);
    peekPane.show(target);
    showSide("peek");
  }

  /** The PRs the open sessions worked on, per tab id. */
  function tabPrUrls(t: TabEntry): string[] {
    const item = t.dead ? undefined : forestItemFor(t);
    return prUrlsFromFacets(item?.facets?.work ?? []);
  }

  /** One watcher round over every open tab's PRs. */
  async function pollPrWatch() {
    await prWatch.poll(tabs.flatMap(tabPrUrls));
  }

  /** Open a URL outside the app: the browser, for now. */
  function openExternal(url: string) {
    window.open(url, "_blank", "noopener,noreferrer");
  }

  /** A PR's status was read (by the panel or the approval watcher). */
  function notePrStatus(url: string, status: PrStatus) {
    prWatch.note(url, status);
    // News you're reading as it lands isn't news to badge.
    const shown = peekPane.current();
    if (showing(side.state(), "peek") && shown?.kind === "pr" && shown.url === url) prWatch.ack(url);
  }

  /**
   * Type `text` into the active tab's terminal input WITHOUT submitting it (see
   * stagedPayload: bracketed paste when the TUI enabled it, else one flattened line).
   * The human reviews it in place and presses Enter. False when there's no live pty.
   */
  function stageIntoActive(text: string): boolean {
    const t = activeTab();
    if (!t?.ptyHandle) return false;
    t.ptyHandle.sendInput(stagedPayload(text, t.handle.term.modes.bracketedPasteMode));
    t.handle.term.focus();
    return true;
  }

  /** Plan gate: plans Claude is waiting on (ExitPlanMode hooks parked in the daemon). */
  async function refreshReviews() {
    try {
      const res = await fetch("/api/plan-reviews");
      const next: PlanReview[] = res.ok ? ((await res.json()) as PlanReview[]) : [];
      if (artifactDock.setReviews(next, activeTab()?.descriptor.uuid ?? null)) {
        syncDock();
        fitActive();
      }
      railView.render();
    } catch {
      // daemon unreachable — keep the last list
    }
  }

  /** What syncDock last told the artifact pane: open, or not. */
  let artifactToldOpen = side.state().open && side.state().view === "artifact";

  /** Reconcile the side panel's views and the rail's Links section against the active tab. */
  function syncDock() {
    // The rail's Links section tracks the active tab's uuid the same way the
    // dock does, but it's a permanent sidebar fixture — not gated by the toggle.
    syncLinks();
    const active = activeTab()?.descriptor ?? null;
    const hasTabs = tabs.length > 0;
    // A plan review or outbox for the active session opens the artifact view by
    // itself (artifact-dock.ts autoOpen, from setReviews / setOutboxes or inside
    // sync): when it's open though we last told it closed, adopt that as the view.
    const adopt = () => {
      if (artifactDock.isOpen() && !artifactToldOpen) side.set({ open: true, view: "artifact" });
    };
    const tellArtifact = (open: boolean) => {
      artifactToldOpen = open;
      artifactDock.setOpen(open);
    };
    adopt();
    tellArtifact(showing(side.state(), "artifact"));
    artifactDock.sync(active, hasTabs);
    adopt();
    const st = side.state();
    tellArtifact(showing(st, "artifact"));
    dock.setOpen(showing(st, "inspect"));
    dock.sync(active, hasTabs);
    peekPane.setOpen(showing(st, "peek"));
    renderSideStrip();
    renderControls();
  }

  function renderSideStrip() {
    const st = side.state();
    // The strip names the PR this tab reads; a tab that never read one just says "PR".
    const t = activeTab();
    const peek = st.view === "peek" || !t ? peekPane.current() : (t.descriptor.side?.peek ?? null);
    // The PR view needs no tab; the session-bound views show nothing without one.
    side.render({
      visible: st.open && (tabs.length > 0 || st.view === "peek"),
      peekLabel: peek?.label ?? null,
      badges: { peek: prWatch.badge() },
    });
  }

  // Rail "Links" — URLs mentioned in the active tab's chat (see rail-links.ts).
  // Always mounted; tracks the active tab's uuid via syncLinks() (from syncDock).
  const links = mountRailLinks(railLinks, { prApproved: (url) => prWatch.approved(url) });
  function syncLinks() {
    links.sync(activeTab()?.descriptor.uuid ?? null);
  }

  // ------------------------------------------------------------------
  // Top bar: global controls (theme · drawer)
  // ------------------------------------------------------------------

  /** Bring the topbar buttons up to date in place: syncDock() calls this on every
   *  roster poll, and a rebuilt button eats a click that straddles the render. */
  function renderControls() {
    const c = controlButtons;
    c.theme.classList.toggle("icon-btn--active", appearance.themePopover.isOpen());
    setTitle(c.theme, `Theme — ${appearance.scheme().name}`);
    c.font.classList.toggle("icon-btn--active", appearance.fontPopover.isOpen());

    const st = side.state();
    const viewName = { inspect: "inspect", artifact: "artifact", peek: "PR" }[st.view];
    c.side.classList.toggle("icon-btn--active", st.open);
    c.side.classList.toggle("side-btn--badged", !!prWatch.badge());
    setTitle(
      c.side,
      (st.open ? "Hide the side panel" : `Show the side panel (${viewName})`) +
        (prWatch.badge() ? ` · ${prWatch.badgeTitle()}` : ""),
    );

    // Snoozed-tabs shelf — only present while something is snoozed.
    setTitle(c.shelf, `Snoozed tabs (${snoozes.length})`);
    setText(c.shelfCount, String(snoozes.length));
    syncChildren(controls, [
      ...(snoozes.length > 0 ? [c.shelf] : []),
      c.theme,
      c.font,
      c.config,
      c.claims,
      c.sep,
      c.side,
    ]);
  }

  function showClaims() {
    openClaims({
      onChange: () => void refreshRoster(),
      onOpenPty: (ptyId) => {
        const row = railView.rows().find((r) => r.ptyId === ptyId);
        if (row) launchRow(row);
        else openTabWithQuery(`?attach=${ptyId}`, { ptyId, label: "session" });
      },
    });
  }

  // ------------------------------------------------------------------
  // Overstory: the session tabs along the top, above the forest in the rail
  // ------------------------------------------------------------------

  // The overstory is fully rebuilt on every renderOverstory call; appearance is
  // derived from the model (TabEntry), so rebuilds carry no stale-DOM risk.
  /**
   * Draw the strip. Each tab keeps its element across renders (keyed by its entry,
   * whose id can change when its pty is first known) and is updated in place: the
   * roster poll re-renders every 3s, and swapping the node under the pointer would
   * eat a click whose press and release straddled the poll, and drop a hover tooltip.
   */
  function renderOverstory() {
    if (overstorySoon !== null) {
      cancelAnimationFrame(overstorySoon);
      overstorySoon = null;
    }
    tabSearch.sync();
    for (const [t, v] of tabViews) {
      if (tabs.includes(t)) continue;
      tabViews.delete(t);
      v.tab.remove();
    }
    syncChildren(overstory, [...tabs.map((t) => updateTabView(t, tabViews.get(t) ?? makeTabView(t))), plusBtn]);
    fitTabRows();
    tabCanvas.refresh();
  }

  /** Coalesce a burst of renders (every tab reconnecting at once) into one per frame. */
  function renderOverstorySoon() {
    overstorySoon ??= requestAnimationFrame(() => {
      overstorySoon = null;
      renderOverstory();
    });
  }

  /** A tab's element, built once; listeners read the entry when they fire. */
  function makeTabView(t: TabEntry): TabView {
    const tab = el("div", "tab");
    // Drag-to-reorder: native HTML5 DnD, no library. The dragged tab's id
    // rides in dragTabId (closure state) rather than dataTransfer alone,
    // since dataTransfer.getData is unreadable during dragover in some
    // browsers — we only need it for the drop itself.
    tab.draggable = true;
    tab.addEventListener("dragstart", (e) => {
      dragTabId = t.id;
      tab.classList.add("tab--dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", t.id);
      }
    });
    tab.addEventListener("dragend", () => {
      dragTabId = null;
      tab.classList.remove("tab--dragging");
      for (const el of overstory.querySelectorAll(".tab--drag-before, .tab--drag-after")) {
        el.classList.remove("tab--drag-before", "tab--drag-after");
      }
    });
    tab.addEventListener("dragover", (e) => {
      if (!dragTabId || dragTabId === t.id) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      const rect = tab.getBoundingClientRect();
      const before = e.clientX - rect.left < rect.width / 2;
      tab.classList.toggle("tab--drag-before", before);
      tab.classList.toggle("tab--drag-after", !before);
    });
    tab.addEventListener("dragleave", () => {
      tab.classList.remove("tab--drag-before", "tab--drag-after");
    });
    tab.addEventListener("drop", (e) => {
      e.preventDefault();
      const before = tab.classList.contains("tab--drag-before");
      tab.classList.remove("tab--drag-before", "tab--drag-after");
      const draggedId = dragTabId;
      dragTabId = null;
      if (!draggedId) return;
      applyTabOrder(reorderTabs(tabs.map((x) => x.id), draggedId, t.id, before));
      saveTabs();
      renderOverstory();
    });

    const badge = el("span");
    const termIco = el("span", "tab-kind-ico");
    termIco.title = "Plain terminal — no transcript";
    termIco.append(icon("terminal", 11, 2));
    const noteIco = el("span", "tab-note-ico");
    noteIco.append(icon("note", 11, 2));

    // Two-line text stack: title, then the peer name other sessions message it
    // by, or the launch dir (like the rail's chip) when it has none.
    const textEl = el("span", "tab-text");
    const labelEl = el("span", "tab-label");
    const subEl = el("span", "tab-sub");

    const snooze = el("button", "tab-snooze");
    snooze.title = "Snooze — close now, reopen later";
    snooze.append(icon("clock", 11, 2));
    snooze.addEventListener("click", (e) => {
      e.stopPropagation();
      openSnoozeMenu(snooze, t.descriptor.label, (until) => void snoozeTab(t.id, until));
    });

    const close = el("button", "tab-close");
    close.title =
      "Close — ends the session if it's finished, else leaves it running · Shift: end it now";
    close.append(icon("x", 11, 2));
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      if (e.shiftKey) void killTab(t.id);
      else closeAndEndIfIdle(t.id);
    });

    const clockEl = el("span");
    // A PR this session worked on just got approved (pr-watch.ts): a ✓ that opens it.
    const ok = el("button", "tab-approved");
    ok.textContent = "✓";
    ok.title = "Its PR was approved — open it";
    const v: TabView = { tab, badge, termIco, noteIco, textEl, labelEl, subEl, clockEl, ok, snooze, close, searchCls: [], approvedPr: null };
    ok.addEventListener("click", (e) => {
      e.stopPropagation();
      const target = v.approvedPr ? peekTarget(v.approvedPr) : null;
      if (target) openPeek(target);
    });
    tab.addEventListener("click", () => activateTab(t.id));
    tabViews.set(t, v);
    return v;
  }

  function updateTabView(t: TabEntry, v: TabView): HTMLElement {
    const { tab } = v;
    tab.dataset.tabId = t.id;
    const item = t.dead ? undefined : forestItemFor(t);
    const peer = item?.peer ?? null;
    const ago = item?.lastPromptAt ? relativeRecency(item.lastPromptAt, Date.now()) : "";
    const sent = ago ? `last message ${ago === "just now" ? ago : `${ago} ago`}` : null;
    const note = noteOfTab(t);
    setTitle(
      tab,
      [t.descriptor.label, peer, t.descriptor.cwd, sent, note ? `\nnote to self: ${note}` : null]
        .filter(Boolean)
        .join("\n"),
    );
    tab.classList.toggle("tab--noted", !!note);
    const searchCls = tabSearch.classFor(t.id);
    for (const c of v.searchCls) if (!searchCls.includes(c)) tab.classList.remove(c);
    tab.classList.add(...searchCls);
    v.searchCls = searchCls;
    // Every tab carries its project ink (the subtitle uses it); only the
    // active tab turns it into the top border.
    const ink = inkVar(t.descriptor.cwd, t.descriptor.label);
    if (tab.style.getPropertyValue("--tab-ink") !== ink) tab.style.setProperty("--tab-ink", ink);
    tab.classList.toggle("tab--active", t.id === activeTabId);
    tab.classList.toggle("tab--dead", t.dead);
    tab.classList.toggle("tab--woke", t.woke);

    // Tabs are always eigenform-spawned (you can only open a tab on an
    // attachable pty); a dead/exited pty has no live process.
    const tabLiveness: Liveness = t.dead || t.state === "exited" ? "none" : "eigenform";
    const tabActivity = ptyActivity(t.state);
    setClass(v.badge, dotClasses(tabActivity, tabLiveness));
    setTitle(v.badge, dotTitle(tabActivity, tabLiveness));

    setText(v.labelEl, t.descriptor.label);
    const sub = peer ?? tabSubtitle(t.descriptor.cwd, t.descriptor.label);
    if (sub) setText(v.subEl, sub);
    syncChildren(v.textEl, sub ? [v.labelEl, v.subEl] : [v.labelEl]);

    // Prompt-cache clock: time since the session's last API response, so a tab
    // nearing its TTL reads before the next prompt pays to re-write the context.
    // Refreshed by the roster poll's re-render (every 3s), so it needs no timer.
    const clock = item
      ? cacheClock(item.cacheAt, item.cacheTtl, item.state === "working", Date.now())
      : null;
    if (clock) {
      setClass(v.clockEl, `tab-cache tab-cache--${clock.level}`);
      setText(v.clockEl, clock.text);
      setTitle(v.clockEl, clock.title);
    }
    v.approvedPr = tabPrUrls(t).find((u) => prWatch.isFresh(u)) ?? null;

    syncChildren(tab, [
      v.badge,
      ...(t.descriptor.kind === "terminal" ? [v.termIco] : []),
      ...(note ? [v.noteIco] : []),
      v.textEl,
      ...(clock ? [v.clockEl] : []),
      ...(v.approvedPr ? [v.ok] : []),
      v.snooze,
      v.close,
    ]);
    return tab;
  }

  // ------------------------------------------------------------------
  // Terminal header — breadcrumb (cwd) + state chip for the active tab
  // ------------------------------------------------------------------

  // The header's right side keeps its elements across renders (renderTermHeader runs
  // on every roster poll): a button rebuilt under the pointer eats the click.
  const termHeaderRight = el("span", "term-header-right");
  const termStateChip = el("span", "chip");
  const noteBtn = el("button", "icon-btn term-note-btn");
  noteBtn.type = "button";
  noteBtn.append(icon("note", 13));
  noteBtn.addEventListener("click", () => {
    noteEditing = true;
    noteKeptFor = null;
    renderNoteBanner();
  });

  function renderTermHeader() {
    const t = activeTab();
    if (!t) {
      const crumb = el("span", "term-crumb");
      crumb.textContent = "no open session";
      syncChildren(termHeader, [crumb]);
      renderNoteBanner();
      return;
    }

    const crumb = el("span", "term-crumb");
    const cwd = t.descriptor.cwd;
    if (cwd) {
      const trimmed = cwd.replace(/\/+$/, "");
      const slash = trimmed.lastIndexOf("/");
      crumb.append(trimmed.slice(0, slash + 1));
      const base = document.createElement("b");
      base.textContent = trimmed.slice(slash + 1);
      crumb.append(base);
    } else {
      const base = document.createElement("b");
      base.textContent = t.descriptor.label;
      crumb.append(base);
    }

    const note = noteOfTab(t);
    noteBtn.classList.toggle("icon-btn--active", !!note);
    setTitle(
      noteBtn,
      note
        ? "Edit your note to self on this session"
        : "Leave a note to self: what has to happen before you come back to this",
    );
    setText(termStateChip, t.dead ? "exited" : t.state);
    syncChildren(termHeaderRight, t.descriptor.uuid ? [noteBtn, termStateChip] : [termStateChip]);
    syncChildren(termHeader, [crumb, termHeaderRight]);
    renderNoteBanner();
  }

  // The note banner over the terminal: the active tab's note to self, raised each
  // time you come back to it, or its editor.
  const noteBanner = el("div", "note-banner");
  let noteBannerFor: { tabId: string; editing: boolean; text: string } | null = null;

  function renderNoteBanner() {
    const t = activeTab();
    const note = noteOfTab(t);
    const uuid = t?.descriptor.uuid;
    const editing = !!t && !!uuid && noteEditing;
    const show = !!t && !!uuid && (editing || (!!note && noteKeptFor !== t.id));
    if (!show) {
      noteBannerFor = null;
      noteBanner.remove();
      return;
    }
    // Already showing this: leave it be (an editor keeps what's being typed).
    const want = { tabId: t.id, editing, text: note ?? "" };
    if (noteBanner.isConnected && noteBannerFor &&
        noteBannerFor.tabId === want.tabId && noteBannerFor.editing === want.editing &&
        (editing || noteBannerFor.text === want.text)) {
      return;
    }
    noteBannerFor = want;
    noteBanner.replaceChildren();
    noteBanner.classList.toggle("note-banner--editing", editing);
    const head = el("div", "note-banner-head");
    head.append(icon("note", 12));
    const label = el("span");
    label.textContent = editing ? "note to self" : "before you dig in";
    head.append(label);
    const backToTerm = () => t.handle.term.focus();

    if (editing) {
      const box = document.createElement("textarea");
      box.className = "note-banner-input";
      box.rows = 3;
      box.value = note ?? "";
      box.placeholder = "What has to happen before you come back to this? (empty clears it)";
      const save = () => {
        notes.set(uuid, box.value);
        noteEditing = false;
        // Just written: no need to read it back to you on this visit.
        noteKeptFor = t.id;
        renderNoteBanner();
        backToTerm();
      };
      const cancel = () => {
        noteEditing = false;
        noteKeptFor = t.id;
        renderNoteBanner();
        backToTerm();
      };
      box.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          save();
        } else if (e.key === "Escape") {
          e.preventDefault();
          cancel();
        }
      });
      const actions = el("div", "note-banner-actions");
      const saveBtn = el("button", "note-banner-btn note-banner-btn--primary");
      saveBtn.type = "button";
      saveBtn.textContent = "Save";
      saveBtn.title = "Save (Ctrl+Enter)";
      saveBtn.addEventListener("click", save);
      const cancelBtn = el("button", "note-banner-btn");
      cancelBtn.type = "button";
      cancelBtn.textContent = "Cancel";
      cancelBtn.title = "Cancel (Esc)";
      cancelBtn.addEventListener("click", cancel);
      actions.append(cancelBtn, saveBtn);
      noteBanner.append(head, box, actions);
      termStack.append(noteBanner);
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
      return;
    }

    const text = el("div", "note-banner-text");
    text.textContent = note ?? "";
    const actions = el("div", "note-banner-actions");
    const edit = el("button", "note-banner-btn");
    edit.type = "button";
    edit.textContent = "Edit";
    edit.addEventListener("click", () => {
      noteEditing = true;
      renderNoteBanner();
    });
    const keep = el("button", "note-banner-btn");
    keep.type = "button";
    keep.textContent = "Keep";
    keep.title = "Keep the note, hide it for now (it comes back next time you return)";
    keep.addEventListener("click", () => {
      noteKeptFor = t.id;
      renderNoteBanner();
      backToTerm();
    });
    const done = el("button", "note-banner-btn note-banner-btn--primary");
    done.type = "button";
    done.textContent = "Done";
    done.title = "It's happened: clear the note";
    done.addEventListener("click", () => {
      notes.set(uuid, "");
      backToTerm();
    });
    actions.append(edit, keep, done);
    noteBanner.append(head, text, actions);
    termStack.append(noteBanner);
  }

  // ------------------------------------------------------------------
  // Open tab helpers
  // ------------------------------------------------------------------

  /**
   * Open a tab (or focus it if already open). `background` opens it without
   * stealing focus from the active tab — how a woken snooze comes back.
   */
  function openTabWithQuery(
    query: string,
    desc: TabDescriptor,
    opts: { background?: boolean } = {},
  ): TabEntry {
    const tabId = desc.ptyId ?? desc.uuid ?? `ephemeral-${Date.now()}`;
    const background = opts.background === true && activeTabId !== null;

    // Reuse existing tab if already open — matched by session too, since a resumed
    // tab has re-keyed itself to its pty id.
    const existing = existingTab(tabs, tabId, desc);
    if (existing) {
      // Its session exited: resume it in place rather than show the dead pty.
      if (existing.dead && !existing.reconnecting && query.startsWith("?session=")) {
        existing.handle.term.reset();
        existing.ptyHandle?.dispose();
        existing.dead = false;
        existing.state = "idle";
        existing.descriptor = { ...existing.descriptor, ...desc, ptyId: undefined };
        connectEntry(existing, query);
      }
      if (!background) activateTab(existing.id);
      return existing;
    }

    const entry = newTabEntry(tabId, desc);
    connectEntry(entry, query, desc.ptyId);
    tabs.push(entry);
    saveTabs();
    if (background) {
      entry.termEl.style.display = "none";
      renderOverstory();
      return entry;
    }
    activateTab(entry.id);
    return entry;
  }

  /** A tab's terminal pane and entry, not yet connected or listed. */
  function newTabEntry(id: string, descriptor: TabDescriptor): TabEntry {
    const termEl = el("div", "term-pane");
    // xterm opens on an unpadded inner box: FitAddon measures its parent, and
    // .term-pane's padding would otherwise be counted as usable rows.
    const fitEl = el("div", "term-fit");
    termEl.append(fitEl);
    termStack.append(termEl);

    const handle = newTerminal(appearance.font(), appearance.scheme().theme);
    handle.term.open(fitEl);
    registerSessionLinks(handle.term, sessionRefIndex, (uuid) => void focusSession({ session: uuid }));
    registerPeekLinks(handle.term, peekTarget, (url) => {
      const t = peekTarget(url);
      if (t) openPeek(t);
    });

    return {
      id,
      descriptor,
      termEl,
      handle,
      ptyHandle: null,
      state: "idle",
      dead: false,
      disposed: false,
      reconnecting: false,
      reconnectAttempt: 0,
      reconnectTimer: null,
      woke: false,
      pending: false,
    };
  }

  /** How long a pending tab waits for its session after the action answered ok. */
  const PENDING_GRACE_MS = 15_000;

  /**
   * Open a tab now for a session a feed action is about to start, so the press shows
   * at once even though the provider takes seconds (checkout, fetch) to launch it.
   * The launch's focus event adopts the tab; `settled` reports the action's answer.
   */
  function openPendingTab(label: string): { settled(error: string | null): void } {
    const entry = newTabEntry(`pending-${Date.now()}`, { label });
    entry.pending = true;
    entry.state = "working";
    entry.handle.term.write(`\x1b[2mStarting ${label}…\x1b[0m\r\n`);
    tabs.push(entry);
    activateTab(entry.id);
    const fail = (message: string) => {
      if (!entry.pending || entry.disposed) return;
      entry.pending = false;
      entry.dead = true;
      entry.state = "exited";
      entry.descriptor = { ...entry.descriptor, label: `✗ ${label}` };
      entry.handle.term.write(`\x1b[31m${message}\x1b[0m\r\n`);
      renderOverstory();
      if (entry.id === activeTabId) renderTermHeader();
    };
    return {
      settled(error) {
        if (error) fail(error);
        else window.setTimeout(() => fail("Started, but no session was brought forward: look for it in the rail."), PENDING_GRACE_MS);
      },
    };
  }

  /**
   * Hand the oldest pending tab to the session a focus event names: attach it in place,
   * or, when another tab already shows that session, close it in favour of that one.
   * False when no tab is pending.
   */
  function adoptPending(target: FocusTarget): boolean {
    const entry = tabs.find((t) => t.pending && !t.disposed);
    if (!entry) return false;
    const shown = tabs.find((t) =>
      t !== entry && ("pty" in target ? t.descriptor.ptyId === target.pty : t.descriptor.uuid === target.session),
    );
    if (shown) {
      closeTab(entry.id);
      activateTab(shown.id);
      return true;
    }
    const ptyId = "pty" in target ? target.pty : rosterRowFor(target.session)?.ptyId;
    entry.pending = false;
    entry.state = "idle";
    entry.handle.term.reset();
    entry.descriptor = {
      ...entry.descriptor,
      ...(ptyId ? { ptyId } : {}),
      ...("session" in target ? { uuid: target.session } : {}),
    };
    if (ptyId) {
      if (activeTabId === entry.id) activeTabId = ptyId;
      entry.id = ptyId;
      connectEntry(entry, `?attach=${ptyId}`, ptyId);
    } else {
      connectEntry(entry, `?session=${"session" in target ? target.session : ""}`);
    }
    saveTabs();
    activateTab(entry.id);
    return true;
  }

  /**
   * Open (or re-open) the pty socket for `entry` with `query` and wire the
   * protocol handlers. Reused by the initial connect and by the reconnect loop,
   * so a dropped socket transparently re-attaches to the live pty — or resumes
   * the session — without tearing down the tab. `hadPtyId` records whether the
   * tab already knew a ptyId at connect time (used to decide whether the first
   * announced id should become the tab's stable identity).
   */
  function connectEntry(entry: TabEntry, query: string, hadPtyId?: string) {
    // Staged-seed delivery (fork-edited prompts): type the
    // seed into the pty once its output has settled — NOT on the daemon's session
    // frame. claude ≥2.1.200 resumes keep the session id and announce nothing at
    // startup (spike 13), so output quiescence is the only startup signal that
    // survives claude-internals churn. One-shot by construction: seedInput is
    // cleared at arm time, so a reconnect (which re-runs connectEntry) or reload
    // can never re-inject it. NO trailing newline — stage, never send.
    const seed = entry.descriptor.seedInput;
    let seedTiming: SeedTiming | null = null;
    let seedTimer: number | null = null;
    const disarmSeed = () => {
      if (seedTimer !== null) window.clearInterval(seedTimer);
      seedTimer = null;
      seedTiming = null;
    };
    if (seed) {
      entry.descriptor = { ...entry.descriptor, seedInput: undefined };
      seedTiming = { armedAt: Date.now(), lastOutputAt: null };
      seedTimer = window.setInterval(() => {
        if (seedTiming && seedDue(seedTiming, Date.now())) {
          disarmSeed();
          entry.ptyHandle?.sendInput(seed);
        }
      }, 100);
    }
    entry.ptyHandle = connectPty(query, entry.handle.term, {
      onOutput() {
        if (seedTiming) seedTiming.lastOutputAt = Date.now();
      },
      onPtyId(id) {
        // Another tab already shows this pty (the daemon attaches a resume of a
        // running session to its pty rather than start a second one): fold into it.
        const twin = tabs.find((t) => t !== entry && t.id === id);
        if (twin && entry.id !== id) {
          closeTab(entry.id);
          activateTab(twin.id);
          return;
        }
        // First frame after a (re)attach: the socket is live again.
        const reattached = entry.reconnecting;
        clearReconnect(entry);
        entry.dead = false;
        entry.descriptor = { ...entry.descriptor, ptyId: id };
        // If we opened without a ptyId, update the tab's identity — and carry
        // activeTabId along, or activeTab() would go null for the visible tab
        // (header would blank, drawer would unmount).
        if (entry.id !== id && !hadPtyId) {
          if (activeTabId === entry.id) activeTabId = id;
          entry.id = id;
        }
        saveTabs();
        // A daemon coming back re-attaches every tab at once: batch those renders.
        if (reattached) renderOverstorySoon();
        else renderOverstory();
        if (entry.id === activeTabId) renderTermHeader();
      },
      onSessionUuid(uuid) {
        entry.descriptor = { ...entry.descriptor, uuid };
        saveTabs();
        renderOverstory();
        // The active tab just gained a transcript — swap the placeholder out.
        if (entry.id === activeTabId) {
          syncDock();
        }
      },
      onExit() {
        // The child genuinely exited — not a transport drop. Don't reconnect.
        disarmSeed(); // never type a seed into a dead pty
        clearReconnect(entry);
        entry.state = "exited";
        entry.dead = true;
        renderOverstory();
        if (entry.id === activeTabId) renderTermHeader();
      },
      onClose(reason) {
        // A dropped socket loses the seed by design (clearing at arm time is what
        // guarantees no re-injection); stop the timer before any reconnect path.
        disarmSeed();
        if (entry.disposed) return; // tab being closed by the user.
        const attachMiss = reason === "no live pty with that id";
        const fresh = freshRestartQuery(entry.descriptor, reason);
        if (attachMiss && !entry.descriptor.uuid) {
          // Stale ephemeral attach (e.g. a boot-restore race) with nothing to
          // resume from: drop the tab, as before.
          closeTab(entry.id);
          void refreshRoster();
        } else if (fresh) {
          // Opened and never prompted, so nothing was ever written to resume:
          // start it again empty, in place, rather than leaving a dead tab.
          clearReconnect(entry);
          // A tab saved while dead carries the old "✗ <reason>" label: put a name back.
          const label = entry.descriptor.label.startsWith("✗ ")
            ? (entry.descriptor.cwd!.split("/").filter(Boolean).pop() ?? "claude")
            : entry.descriptor.label;
          entry.descriptor = { ...entry.descriptor, label, uuid: undefined, ptyId: undefined };
          entry.handle.term.reset();
          entry.ptyHandle?.dispose();
          connectEntry(entry, fresh);
        } else if (reason === "" || attachMiss) {
          // Recoverable drop — daemon restart (cargo watch), idle reaping, or a
          // renumbered/resumable pty. Keep the tab and reconnect with backoff.
          scheduleReconnect(entry);
        } else {
          // Genuine policy close (e.g. "no such directory"): surface and stop.
          clearReconnect(entry);
          entry.dead = true;
          entry.descriptor = { ...entry.descriptor, label: `✗ ${reason}` };
          renderOverstory();
          if (entry.id === activeTabId) renderTermHeader();
        }
      },
    });
  }

  // ------------------------------------------------------------------
  // Reconnect loop — a dropped pty socket (daemon restart under `cargo watch`,
  // or idle TCP reaping on WSL2 localhost) used to leave the tab silently dead:
  // still focusable, but every keystroke dropped. Instead we reconcile against
  // the live ptys and re-attach (or resume) on the SAME terminal, which is the
  // exact path a fresh browser tab takes — and known to work.
  // ------------------------------------------------------------------

  /** Give up after ~2 min of a never-returning daemon (cap × attempts). */
  const MAX_RECONNECT_ATTEMPTS = 40;

  function clearReconnect(entry: TabEntry) {
    if (entry.reconnectTimer !== null) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    entry.reconnecting = false;
    entry.reconnectAttempt = 0;
  }

  function scheduleReconnect(entry: TabEntry) {
    if (entry.disposed || entry.reconnectTimer !== null) return;
    entry.reconnecting = true;
    entry.dead = false;
    entry.state = "reconnecting";
    // When the daemon restarts every tab lands here at once: one strip render for all.
    renderOverstorySoon();
    if (entry.id === activeTabId) renderTermHeader();

    const delay = reconnectDelay(entry.reconnectAttempt);
    entry.reconnectTimer = window.setTimeout(() => {
      entry.reconnectTimer = null;
      void attemptReconnect(entry);
    }, delay);
  }

  function giveUpReconnect(entry: TabEntry) {
    entry.reconnecting = false;
    entry.reconnectAttempt = 0;
    entry.dead = true;
    entry.state = "exited";
    renderOverstorySoon();
    if (entry.id === activeTabId) renderTermHeader();
  }

  async function attemptReconnect(entry: TabEntry) {
    if (entry.disposed) return;

    let ptys: PtyInfo[] | null = null;
    try {
      ptys = (await (await fetch("/api/pty")).json()) as PtyInfo[];
      lastPtys = ptys;
    } catch {
      // Daemon still down (mid-rebuild). Retry with backoff until the ceiling.
      ptys = null;
    }
    if (entry.disposed) return;

    if (ptys !== null) {
      const query = reconnectQuery(entry.descriptor, ptys);
      if (query) {
        // Reset to a fresh grid so the daemon's re-attach snapshot paints clean
        // (same as a brand-new tab), then re-open the socket.
        entry.handle.term.reset();
        const hadPtyId = entry.descriptor.ptyId;
        entry.ptyHandle?.dispose();
        connectEntry(entry, query, hadPtyId);
        return; // onPtyId clears the reconnect state on success.
      }
      // Daemon is up but the session is gone for good — stop trying.
      giveUpReconnect(entry);
      return;
    }

    entry.reconnectAttempt += 1;
    if (entry.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      giveUpReconnect(entry);
      return;
    }
    scheduleReconnect(entry);
  }

  // ------------------------------------------------------------------
  // Picker — overlay triggered by the "+" buttons (rail brand + overstory)
  // ------------------------------------------------------------------

  /** Currently-mounted picker teardown handle (null when picker is closed). */
  let pickerTeardown: (() => void) | null = null;

  function openPicker(anchorEl: HTMLButtonElement) {
    // Idempotent: if already open, close it (toggle behaviour).
    if (pickerTeardown !== null) {
      pickerTeardown();
      pickerTeardown = null;
      return;
    }
    pickerTeardown = mountPicker(
      document.body,
      anchorEl,
      {
        onPick({ path, create, kind }) {
          pickerTeardown = null;
          const param = kind === "terminal" ? "term" : "new";
          const query = create
            ? `?${param}=${encodeURIComponent(path)}&create=1`
            : `?${param}=${encodeURIComponent(path)}`;
          openTabWithQuery(query, { label: basename(path), cwd: path, kind });
        },
        onDismiss() {
          pickerTeardown = null;
        },
      },
    );
  }

  newBtn.addEventListener("click", () => openPicker(newBtn));

  /** Path basename (everything after the last "/"). */
  function basename(p: string): string {
    const i = p.lastIndexOf("/");
    return i >= 0 ? p.slice(i + 1) : p;
  }

  // ------------------------------------------------------------------
  // Rail: search + grouped roster + footer (see rail.ts). The shell owns
  // what a row *does* — launch, fork, which one is active.
  // ------------------------------------------------------------------

  /** Launch/attach a session (the old single-click behavior, now an explicit commit). */
  function launchRow(row: RosterRow) {
    if (row.ptyId) {
      openTabWithQuery(`?attach=${row.ptyId}`, {
        ptyId: row.ptyId,
        uuid: row.uuid,
        label: row.label,
        cwd: row.cwd,
      });
    } else if (row.uuid) {
      openTabWithQuery(`?session=${row.uuid}`, {
        uuid: row.uuid,
        label: row.label,
        cwd: row.cwd,
      });
    }
  }

  /** True when this row backs the active tab. */
  function isActiveRow(row: RosterRow): boolean {
    const d = activeTab()?.descriptor;
    if (!d) return false;
    if (row.ptyId && d.ptyId) return row.ptyId === d.ptyId;
    if (row.uuid && d.uuid) return row.uuid === d.uuid;
    return false;
  }

  const railView = mountRail(
    { scroll: railScroll, foot: railFoot, searchInput, searchClear },
    {
      isActive: isActiveRow,
      onLaunch: launchRow,
      // The tab launchRow would reuse (openTabWithQuery matches the same way).
      hasTab: (row) => {
        const id = row.ptyId ?? row.uuid;
        return !!id && !!existingTab(tabs, id, { uuid: row.uuid, label: row.label });
      },
      onFork: (newUuid, text) => {
        openTabWithQuery(`?session=${encodeURIComponent(newUuid)}`, {
          uuid: newUuid,
          label: "fork",
          seedInput: text,
        });
        void refreshRoster();
      },
      onRefresh: () => void refreshRoster(),
      notes: {
        get: (uuid) => notes.get(uuid)?.text ?? null,
        set: (uuid, text) => notes.set(uuid, text),
      },
      hasPlanReview: (row) =>
        !!row.uuid && artifactDock.reviews().some((r) => r.sessionId === row.uuid),
      hasOutbox: (row) =>
        !!row.uuid && artifactDock.pendingOutboxes().some((o) => o.sessionId === row.uuid),
      onTogglePin: (row) => {
        if (!row.uuid) return;
        void setPinned(row.uuid, !railView.isPinned(row)).then((pins) => {
          if (pins) railView.setPins(pins);
        });
      },
    },
  );

  /** Pins live on the daemon, so another window's pin shows up on the next poll. */
  async function refreshPins() {
    const pins = await fetchPins();
    if (pins) railView.setPins(pins);
  }

  /** Latest forest snapshot pushed by /api/watch/forest; null until the first push. */
  let lastForest: ForestItem[] | null = null;
  /** Latest /api/pty roster, for the repository each live tab belongs to. */
  let lastPtys: PtyInfo[] = [];
  let forestStream: EventSource | null = null;

  /** Subscribe to forest pushes. The daemon sends the current snapshot on connect,
   *  then again whenever it changes; each push re-renders the roster. EventSource
   *  reconnects on its own if the daemon restarts. */
  function openForestStream() {
    if (forestStream) return;
    forestStream = new EventSource("/api/watch/forest");
    forestStream.onmessage = (ev: MessageEvent<string>) => {
      try {
        lastForest = JSON.parse(ev.data) as ForestItem[];
      } catch {
        return;
      }
      void refreshRoster();
      dock.refreshGraph();
    };
  }

  function closeForestStream() {
    forestStream?.close();
    forestStream = null;
  }

  async function fetchRosterData(): Promise<{ ptys: PtyInfo[]; forest: ForestItem[] }> {
    const ptys = fetch("/api/pty").then((r) => r.json() as Promise<PtyInfo[]>);
    // Before the first push (boot), fetch the snapshot once so tab restore can
    // reconcile against it; after that the stream keeps lastForest current.
    const forest =
      lastForest !== null
        ? Promise.resolve(lastForest)
        : fetch("/api/forest").then((r) => r.json() as Promise<ForestItem[]>);
    const [p, f] = await Promise.all([ptys, forest]);
    lastForest ??= f;
    lastPtys = p;
    return { ptys: p, forest: f };
  }

  async function refreshRoster() {
    try {
      const { ptys, forest } = await fetchRosterData();
      railView.setRows(buildRoster(ptys, forest, railView.overrides()));
      void refreshPins();

      // Update tab state badges + cwd + uuid + title from live pty / forest data.
      for (const t of tabs) {
        if (t.dead) continue;
        let changed = false;
        const live = t.descriptor.ptyId
          ? ptys.find((p) => p.id === t.descriptor.ptyId)
          : undefined;
        if (live) {
          t.state = live.state;
          if (live.cwd && !t.descriptor.cwd) {
            t.descriptor = { ...t.descriptor, cwd: live.cwd };
            changed = true;
          }
          // A fresh session's uuid is resolved late (the JSONL/pid watcher); adopt it
          // here so the transcript drawer can mount — without this the drawer stays on
          // its "waiting for a session uuid" placeholder forever.
          if (live.uuid && !t.descriptor.uuid) {
            t.descriptor = { ...t.descriptor, uuid: live.uuid };
            changed = true;
          }
        }
        // Prefer a strong title over the tab's bare cwd basename: once the JSONL
        // yields an AI title (or the user renamed the session in the rail), adopt
        // it so tabs sharing one cwd stop all reading as "src". We only ever
        // upgrade to a user override or an AI title — never clobber a good cwd
        // label with a weaker fallback ("new session"). Override wins over aiTitle,
        // mirroring deriveLabel's precedence.
        const uuid = t.descriptor.uuid;
        const ptyId = t.descriptor.ptyId;
        const overrides = railView.overrides();
        const override =
          (uuid ? overrides[uuid] : undefined) ??
          (ptyId ? overrides[ptyId] : undefined) ??
          null;
        const aiTitle = uuid
          ? forest.find((f) => f.uuid === uuid)?.title ?? null
          : null;
        const strongLabel = override ?? aiTitle;
        if (strongLabel && strongLabel !== t.descriptor.label) {
          t.descriptor = { ...t.descriptor, label: strongLabel };
          changed = true;
        }
        if (changed) saveTabs();
      }
      renderOverstory();
      renderTermHeader();
      // A newly-adopted uuid on the active tab means the dock can now mount.
      syncDock();
    } catch {
      // Daemon not reachable — keep stale rail.
    }
  }

  // ------------------------------------------------------------------
  // Deep-link focus (see focus.ts): a `focus` event from POST /api/focus, or
  // ?session=<uuid> at startup, does what launching the session's rail row
  // does — open or activate its tab (attaching a hosted pty) — and scrolls the
  // row into view. The target is a session uuid or a live pty id.
  // ------------------------------------------------------------------

  /** Session references in terminal output resolve against the roster, rebuilt only
   *  when the roster changes. */
  let refIndex: { rows: RosterRow[]; index: SessionRefIndex } | null = null;
  function sessionRefIndex(): SessionRefIndex {
    const rows = railView.rows();
    if (refIndex?.rows !== rows) {
      const targets = rows.flatMap((r) => (r.uuid ? [{ uuid: r.uuid, peer: r.peer }] : []));
      refIndex = { rows, index: buildRefIndex(targets) };
    }
    return refIndex.index;
  }

  /** The rail row for a session. A live pty and its forest session merge into one
   *  row; prefer a pty row if the roster has both, so a hosted session attaches
   *  rather than resumes. */
  function rosterRowFor(uuid: string): RosterRow | undefined {
    const rows = railView.rows().filter((r) => r.uuid === uuid);
    return rows.find((r) => r.ptyId) ?? rows[0];
  }

  async function focusSession(target: FocusTarget) {
    if (adoptPending(target)) {
      window.focus();
      void refreshRoster();
      return;
    }
    const find = () =>
      "pty" in target ? railView.rows().find((r) => r.ptyId === target.pty) : rosterRowFor(target.session);
    let row = find();
    if (!row && "pty" in target) {
      // A pty just launched isn't in the rail yet. /api/pty names it at once; the
      // forest snapshot (every transcript on the machine) is no help and costs seconds.
      await refreshRoster();
      row = find();
    }
    if (!row && "session" in target) {
      // The forest stream is closed while the page is hidden, so a session born
      // since then is missing: refetch the snapshot instead of the cached one.
      lastForest = null;
      await refreshRoster();
      row = find();
    }
    if (row) {
      launchRow(row);
      railView.reveal(row.key);
    } else {
      const open = tabs.find((t) =>
        "pty" in target ? t.descriptor.ptyId === target.pty : t.descriptor.uuid === target.session,
      );
      if (open) activateTab(open.id);
    }
    window.focus();
  }

  // ------------------------------------------------------------------
  // Snooze — close a tab until a wake time. The daemon stores the snooze
  // (/api/snoozes, persisted); this page polls, and when one is due claims it
  // (DELETE — only one window wins) and reopens the tab in the background with
  // a flash and a ⏰ in the page title until it's looked at.
  // ------------------------------------------------------------------

  const SNOOZE_POLL_MS = 15_000;

  async function snoozeTab(id: string, until: number) {
    const t = tabs.find((t) => t.id === id);
    if (!t) return;
    try {
      const res = await fetch("/api/snoozes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ until, tab: snoozableTab(t.descriptor) }),
      });
      if (!res.ok) throw new Error(await res.text());
      snoozes = [...snoozes, (await res.json()) as Snooze].sort((a, b) => a.until - b.until);
    } catch (e) {
      alert(`Couldn't snooze this tab: ${e instanceof Error ? e.message : e}`);
      return;
    }
    closeTab(id);
    renderControls();
  }

  async function cancelSnooze(s: Snooze) {
    snoozes = snoozes.filter((x) => x.id !== s.id);
    renderControls();
    try {
      await fetch(`/api/snoozes/${encodeURIComponent(s.id)}`, { method: "DELETE" });
    } catch {
      // Best-effort; the next poll re-syncs.
    }
  }

  /** Claim snooze `s` and reopen its tab. `focus` = woken by hand (switch to it). */
  async function wakeSnooze(s: Snooze, focus: boolean) {
    snoozes = snoozes.filter((x) => x.id !== s.id);
    renderControls();
    let ptys: PtyInfo[] = [];
    try {
      const res = await fetch(`/api/snoozes/${encodeURIComponent(s.id)}`, { method: "DELETE" });
      if (!res.ok) return; // another window already woke it
      ptys = (await (await fetch("/api/pty")).json()) as PtyInfo[];
      lastPtys = ptys;
    } catch {
      return;
    }
    const [act] = reconcileTabs([s.tab], ptys);
    let entry: TabEntry | null = null;
    if (act?.action === "attach") {
      entry = openTabWithQuery(`?attach=${act.descriptor.ptyId}`, act.descriptor, { background: !focus });
    } else if (act?.action === "resume") {
      entry = openTabWithQuery(`?session=${act.descriptor.uuid}`, act.descriptor, { background: !focus });
    } else {
      // A plain terminal whose pty has since exited: nothing left to reopen.
      alert(`Snoozed tab “${s.tab.label}” woke, but its terminal has exited.`);
      return;
    }
    if (!focus && entry.id !== activeTabId) {
      entry.woke = true;
      renderOverstory();
    }
    syncWakeTitle();
  }

  async function refreshSnoozes() {
    try {
      snoozes = (await (await fetch("/api/snoozes")).json()) as Snooze[];
    } catch {
      return; // daemon unreachable — keep the last list
    }
    renderControls();
    for (const s of dueSnoozes(snoozes, Date.now())) await wakeSnooze(s, false);
  }

  /** ⏰ while any woken tab is still unseen, ✉ while outboxes wait on approval. */
  function syncWakeTitle() {
    const n = tabs.filter((t) => t.woke).length;
    const parts = [
      ...(pendingOutboxCount > 0 ? [`✉ ${pendingOutboxCount} to approve`] : []),
      ...(n > 0 ? [`⏰ ${n} woke`] : []),
    ];
    document.title = parts.length > 0 ? `${parts.join(" · ")} · ${baseTitle}` : baseTitle;
  }

  // ------------------------------------------------------------------
  // Boot: restore persisted tabs, initial roster, start poll.
  // ------------------------------------------------------------------

  async function boot() {
    railView.render();
    renderOverstory();
    renderControls();
    renderTermHeader();

    let ptys: PtyInfo[] = [];
    try {
      const data = await fetchRosterData();
      ptys = data.ptys;
      railView.setRows(buildRoster(data.ptys, data.forest, railView.overrides()));
      await refreshPins();
    } catch {
      // Daemon not available — skip tab restore.
    }

    // Restore persisted tabs.
    try {
      const saved = JSON.parse(localStorage.getItem(LS_KEY) ?? "[]") as TabDescriptor[];
      const actions = reconcileTabs(saved, ptys);
      for (const act of actions) {
        if (act.action === "attach") {
          openTabWithQuery(`?attach=${act.descriptor.ptyId}`, act.descriptor);
        } else if (act.action === "resume") {
          openTabWithQuery(`?session=${act.descriptor.uuid}`, act.descriptor);
        }
        // drop: do nothing.
      }
    } catch {
      localStorage.removeItem(LS_KEY);
    }
    sideSwaps = true;
    {
      // A tab saved before views were per tab takes the panel's saved view.
      const t = activeTab();
      if (t?.descriptor.side) applySide(t);
      else rememberSide(t);
    }

    renderOverstory();
    renderTermHeader();
    syncDock();
    // After restore, so a snooze that came due while the page was closed wakes
    // into the restored overstory (and finds its tab if it was reopened by hand).
    void refreshSnoozes();
  }

  // Strip ?session= before anything else so a reload never re-triggers it.
  const linked = sessionFromSearch(location.search);
  if (linked) {
    history.replaceState(history.state, "", location.pathname + linked.rest + location.hash);
  }

  const booted = boot().catch(() => undefined);
  // Deep links act after boot: tab restore activates each restored tab in turn
  // and would otherwise bury the one we were asked for.
  const focusAfterBoot = (target: FocusTarget) => void booted.then(() => focusSession(target));
  if (linked?.uuid) focusAfterBoot({ session: linked.uuid });

  // Open for the window's whole life (hidden too: a notification click is
  // exactly when the window is in the background), so the daemon counts this
  // window as connected and a cold-start request replays to it.
  const presence = trackWindowPresence();
  eventStream.subscribe({
    onEvent(ev) {
      const target = focusTarget(ev);
      if (!target) return;
      // A replay went to this window alone; a live event went to every window,
      // and only the most recently focused one acts on it.
      if (ev.data.replayed !== true && !presence.shouldAct()) return;
      focusAfterBoot(target);
    },
  });

  /** Resolve a session reference and bring its session forward; false when the
   *  daemon can't name a single session for it. */
  async function openSessionRef(ref: string): Promise<boolean> {
    try {
      const res = await fetch(`/api/resolve/${encodeURIComponent(ref)}`);
      if (!res.ok) return false;
      const { session } = (await res.json()) as { session: { uuid: string } };
      focusAfterBoot({ session: session.uuid });
      return true;
    } catch {
      return false;
    }
  }

  // A session link (`/s/<id, prefix or peer name>`) clicked inside the app focuses
  // that session here instead of opening a new browser tab. One the daemon can't
  // resolve to a single session opens as usual, on its candidates page.
  document.addEventListener(
    "click",
    (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
        return;
      }
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!(a instanceof HTMLAnchorElement)) return;
      // A PR or Jira link reads in the side panel; a modified click still opens it
      // in the browser (the guard above).
      const peek = peekTarget(a.href);
      if (peek) {
        e.preventDefault();
        openPeek(peek);
        return;
      }
      const ref = sessionLinkRef(a.href, location.origin);
      if (ref === null) return;
      e.preventDefault();
      // A full uuid the rail lists needs no lookup: switch as its rail row would,
      // without the round trip to /api/resolve.
      const row = isSessionUuid(ref) ? rosterRowFor(ref.toLowerCase()) : undefined;
      if (row) {
        launchRow(row);
        railView.reveal(row.key);
        return;
      }
      void openSessionRef(ref).then((ok) => {
        if (!ok) window.open(a.href, "_blank", "noopener");
      });
    },
    true,
  );

  // The installed app capturing a session link opened elsewhere (see the manifest's
  // launch_handler: focus-existing): the browser focuses this window and hands it the
  // URL here instead of loading it, so the app switches tabs without a reload.
  window.launchQueue?.setConsumer((params) => {
    const ref = params.targetURL ? sessionLinkRef(params.targetURL, location.origin) : null;
    if (ref !== null) void openSessionRef(ref);
  });

  // The approval watcher: a round now and every few minutes (a no-op until opted in).
  // Like snoozes, it keeps going while hidden: that's when an approval is news.
  setTimeout(() => void pollPrWatch(), 5_000);
  setInterval(() => void pollPrWatch(), WATCH_POLL_MS);

  // Snoozes keep polling while the page is hidden: a wake is exactly when the
  // ⏰ title matters (browsers throttle hidden timers, but still fire them).
  setInterval(() => void refreshSnoozes(), SNOOZE_POLL_MS);

  // Forest arrives by push; only the cheap pty list is polled. Both stop while the
  // page is hidden and resume (with an immediate refresh) when it's shown again.
  openForestStream();
  let pollInterval = setInterval(() => void refreshRoster(), 3000);
  // Plan reviews are in-memory on the daemon (cheap) and Claude is blocked on them:
  // poll faster than the roster.
  let reviewInterval = setInterval(() => void refreshReviews(), 1500);
  void refreshReviews();
  let outboxTimer: ReturnType<typeof setTimeout> | null = null;
  const pollOutboxes = () => {
    void refreshOutboxes().finally(() => {
      outboxTimer = setTimeout(pollOutboxes, document.visibilityState === "hidden" ? 20_000 : 2_000);
    });
  };
  pollOutboxes();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      clearInterval(pollInterval);
      clearInterval(reviewInterval);
      closeForestStream();
    } else {
      openForestStream();
      void refreshRoster();
      void refreshReviews();
      void refreshSnoozes();
      if (outboxTimer) clearTimeout(outboxTimer);
      pollOutboxes();
      pollInterval = setInterval(() => void refreshRoster(), 3000);
      reviewInterval = setInterval(() => void refreshReviews(), 1500);
    }
  });
}
