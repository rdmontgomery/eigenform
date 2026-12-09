// The side panel: one slot right of the terminal that shows ONE of three views at a
// time, switched from a strip along its top:
//
//   Inspect   the session graph, reach map, transcript and events (dock.ts)
//   Artifact  what the session made, plan reviews, outboxes (artifact-dock.ts)
//   PR        a pull request or Jira ticket, read natively (peek-pane.ts)
//
// They used to sit side by side, each eating its own column. Now they share one width,
// set by one resizer on the slot's left edge, so switching views never moves the
// terminal. This module owns which view shows, whether the slot is open, and its width;
// the views own their content. The shell tells each view whether it's open.

import { el, makeDragHandle } from "./dom.ts";
import { icon } from "./icons.ts";

export type SideView = "inspect" | "artifact" | "peek";
export const SIDE_VIEWS: readonly SideView[] = ["inspect", "artifact", "peek"];

const LS_SIDE = "eigenform:term:side:v1";
const LS_SIDE_W = "eigenform:term:side-w:v1";
/** Each view's old width, read once to carry the choice over. */
const LS_OLD_W: Record<SideView, string> = {
  inspect: "eigenform:term:drawer-w:v1",
  artifact: "eigenform:term:artifact-w:v1",
  peek: "eigenform:term:peek-w:v1",
};
export const SIDE_MIN_W = 320;
export const SIDE_MAX_W = 1600;
export const SIDE_DEFAULT_W = 520;
/** The two older per-pane open flags, read once to carry the choice over. */
const LS_OLD_DRAWER = "eigenform:term:drawer:v1";
const LS_OLD_ARTIFACT = "eigenform:term:artifact:v1";

export interface SideState {
  open: boolean;
  view: SideView;
}

/** The saved state, or, before there was one, what the two old toggles said (the
 *  artifact pane wins: it sat nearer the terminal). */
export function loadSideState(get: (k: string) => string | null): SideState {
  try {
    const v = JSON.parse(get(LS_SIDE) ?? "null") as Partial<SideState> | null;
    if (v && typeof v === "object" && SIDE_VIEWS.includes(v.view as SideView)) {
      return { open: v.open === true, view: v.view as SideView };
    }
  } catch {
    // fall through to the migration
  }
  const artifact = get(LS_OLD_ARTIFACT) === "1";
  const drawer = get(LS_OLD_DRAWER) === "1";
  return { open: artifact || drawer, view: artifact ? "artifact" : "inspect" };
}

function clampWidth(w: number): number {
  return Math.min(SIDE_MAX_W, Math.max(SIDE_MIN_W, Math.round(w)));
}

/** The slot's width when the pointer drags its left edge to `x`, given its right edge.
 *  It grows to the LEFT, clamped to [SIDE_MIN_W, SIDE_MAX_W]. */
export function sideWidthFromPointer(x: number, right: number): number {
  return clampWidth(right - x);
}

/** The saved width; before there was one, the width the view it opens on had. */
export function loadSideWidth(get: (k: string) => string | null, view: SideView): number {
  for (const key of [LS_SIDE_W, LS_OLD_W[view]]) {
    const v = Number(get(key));
    if (Number.isFinite(v) && v > 0) return clampWidth(v);
  }
  return SIDE_DEFAULT_W;
}

/** What one session last had in the panel: its view, and the PR / ticket it read. The
 *  open/closed state and the width stay global; the view and the PR are per session,
 *  so a PR read for one session doesn't follow you into another. */
export interface SideMemo<P> {
  view: SideView;
  peek: P | null;
}

/** The view to show on switching to a session: the one it had last, or Inspect for a
 *  session that never had one (the PR view in particular is about some other session). */
export function viewOnSwitch<P>(memo: SideMemo<P> | undefined): SideView {
  return memo?.view ?? "inspect";
}

/** Is `view` the one showing? */
export function showing(s: SideState, view: SideView): boolean {
  return s.open && s.view === view;
}

const LABEL: Record<SideView, string> = { inspect: "Inspect", artifact: "Artifact", peek: "PR" };
const ICON: Record<SideView, string> = { inspect: "panel", artifact: "window", peek: "fork" };

export interface SidePanelHandle {
  /** The width splitter, to place just before the slot. */
  resizer: HTMLElement;
  /** The slot: the view strip over the views' hosts. */
  el: HTMLElement;
  state(): SideState;
  set(next: SideState): void;
  /** Re-render the strip (labels, and whether the slot shows at all). */
  render(opts: { visible: boolean; peekLabel: string | null; badges?: Partial<Record<SideView, string>> }): void;
}

export function mountSidePanel(
  hosts: Record<SideView, HTMLElement>,
  deps: {
    /** A strip button was pressed. */
    onPick(view: SideView): void;
    /** The strip's close button. */
    onClose(): void;
    /** The width changed → the terminal column resized; re-fit. */
    onResize(): void;
  },
): SidePanelHandle {
  const resizer = el("div", "drawer-resizer side-resizer");
  resizer.title = "drag to resize the side panel";
  const root = el("div", "side-panel");
  const strip = el("div", "side-strip");
  const body = el("div", "side-body");
  body.append(hosts.inspect, hosts.artifact, hosts.peek);
  root.append(strip, body);

  let state = loadSideState((k) => localStorage.getItem(k));
  let width = loadSideWidth((k) => localStorage.getItem(k), state.view);
  const applyWidth = () => root.style.setProperty("--side-w", `${width}px`);
  applyWidth();
  makeDragHandle(
    resizer,
    "drawer-resizer--dragging",
    "col-resize",
    (e) => {
      width = sideWidthFromPointer(e.clientX, root.getBoundingClientRect().right);
      applyWidth();
    },
    () => {
      try {
        localStorage.setItem(LS_SIDE_W, String(width));
      } catch {
        // An unsaved width is no loss.
      }
      deps.onResize();
    },
  );
  const buttons = new Map<SideView, HTMLButtonElement>();
  for (const v of SIDE_VIEWS) {
    const b = el("button", "side-tab");
    b.type = "button";
    b.addEventListener("click", () => deps.onPick(v));
    buttons.set(v, b);
    strip.append(b);
  }
  const spacer = el("div", "side-strip-spacer");
  const close = el("button", "icon-btn side-close");
  close.title = "Close the side panel";
  close.append(icon("x", 13));
  close.addEventListener("click", () => deps.onClose());
  strip.append(spacer, close);

  return {
    resizer,
    el: root,
    state: () => state,
    set(next) {
      state = next;
      try {
        localStorage.setItem(LS_SIDE, JSON.stringify(state));
      } catch {
        // An unsaved panel choice is no loss.
      }
    },
    render({ visible, peekLabel, badges }) {
      root.style.display = visible ? "flex" : "none";
      resizer.style.display = visible ? "" : "none";
      for (const [v, b] of buttons) {
        const on = state.view === v;
        b.className = `side-tab${on ? " side-tab--on" : ""}`;
        b.setAttribute("aria-pressed", String(on));
        b.innerHTML = "";
        b.append(icon(ICON[v], 12));
        const label = el("span", "side-tab-label");
        label.textContent = v === "peek" && peekLabel ? peekLabel : LABEL[v];
        b.append(label);
        const badge = badges?.[v];
        if (badge) {
          const n = el("span", "side-tab-badge");
          n.textContent = badge;
          b.append(n);
        }
        b.title = v === "peek" ? "Pull request / ticket" : LABEL[v];
      }
    },
  };
}
