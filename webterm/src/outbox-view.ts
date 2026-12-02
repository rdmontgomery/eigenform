// The outbox gate's view in the artifact pane: a session's submitted outbox, waiting
// on the operator. The brief (agent-written HTML) loads in an opaque-origin sandbox,
// like any artifact; everything that will be sent renders as text. Approve stays off
// until "What will be sent" has been opened, so the payload is read before it goes.

import { el } from "./dom.ts";
import { outboxFileUrl, readableFile, readableInput } from "./outbox.ts";
import type { Outbox } from "./outbox.ts";

export type OutboxDecision = "approve" | "send_back" | "discard";

export interface OutboxViewHandle {
  readonly id: string;
  close(): void;
}

export function mountOutboxView(
  host: HTMLElement,
  outbox: Outbox,
  decide: (kind: OutboxDecision, message: string) => Promise<string | null>,
): OutboxViewHandle {
  const root = el("div", "outbox-view");

  const tabs = el("div", "outbox-tabs");
  const briefTab = el("button", "outbox-tab");
  briefTab.textContent = "Brief";
  const sendTab = el("button", "outbox-tab");
  sendTab.textContent = `What will be sent (${outbox.items.length})`;
  tabs.append(briefTab, sendTab);

  const body = el("div", "outbox-body");
  const frame = el("iframe", "artifact-frame outbox-brief");
  // Opaque origin: the brief can run its own scripts but never reach the daemon.
  frame.setAttribute("sandbox", "allow-scripts allow-popups");
  frame.setAttribute("referrerpolicy", "no-referrer");
  const sendList = el("div", "outbox-items");
  body.append(frame, sendList);

  for (const item of outbox.items) {
    const card = el("div", "outbox-item");
    const head = el("div", "outbox-item-head");
    const label = el("span", "outbox-item-label");
    label.textContent = item.label;
    const tool = el("span", "outbox-item-tool");
    tool.textContent = item.tool;
    head.append(label, tool);
    const input = el("pre", "outbox-pre");
    input.textContent = readableInput(item.input);
    card.append(head, input);
    for (const name of item.files) {
      const fileHead = el("div", "outbox-file-name");
      fileHead.textContent = name;
      const pre = el("pre", "outbox-pre");
      pre.textContent = "loading…";
      card.append(fileHead, pre);
      void fetch(outboxFileUrl(outbox, name))
        .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((t) => (pre.textContent = readableFile(name, t)))
        .catch((e) => (pre.textContent = `couldn't load: ${String(e)}`));
    }
    sendList.append(card);
  }

  const foot = el("div", "outbox-foot");
  const note = el("textarea", "ann-input outbox-note");
  note.placeholder = "Note for send back: what to change, and why";
  const actions = el("div", "outbox-actions");
  const approve = el("button", "ann-btn ann-btn--primary");
  approve.textContent = "Approve and send";
  const sendBack = el("button", "ann-btn");
  sendBack.textContent = "Send back";
  const discard = el("button", "ann-btn");
  discard.textContent = "Discard";
  const status = el("span", "outbox-status");
  actions.append(approve, sendBack, discard, status);
  foot.append(note, actions);

  root.append(tabs, body, foot);
  host.append(root);

  let readPayload = false;
  let busy = false;
  function show(which: "brief" | "send") {
    if (which === "send") readPayload = true;
    briefTab.classList.toggle("outbox-tab--on", which === "brief");
    sendTab.classList.toggle("outbox-tab--on", which === "send");
    frame.style.display = which === "brief" ? "" : "none";
    sendList.style.display = which === "send" ? "" : "none";
    syncButtons();
  }
  function syncButtons() {
    approve.disabled = busy || !readPayload;
    approve.title = readPayload ? "" : "Read what will be sent first";
    sendBack.disabled = busy || note.value.trim() === "";
    discard.disabled = busy;
  }

  async function act(kind: OutboxDecision) {
    busy = true;
    status.textContent = "";
    syncButtons();
    const err = await decide(kind, note.value);
    busy = false;
    if (err) status.textContent = err;
    syncButtons();
  }

  if (outbox.brief) {
    frame.src = outboxFileUrl(outbox, outbox.brief);
    briefTab.addEventListener("click", () => show("brief"));
    show("brief");
  } else {
    briefTab.style.display = "none";
    show("send");
  }
  sendTab.addEventListener("click", () => show("send"));
  note.addEventListener("input", syncButtons);
  approve.addEventListener("click", () => void act("approve"));
  sendBack.addEventListener("click", () => void act("send_back"));
  discard.addEventListener("click", () => void act("discard"));

  return {
    id: outbox.id,
    close() {
      root.remove();
    },
  };
}
