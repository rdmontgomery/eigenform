/**
 * forest-preview.ts — a single floating panel that previews a forest session's
 * transcript + meta before you commit to launching it.
 *
 * Design (docs/plans/2026-06-26-forest-preview-float-design.md):
 *   - One reusable float instance, repositioned/repopulated as focus moves.
 *   - STATIC snapshot: the transcript is rendered once per focus via the shared
 *     drawer renderer in `live: false` mode (no SSE). Re-focusing re-fetches.
 *   - Meta header: cwd (project-tinted) and Launch, then last activity, model and
 *     where the session runs; Pin, Rename and the copy buttons on a line of their own. The
 *     turn count is the transcript header's (the rail's ~N counts closed turns only).
 *   - Separate from the docked inspect panel: the dock means "active session",
 *     the float means "browsing, not committed yet".
 */

import { mountDrawer, type DrawerHandle } from "./drawer.ts";
import { relativeRecency, inkFor } from "./shell-helpers.ts";
import type { RosterRow } from "./roster.ts";
import { el } from "./dom.ts";

export interface ForestPreviewOptions {
  /** Commit: launch/resume the previewed session. */
  onLaunch: (row: RosterRow) => void;
  /** Open a fork of the previewed session (newUuid) as a tab, staging the edited
   *  prompt text into its input (never sent). Optional. */
  onFork?: (newUuid: string, text: string) => void;
  /** Pin or unpin the previewed session. Without it there is no Pin button. */
  onTogglePin?: (row: RosterRow) => void;
  isPinned?: (row: RosterRow) => boolean;
  /** Rename the previewed session (the rail edits its label in place). */
  onRename?: (row: RosterRow) => void;
  /** True when an overstory tab holds this session: Launch then just goes to it. */
  hasTab?: (row: RosterRow) => boolean;
}

export interface ForestPreviewHandle {
  /** Show the float for `row`, anchored beside `anchor`. */
  show(row: RosterRow, anchor: HTMLElement): void;
  /** Hide the float and tear down its transcript. */
  hide(): void;
  isOpen(): boolean;
  /** The key of the row currently previewed, or null. */
  currentKey(): string | null;
  /** Redraw what can change under an open preview: the Pin button, where it runs. */
  refresh(): void;
  destroy(): void;
}

/** Where the previewed session runs, which decides what Launch does. */
export type PreviewPlace = "tab" | "running" | "elsewhere" | "stopped";

export function previewPlace(row: Pick<RosterRow, "liveness">, inTab: boolean): PreviewPlace {
  if (inTab) return "tab";
  if (row.liveness === "eigenform") return "running";
  if (row.liveness === "external") return "elsewhere";
  return "stopped";
}

/** The status line and the Launch label for each place. */
export const PLACE_TEXT: Record<PreviewPlace, { status: string; title: string; launch: string }> = {
  tab: { status: "open in a tab", title: "An overstory tab holds this session", launch: "Go to tab ⏎" },
  running: {
    status: "running · no tab",
    title: "Running in eigenform with no tab open: Attach opens one on it",
    launch: "Attach ⏎",
  },
  elsewhere: {
    status: "running outside eigenform",
    title: "A claude outside eigenform has this session open; resuming starts a second one",
    launch: "Resume ⏎",
  },
  stopped: { status: "", title: "", launch: "Resume ⏎" },
};

/** "claude-opus-4-8" → "Opus 4.8"; unknown ids degrade to a tidy fallback. */
export function prettyModel(id: string | null): string {
  if (!id) return "";
  const m = id.match(/(opus|sonnet|haiku|fable)[-]?(\d+)[-.]?(\d+)?/i);
  if (m) {
    const fam = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1).toLowerCase();
    const ver = m[3] ? `${m[2]}.${m[3]}` : m[2];
    return `${fam} ${ver}`;
  }
  return id.replace(/^claude-/, "");
}

