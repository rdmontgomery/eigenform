// The artifact pane's dock — a GLOBAL toggle (top bar) that follows the active tab,
// sitting between the terminal stack and the inspect dock. It hosts the artifact pane
// (artifacts.ts): what the session made, sandboxed, plus annotate and the plan gate's
// reviews and the outbox gate's outboxes. Open state persists across reloads; the
// width is the side panel's (side-panel.ts).
//
// Plan reviews and pending outboxes: one for the active session opens the pane, once per review —
// whether the review or the tab arrived first — so closing it mid-review sticks.

import { el } from "./dom.ts";
import { mountArtifactPane } from "./artifacts.ts";
import type { ArtifactPaneHandle, PlanReview } from "./artifacts.ts";
import { pendingOutboxes } from "./outbox.ts";
import type { Outbox } from "./outbox.ts";
import type { TabDescriptor } from "./shell-helpers.ts";

const LS_ARTIFACT = "eigenform:term:artifact:v1"; // "1" = artifact pane open


export interface ArtifactDockHandle {
  /** The pane host, one of the side panel's views. */
  el: HTMLElement;
  isOpen(): boolean;
  /** Persist the open state. The caller re-syncs (and re-fits) afterwards. */
  setOpen(open: boolean): void;
  /** Reconcile against (open, the active tab). */
  sync(active: TabDescriptor | null, hasTabs: boolean): void;
  /**
   * New plan-review list. Returns true when it opened the pane for the active
   * session's review (the caller then re-syncs and re-fits).
   */
  setReviews(reviews: PlanReview[], activeUuid: string | null): boolean;
  /** Reviews as last set (for the rail's "plan review" chip). */
  reviews(): PlanReview[];
  /** New outbox list. Like setReviews: true when it opened the pane for the active session. */
  setOutboxes(outboxes: Outbox[], activeUuid: string | null): boolean;
  /** Outboxes waiting on the operator, as last set. */
  pendingOutboxes(): Outbox[];
}

export function mountArtifactDock(deps: {
  /** Type text into the active tab's terminal input, unsent. False without a live pty. */
  stage: (text: string) => boolean;
}): ArtifactDockHandle {
  const host = el("div", "artifact-host");

  let open = localStorage.getItem(LS_ARTIFACT) === "1";
  let pane: ArtifactPaneHandle | null = null;
  let reviews: PlanReview[] = [];
  let outboxes: Outbox[] = [];
  const autoOpened = new Set<string>();


  function setOpen(next: boolean) {
    open = next;
    localStorage.setItem(LS_ARTIFACT, next ? "1" : "0");
  }

  /** Open (state only) when the active session has a review that hasn't opened it yet. */
  function autoOpen(activeUuid: string | null): boolean {
    const waiting = [
      ...reviews.map((r) => ({ id: r.id, sessionId: r.sessionId })),
      ...pendingOutboxes(outboxes).map((o) => ({ id: o.id, sessionId: o.sessionId })),
    ];
    const review = waiting.find((r) => r.sessionId === activeUuid && !autoOpened.has(r.id));
    if (!review) return false;
    autoOpened.add(review.id);
    if (open) return false;
    setOpen(true);
    return true;
  }

  function sync(active: TabDescriptor | null, hasTabs: boolean) {
    autoOpen(active?.uuid ?? null);
    const shown = open && hasTabs;
    host.style.display = shown ? "flex" : "none";
    if (!shown) {
      pane?.close();
      pane = null;
      return;
    }
    pane ??= mountArtifactPane(host, { stage: deps.stage });
    pane.setSession(active?.uuid ?? null);
    pane.setReviews(reviews);
    pane.setOutboxes(outboxes);
  }

  return {
    el: host,
    isOpen: () => open,
    setOpen,
    sync,
    setReviews(next, activeUuid) {
      reviews = next;
      const opened = autoOpen(activeUuid);
      pane?.setReviews(reviews);
      return opened;
    },
    reviews: () => reviews,
    setOutboxes(next, activeUuid) {
      outboxes = next;
      const opened = autoOpen(activeUuid);
      pane?.setOutboxes(outboxes);
      return opened;
    },
    pendingOutboxes: () => pendingOutboxes(outboxes),
  };
}
