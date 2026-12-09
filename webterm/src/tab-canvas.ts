/**
 * tab-canvas.ts — the overstory as an infinite canvas. Every open tab is a card you
 * can place anywhere; the tab strip is the canvas read left to right (canvas-layout.ts),
 * so moving a card reorders the strip as you drag, and reordering the strip slides the
 * card into place here.
 *
 *   drag a card            move it (and the rest of the selection)
 *   ⇧-click / ⇧-drag empty add to the selection / box-select
 *   drag empty space       pan · wheel pans · ⌘/Ctrl+wheel or pinch zooms
 *   double-click a card    open that tab · Esc closes the canvas
 *   Suggest groups         a headless Claude groups the tabs into labelled columns,
 *                          steered by whatever you type (daemon: suggest.rs)
 *
 * Positions persist per session (its uuid, else the tab id), along with the view and
 * the group headings.
 */

import { el } from "./dom.ts";
import { icon } from "./icons.ts";
import {
  bounds,
  CARD_H,
  CARD_W,
  columnLayout,
  projectOrder,
  reconcilePositions,
  type Pt,
} from "./canvas-layout.ts";

const LS_CANVAS = "eigenform:term:tab-canvas:v1";
const GRID = 8;
const K_MIN = 0.2;
const K_MAX = 2;

/** What the canvas shows for one tab. */
export interface CanvasCard {
  id: string;
  /** Where its position is kept: the session uuid when it has one, else the tab id. */
  key: string;
  label: string;
  sub: string | null;
  /** CSS colour for the project ink. */
  ink: string;
  /** Classes for the status dot (status.ts dotClasses). */
  dot: string;
  dotTitle: string;
  active: boolean;
}

export interface TabCanvas {
  /** The overlay; mount over the terminal area. */
  el: HTMLElement;
  /** The topbar toggle. */
  button: HTMLElement;
  isOpen(): boolean;
  open(): void;
  close(): void;
  /** The tabs changed (opened, closed, reordered, status): re-render when open. */
  refresh(): void;
}

/** What the grouper is told about one tab (`POST /api/tabs/suggest`). */
export interface SuggestTab {
  id: string;
  title: string;
  cwd?: string;
  uuid?: string;
  state?: string;
  lastPrompt?: string;
  facets?: string[];
  kind?: string;
}

/** A group heading on the canvas: plain text at a point, from a suggestion. */
interface Heading extends Pt {
  text: string;
  why?: string;
}

/** One card's element and the parts render() updates in place. */
interface CardView {
  card: HTMLElement;
  n: HTMLElement;
  dot: HTMLElement;
  label: HTMLElement;
  sub: HTMLElement;
}

interface Suggestion {
  groups: { name: string; why?: string; ids: string[] }[];
  note: string;
}

interface Saved {
  pos: Record<string, Pt>;
  view?: { tx: number; ty: number; k: number };
  heads?: Heading[];
}

function load(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(LS_CANVAS) ?? "{}") as Partial<Saved>;
    return {
      pos: v.pos && typeof v.pos === "object" ? v.pos : {},
      view: v.view,
      heads: Array.isArray(v.heads) ? v.heads : [],
    };
  } catch {
    return { pos: {} };
  }
}

const snap = (v: number) => Math.round(v / GRID) * GRID;