/** Clipboard API first; the textarea fallback covers a webview that denies it. */
export async function copyText(text: string, clipboard: Pick<Clipboard, "writeText"> | undefined = navigator.clipboard): Promise<boolean> {
  try {
    if (!clipboard) throw new Error("no clipboard");
    await clipboard.writeText(text);
    return true;
  } catch {
    const area = el("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

export function createForestPreview(opts: ForestPreviewOptions): ForestPreviewHandle {
  // ── DOM (built once) ──────────────────────────────────────────────────────
  const float = el("div", "forest-preview");
  float.style.display = "none";

  const head = el("div", "forest-preview-head");
  const cwdEl = el("div", "forest-preview-cwd");
  const metaEl = el("div", "forest-preview-meta");
  const recencyEl = el("span", "forest-preview-recency");
  const modelEl = el("span", "forest-preview-model");
  const placeEl = el("span", "forest-preview-place");
  metaEl.append(recencyEl, modelEl, placeEl);

  const launchBtn = el("button", "forest-preview-launch");
  launchBtn.type = "button";

  /** A button that copies `pick(row)` from the previewed row, hidden when that is empty. */
  function copyButton(label: string, pick: (row: RosterRow) => string | undefined) {
    const btn = el("button", "forest-preview-copy");
    btn.type = "button";
    btn.dataset.copy = label;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reset = () => {
      clearTimeout(timer);
      const value = currentRow ? pick(currentRow) : undefined;
      btn.textContent = label;
      btn.hidden = !value;
      btn.title = value ?? "";
    };
    btn.addEventListener("click", () => {
      const value = currentRow ? pick(currentRow) : undefined;
      if (!value) return;
      const key = currentRow?.key;
      void copyText(value).then((ok) => {
        if (currentRow?.key !== key) return;
        btn.textContent = ok ? "copied ✓" : "failed";
        clearTimeout(timer);
        timer = setTimeout(reset, 1200);
      });
    });
    return { btn, reset, stop: () => clearTimeout(timer) };
  }

  const copyName = copyButton("peer", (row) => row.peer);
  const copyId = copyButton("id", (row) => row.uuid);
  // The uuid, not the peer name: the link should outlive the running session.
  const copyLink = copyButton("link", (row) =>
    row.uuid ? `${location.origin}/s/${row.uuid}` : undefined,
  );
  const pinBtn = el("button", "forest-preview-copy forest-preview-pin");
  pinBtn.type = "button";
  pinBtn.addEventListener("click", () => {
    if (currentRow?.uuid) opts.onTogglePin?.(currentRow);
  });
  function renderPin() {
    const row = currentRow;
    pinBtn.hidden = !opts.onTogglePin || !row?.uuid;
    const on = !!row && !!opts.isPinned?.(row);
    pinBtn.textContent = on ? "Unpin" : "Pin";
    pinBtn.title = on
      ? "Take this session off the top of the rail"
      : "Keep this session at the top of the rail";
    pinBtn.classList.toggle("forest-preview-pin--on", on);
  }
  const renameBtn = el("button", "forest-preview-copy forest-preview-rename");
  renameBtn.type = "button";
  renameBtn.textContent = "Rename";
  renameBtn.title = "Rename this session (F2)";
  renameBtn.addEventListener("click", () => {
    if (currentRow) opts.onRename?.(currentRow);
  });
  // Pin and Rename, then the copies as one segmented group: "copy  peer | id | link".
  const copyGroup = el("div", "forest-preview-copygroup");
  const copyLabel = el("span", "forest-preview-copylabel");
  copyLabel.textContent = "copy";
  copyGroup.append(copyLabel, copyName.btn, copyId.btn, copyLink.btn);
  const copies = el("div", "forest-preview-copies");
  copies.append(pinBtn, renameBtn, copyGroup);

  head.append(cwdEl, metaEl, copies, launchBtn);

  const bodyHost = el("div", "forest-preview-body");
  float.append(head, bodyHost);
  document.body.append(float);

  let drawer: DrawerHandle | null = null;
  let currentRow: RosterRow | null = null;
  let open = false;

  function clearDrawer() {
    drawer?.close();
    drawer = null;
    bodyHost.innerHTML = "";
  }

  function renderPlace() {
    const row = currentRow;
    if (!row) return;
    const text = PLACE_TEXT[previewPlace(row, !!opts.hasTab?.(row))];
    placeEl.textContent = text.status;
    placeEl.title = text.title;
    launchBtn.textContent = text.launch;
  }

  function renderMeta(row: RosterRow) {
    // The marks keep a path's slashes in place under the rtl that clips its head.
    cwdEl.textContent = `\u200e${row.cwd ?? row.cwdChip}\u200e`;
    cwdEl.title = row.cwd ?? row.cwdChip;
    // Project tint mirrors the rail/tab coloring (color = project).
    cwdEl.style.setProperty("--row-ink", `var(--ink-${inkFor(row.cwd ?? row.cwdChip)})`);
    const ago = relativeRecency(row.recency, Date.now());
    recencyEl.textContent = ago === "just now" || !ago ? ago : `${ago} ago`;
    recencyEl.title = `last active ${new Date(row.recency).toLocaleString()}`;
    modelEl.textContent = "";
    renderPlace();
    copyName.reset();
    copyId.reset();
    copyLink.reset();
    renderPin();
    renameBtn.hidden = !opts.onRename || !(row.uuid ?? row.ptyId);
  }

  function show(row: RosterRow, anchor: HTMLElement) {
    currentRow = row;
    open = true;
    renderMeta(row);
    clearDrawer();

    if (row.uuid) {
      const uuid = row.uuid;
      // Static transcript via the shared drawer renderer (no SSE).
      // The model comes from the drawer's own fetch of the transcript.
      drawer = mountDrawer(
        bodyHost,
        uuid,
        (newUuid, text) => opts.onFork?.(newUuid, text),
        {
          live: false,
          onLoad: (session) => {
            if (open && currentRow?.uuid === uuid) modelEl.textContent = prettyModel(session.model ?? null);
          },
        },
      );
    } else {
      const note = el("div", "forest-preview-empty");
      note.textContent = "session still initializing — no transcript yet";
      bodyHost.append(note);
    }

    float.style.display = "flex";
    position(anchor);
  }

  function hide() {
    open = false;
    currentRow = null;
    clearDrawer();
    float.style.display = "none";
  }

  // ── Positioning ───────────────────────────────────────────────────────────
  function position(anchor: HTMLElement) {
    const gap = 8;
    const margin = 8;
    const aRect = anchor.getBoundingClientRect();
    const fW = float.offsetWidth;
    const fH = float.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Narrow viewport: center over the content area instead of flanking the rail.
    if (vw < 720) {
      float.style.left = `${Math.max(margin, (vw - fW) / 2)}px`;
      float.style.top = `${Math.max(margin, (vh - fH) / 2)}px`;
      return;
    }

    let left = aRect.right + gap;
    if (left + fW + margin > vw) left = Math.max(margin, aRect.left - gap - fW);
    let top = aRect.top;
    top = Math.min(top, vh - fH - margin);
    top = Math.max(margin, top);
    float.style.left = `${left}px`;
    float.style.top = `${top}px`;
  }

  // ── Wiring ────────────────────────────────────────────────────────────────
  launchBtn.addEventListener("click", () => {
    if (currentRow) opts.onLaunch(currentRow);
  });

  return {
    show,
    hide,
    isOpen: () => open,
    currentKey: () => currentRow?.key ?? null,
    refresh() {
      renderPin();
      renderPlace();
    },
    destroy() {
      copyName.stop();
      copyId.stop();
      copyLink.stop();
      clearDrawer();
      float.remove();
    },
  };
}

// Local DOM helper (same pattern as shell.ts / drawer.ts — kept independent).
