/**
 * tab-order-ui.ts — the overstory's sort menu. Each choice reorders the tabs once;
 * nothing keeps them sorted afterwards, so a drag still moves a tab where you put it.
 * Below the choices, a standing toggle: wrap the tabs into rows once they don't fit.
 */

import { el } from "./dom.ts";
import { closeSnoozePopover, openPopover } from "./snooze-ui.ts";

export type TabOrder = "recent" | "stale" | "directory";

const CHOICES: { order: TabOrder; label: string; hint: string }[] = [
  { order: "recent", label: "Last messaged", hint: "newest first" },
  { order: "stale", label: "Last messaged", hint: "oldest first" },
  { order: "directory", label: "Group by directory", hint: "src/<repo> together" },
];

export function openTabOrderMenu(
  anchor: HTMLElement,
  onPick: (order: TabOrder) => void,
  rows: { on: boolean; toggle: () => void },
): void {
  const pop = openPopover(anchor, "tab-order-menu");
  if (!pop) return;
  const head = el("div", "snooze-head");
  head.textContent = "Reorder tabs once";
  pop.append(head);
  for (const c of CHOICES) {
    const b = el("button", "snooze-opt");
    const name = el("span");
    name.textContent = c.label;
    const hint = el("span", "snooze-opt-when");
    hint.textContent = c.hint;
    b.append(name, hint);
    b.addEventListener("click", () => {
      closeSnoozePopover();
      onPick(c.order);
    });
    pop.append(b);
  }
  const layout = el("div", "snooze-head tab-order-layout-head");
  layout.textContent = "Layout";
  const wrap = el("button", "snooze-opt tab-order-rows");
  wrap.setAttribute("aria-pressed", String(rows.on));
  const name = el("span");
  name.textContent = "Wrap into rows";
  const hint = el("span", "snooze-opt-when");
  hint.textContent = rows.on ? "on · when they don't fit" : "off · one scrolling row";
  wrap.append(name, hint);
  wrap.addEventListener("click", () => {
    closeSnoozePopover();
    rows.toggle();
  });
  pop.append(layout, wrap);
}