export function mountTabCanvas(deps: {
  cards: () => CanvasCard[];
  /** The canvas's projection changed the order: apply it to the strip (tab ids). */
  setOrder: (ids: string[]) => void;
  activate: (id: string) => void;
  /** Canvas closed: hand focus back. */
  onClose: () => void;
  /** The open tabs as the grouper should see them, in strip order. */
  describe: () => SuggestTab[];
}): TabCanvas {
  const saved = load();
  /** Positions by key; keys not open now are kept, so a reopened session returns home. */
  const pos: Record<string, Pt> = saved.pos;
  let view = saved.view ?? { tx: 40, ty: 40, k: 1 };
  let heads: Heading[] = saved.heads ?? [];
  let isOpen = false;
  let fitted = !!saved.view;
  const selected = new Set<string>(); // keys

  const root = el("div", "tab-canvas");
  root.hidden = true;
  root.tabIndex = -1;
  const world = el("div", "tab-canvas-world");
  const marquee = el("div", "tab-canvas-marquee");
  marquee.hidden = true;
  const bar = el("div", "tab-canvas-bar");
  const hint = el("span", "tab-canvas-hint");
  hint.textContent = "Tabs follow the canvas left → right · drag cards · ⇧ to multi-select · double-click opens";
  const fitBtn = el("button", "tab-canvas-btn");
  fitBtn.textContent = "Fit";
  fitBtn.title = "Fit every card in view";
  const rowBtn = el("button", "tab-canvas-btn");
  rowBtn.textContent = "Line up";
  rowBtn.title = "Put every card back in one row, in tab order";
  const closeBtn = el("button", "icon-btn tab-canvas-close");
  closeBtn.title = "Close canvas (Esc)";
  closeBtn.append(icon("x", 14));
  const suggestBtn = el("button", "tab-canvas-btn tab-canvas-btn--suggest tab-canvas-suggest");
  suggestBtn.textContent = "Suggest groups";
  suggestBtn.title = "Ask Claude to group the tabs; type to steer it";
  bar.append(hint, suggestBtn, fitBtn, rowBtn, closeBtn);

  // The guidance box: what to tell the grouper, its progress, and the undo.
  const ask = el("form", "tab-canvas-ask");
  ask.hidden = true;
  const askInput = el("input", "tab-canvas-ask-input");
  askInput.placeholder =
    "Steer it (optional): focus on app today, then the rest by how many dirs they share…";
  askInput.spellcheck = false;
  const askGo = el("button", "tab-canvas-btn tab-canvas-btn--suggest");
  askGo.type = "submit";
  askGo.textContent = "Group";
  const askStatus = el("div", "tab-canvas-ask-status");
  const undoBtn = el("button", "tab-canvas-btn");
  undoBtn.type = "button";
  undoBtn.textContent = "Undo";
  undoBtn.hidden = true;
  const askRow = el("div", "tab-canvas-ask-row");
  askRow.append(askInput, askGo);
  const statusRow = el("div", "tab-canvas-ask-row");
  statusRow.append(askStatus, undoBtn);
  ask.append(askRow, statusRow);
  root.append(world, marquee, ask, bar);

  const button = el("button", "icon-btn topbar-canvas-btn");
  button.title = "Tab canvas — arrange tabs in 2D; the strip follows left → right";
  button.append(icon("canvas", 15));
  button.addEventListener("click", () => (isOpen ? close() : open()));

  let cards: CanvasCard[] = [];
  const cardEls = new Map<string, HTMLElement>(); // key → element
  const cardViews = new Map<string, CardView>();

  function save() {
    try {
      localStorage.setItem(LS_CANVAS, JSON.stringify({ pos, view, heads }));
    } catch {
      // A layout that doesn't persist is no loss.
    }
  }

  function applyView() {
    world.style.transform = `translate(${view.tx}px, ${view.ty}px) scale(${view.k})`;
    const g = 24 * view.k;
    root.style.backgroundSize = `${g}px ${g}px`;
    root.style.backgroundPosition = `${view.tx}px ${view.ty}px`;
  }

  /** Bring the positions of the open tabs into line with the strip's order. */
  function reconcile() {
    cards = deps.cards();
    const keys = cards.map((c) => c.key);
    const next = reconcilePositions(keys, pos);
    let changed = false;
    for (const k of keys) {
      const p = next[k]!;
      if (!pos[k] || pos[k]!.x !== p.x || pos[k]!.y !== p.y) changed = true;
      pos[k] = p;
    }
    for (const k of [...selected]) if (!keys.includes(k)) selected.delete(k);
    // Closed sessions keep their spot for a while; past a few hundred, forget them.
    const all = Object.keys(pos);
    if (all.length > 300) for (const k of all) if (!keys.includes(k)) delete pos[k];
    if (changed) save();
  }

  function openKeys(): Record<string, Pt> {
    return Object.fromEntries(cards.map((c) => [c.key, pos[c.key]!]));
  }

  function fit() {
    const b = bounds(openKeys());
    const r = root.getBoundingClientRect();
    if (!b || r.width === 0) return;
    const pad = 60;
    const k = Math.max(K_MIN, Math.min(1.2, (r.width - 2 * pad) / (b.x1 - b.x0), (r.height - 2 * pad - 40) / (b.y1 - b.y0)));
    view = {
      k,
      tx: (r.width - (b.x1 - b.x0) * k) / 2 - b.x0 * k,
      ty: (r.height - (b.y1 - b.y0) * k) / 2 - b.y0 * k,
    };
    applyView();
    save();
  }

  /**
   * Draw the cards, reusing each one's element by key. The strip re-renders on every
   * roster poll (3s) and calls refresh(); rebuilding the cards then would swap the
   * node under the pointer, so a double-click that straddles a poll would land on
   * two different elements and open nothing.
   */
  function render() {
    for (const h of world.querySelectorAll(".tab-canvas-head")) h.remove();
    const heading = heads.map((h) => {
      const head = el("div", "tab-canvas-head");
      head.textContent = h.text;
      if (h.why) head.title = h.why;
      head.style.left = `${h.x}px`;
      head.style.top = `${h.y}px`;
      head.style.width = `${CARD_W}px`;
      return head;
    });
    world.prepend(...heading);

    const keys = new Set(cards.map((c) => c.key));
    for (const [k, v] of cardViews) {
      if (keys.has(k)) continue;
      v.card.remove();
      cardViews.delete(k);
      cardEls.delete(k);
    }
    let prev: Element | null = heading[heading.length - 1] ?? null;
    cards.forEach((c, i) => {
      const v = cardViews.get(c.key) ?? makeCard(c.key);
      const p = pos[c.key]!;
      v.card.classList.toggle("tab-canvas-card--active", c.active);
      v.card.classList.toggle("tab-canvas-card--selected", selected.has(c.key));
      v.card.style.setProperty("--tab-ink", c.ink);
      v.card.style.left = `${p.x}px`;
      v.card.style.top = `${p.y}px`;
      v.card.title = [c.label, c.sub].filter(Boolean).join("\n");
      v.n.textContent = String(i + 1);
      v.n.title = `Tab ${i + 1} in the strip`;
      v.dot.className = c.dot;
      v.dot.title = c.dotTitle;
      v.label.textContent = c.label;
      v.sub.textContent = c.sub ?? "";
      v.sub.hidden = !c.sub;
      // Keep the DOM in strip order (it sets which card paints on top), moving a card
      // only when it is out of place.
      const want = prev ? prev.nextElementSibling : world.firstElementChild;
      if (want !== v.card) prev ? prev.after(v.card) : world.prepend(v.card);
      prev = v.card;
    });
  }

  function makeCard(key: string): CardView {
    const card = el("div", "tab-canvas-card");
    card.dataset.key = key;
    card.style.width = `${CARD_W}px`;
    card.style.height = `${CARD_H}px`;
    const n = el("span", "tab-canvas-n");
    const dot = el("span");
    const text = el("span", "tab-canvas-text");
    const label = el("span", "tab-canvas-label");
    const sub = el("span", "tab-canvas-sub");
    text.append(label, sub);
    card.append(n, dot, text);
    const current = () => cards.find((c) => c.key === key);
    card.addEventListener("pointerdown", (e) => {
      const c = current();
      if (c) startCardDrag(e, c);
    });
    card.addEventListener("dblclick", () => {
      const c = current();
      if (!c) return;
      close();
      deps.activate(c.id);
    });
    const v = { card, n, dot, label, sub };
    cardViews.set(key, v);
    cardEls.set(key, card);
    return v;
  }

  function refresh() {
    if (!isOpen) return;
    reconcile();
    render();
  }

  function toWorld(e: { clientX: number; clientY: number }): Pt {
    const r = root.getBoundingClientRect();
    return { x: (e.clientX - r.left - view.tx) / view.k, y: (e.clientY - r.top - view.ty) / view.k };
  }

  /** Push the canvas's order to the strip when it differs. */
  function pushOrder() {
    const order = projectOrder(cards.map((c) => c.key), pos);
    if (order.every((k, i) => k === cards[i]?.key)) return;
    const idOf = new Map(cards.map((c) => [c.key, c.id] as const));
    deps.setOrder(order.map((k) => idOf.get(k)!));
    // The strip re-rendered and called refresh(); the cards now carry the new order.
  }

  function startCardDrag(e: PointerEvent, c: CanvasCard) {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (e.shiftKey) {
      if (selected.has(c.key)) selected.delete(c.key);
      else selected.add(c.key);
      render();
      return;
    }
    if (!selected.has(c.key)) {
      selected.clear();
      selected.add(c.key);
    }
    for (const [k, elm] of cardEls) elm.classList.toggle("tab-canvas-card--selected", selected.has(k));
    const start = toWorld(e);
    const from = new Map([...selected].map((k) => [k, { ...pos[k]! }] as const));
    let moved = false;
    const move = (ev: PointerEvent) => {
      const w = toWorld(ev);
      const dx = w.x - start.x;
      const dy = w.y - start.y;
      if (!moved && Math.hypot(dx, dy) * view.k < 3) return;
      if (!moved) {
        // Capture only once it is a drag: a captured pointer's clicks land on the
        // canvas, and the card would never see its double-click.
        root.setPointerCapture(ev.pointerId);
        root.classList.add("tab-canvas--dragging");
      }
      moved = true;
      for (const [k, p] of from) {
        pos[k] = { x: snap(p.x + dx), y: snap(p.y + dy) };
        const elm = cardEls.get(k);
        if (elm) {
          elm.style.left = `${pos[k]!.x}px`;
          elm.style.top = `${pos[k]!.y}px`;
        }
      }
      pushOrder();
    };
    const up = () => {
      root.removeEventListener("pointermove", move);
      root.removeEventListener("pointerup", up);
      root.removeEventListener("pointercancel", up);
      root.classList.remove("tab-canvas--dragging");
      if (moved) save();
    };
    root.addEventListener("pointermove", move);
    root.addEventListener("pointerup", up);
    root.addEventListener("pointercancel", up);
  }

  // Empty space: pan, or ⇧-drag a selection box.
  root.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target !== root && e.target !== world) return;
    root.focus({ preventScroll: true });
    root.setPointerCapture(e.pointerId);
    const r = root.getBoundingClientRect();
    if (e.shiftKey) {
      const a = toWorld(e);
      const base = new Set(selected);
      marquee.hidden = false;
      const move = (ev: PointerEvent) => {
        const b = toWorld(ev);
        const x0 = Math.min(a.x, b.x);
        const x1 = Math.max(a.x, b.x);
        const y0 = Math.min(a.y, b.y);
        const y1 = Math.max(a.y, b.y);
        Object.assign(marquee.style, {
          left: `${x0 * view.k + view.tx}px`,
          top: `${y0 * view.k + view.ty}px`,
          width: `${(x1 - x0) * view.k}px`,
          height: `${(y1 - y0) * view.k}px`,
        });
        selected.clear();
        for (const k of base) selected.add(k);
        for (const c of cards) {
          const p = pos[c.key]!;
          if (p.x < x1 && p.x + CARD_W > x0 && p.y < y1 && p.y + CARD_H > y0) selected.add(c.key);
        }
        for (const [k, elm] of cardEls) elm.classList.toggle("tab-canvas-card--selected", selected.has(k));
      };
      const up = () => {
        marquee.hidden = true;
        root.removeEventListener("pointermove", move);
        root.removeEventListener("pointerup", up);
      };
      root.addEventListener("pointermove", move);
      root.addEventListener("pointerup", up);
      return;
    }
    const sx = e.clientX - r.left - view.tx;
    const sy = e.clientY - r.top - view.ty;
    let moved = false;
    root.classList.add("tab-canvas--panning");
    const move = (ev: PointerEvent) => {
      view.tx = ev.clientX - r.left - sx;
      view.ty = ev.clientY - r.top - sy;
      moved = true;
      applyView();
    };
    const up = () => {
      root.classList.remove("tab-canvas--panning");
      root.removeEventListener("pointermove", move);
      root.removeEventListener("pointerup", up);
      if (moved) save();
      else if (selected.size) {
        selected.clear();
        render();
      }
    };
    root.addEventListener("pointermove", move);
    root.addEventListener("pointerup", up);
  });

  root.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const r = root.getBoundingClientRect();
        const mx = e.clientX - r.left;
        const my = e.clientY - r.top;
        const k = Math.max(K_MIN, Math.min(K_MAX, view.k * Math.exp(-e.deltaY * 0.01)));
        view.tx = mx - ((mx - view.tx) * k) / view.k;
        view.ty = my - ((my - view.ty) * k) / view.k;
        view.k = k;
      } else {
        view.tx -= e.deltaX;
        view.ty -= e.deltaY;
      }
      applyView();
      saveSoon();
    },
    { passive: false },
  );
  let saveTimer: number | null = null;
  function saveSoon() {
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      save();
    }, 300);
  }

  root.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      if (selected.size) {
        selected.clear();
        render();
      } else close();
    } else if ((e.metaKey || e.ctrlKey) && e.key === "a") {
      e.preventDefault();
      for (const c of cards) selected.add(c.key);
      render();
    }
  });

  fitBtn.addEventListener("click", fit);
  rowBtn.addEventListener("click", () => {
    heads = [];
    for (const c of cards) delete pos[c.key];
    reconcile();
    render();
    fit();
  });
  closeBtn.addEventListener("click", () => close());

  // ── Suggest groups ───────────────────────────────────────────────────────
  let asking = false;
  let undo: { pos: Record<string, Pt>; heads: Heading[]; order: string[] } | null = null;

  function setStatus(text: string, kind: "" | "busy" | "error" = "") {
    askStatus.textContent = text;
    askStatus.className = `tab-canvas-ask-status${kind ? ` tab-canvas-ask-status--${kind}` : ""}`;
  }

  function toggleAsk(show: boolean) {
    ask.hidden = !show;
    suggestBtn.classList.toggle("tab-canvas-btn--on", show);
    if (show) askInput.focus();
    else root.focus({ preventScroll: true });
  }

  suggestBtn.addEventListener("click", () => toggleAsk(ask.hidden === true));
  // Typing belongs to the box: keep Esc and ⌘A off the canvas's shortcuts.
  askInput.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") toggleAsk(false);
  });

  /** Lay the suggestion out as columns; false when none of its tabs is open any more. */
  function apply(s: Suggestion): boolean {
    const where = new Map(cards.map((c) => [c.id, c.key] as const));
    const groups = s.groups
      .map((g) => ({ ...g, members: g.ids.flatMap((id) => where.get(id) ?? []) }))
      .filter((g) => g.members.length > 0);
    if (groups.length === 0) return false;
    undo = { pos: { ...pos }, heads, order: cards.map((c) => c.id) };
    const layout = columnLayout(groups.map((g) => g.members));
    Object.assign(pos, layout.pos);
    heads = groups.map((g, i) => ({ ...layout.heads[i]!, text: g.name, ...(g.why ? { why: g.why } : {}) }));
    selected.clear();
    save();
    pushOrder();
    reconcile();
    render();
    fit();
    return true;
  }

  ask.addEventListener("submit", (e) => {
    e.preventDefault();
    if (asking) return;
    const tabs = deps.describe();
    if (tabs.length === 0) return;
    asking = true;
    askGo.disabled = true;
    undoBtn.hidden = true;
    setStatus(`Asking Claude to group ${tabs.length} tabs…`, "busy");
    void fetch("/api/tabs/suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tabs, guidance: askInput.value.trim() }),
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as Suggestion & { error?: string };
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        if (!isOpen) open();
        if (!apply(body)) throw new Error("the tabs changed while Claude was thinking; try again");
        setStatus(body.note || `${body.groups.length} groups; the tabs follow them left to right.`);
        undoBtn.hidden = false;
      })
      .catch((err: unknown) => setStatus(err instanceof Error ? err.message : String(err), "error"))
      .finally(() => {
        asking = false;
        askGo.disabled = false;
      });
  });

  undoBtn.addEventListener("click", () => {
    if (!undo) return;
    for (const k of Object.keys(pos)) delete pos[k];
    Object.assign(pos, undo.pos);
    heads = undo.heads;
    deps.setOrder(undo.order);
    undo = null;
    undoBtn.hidden = true;
    setStatus("Put back the way it was.");
    save();
    reconcile();
    render();
  });

  function open() {
    if (isOpen) return;
    isOpen = true;
    root.hidden = false;
    button.classList.add("icon-btn--active");
    reconcile();
    render();
    applyView();
    if (!fitted) {
      fitted = true;
      requestAnimationFrame(fit);
    }
    root.focus({ preventScroll: true });
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    root.hidden = true;
    button.classList.remove("icon-btn--active");
    selected.clear();
    deps.onClose();
  }

  return { el: root, button, isOpen: () => isOpen, open, close, refresh };
}
