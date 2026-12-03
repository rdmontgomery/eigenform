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
 *
 * Positions persist per session (its uuid, else the tab id), along with the view.
 */

import { el } from "./dom.ts";
import { icon } from "./icons.ts";
import {
  bounds,
  CARD_H,
  CARD_W,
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

interface Saved {
  pos: Record<string, Pt>;
  view?: { tx: number; ty: number; k: number };
}

function load(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(LS_CANVAS) ?? "{}") as Partial<Saved>;
    return { pos: v.pos && typeof v.pos === "object" ? v.pos : {}, view: v.view };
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
}): TabCanvas {
  const saved = load();
  /** Positions by key; keys not open now are kept, so a reopened session returns home. */
  const pos: Record<string, Pt> = saved.pos;
  let view = saved.view ?? { tx: 40, ty: 40, k: 1 };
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
  bar.append(hint, fitBtn, rowBtn, closeBtn);
  root.append(world, marquee, bar);

  const button = el("button", "icon-btn topbar-canvas-btn");
  button.title = "Tab canvas — arrange tabs in 2D; the strip follows left → right";
  button.append(icon("canvas", 15));
  button.addEventListener("click", () => (isOpen ? close() : open()));

  let cards: CanvasCard[] = [];
  const cardEls = new Map<string, HTMLElement>(); // key → element

  function save() {
    try {
      localStorage.setItem(LS_CANVAS, JSON.stringify({ pos, view }));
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

  function render() {
    world.replaceChildren();
    cardEls.clear();
    cards.forEach((c, i) => {
      const p = pos[c.key]!;
      const card = el("div", "tab-canvas-card");
      if (c.active) card.classList.add("tab-canvas-card--active");
      if (selected.has(c.key)) card.classList.add("tab-canvas-card--selected");
      card.dataset.key = c.key;
      card.style.setProperty("--tab-ink", c.ink);
      card.style.left = `${p.x}px`;
      card.style.top = `${p.y}px`;
      card.style.width = `${CARD_W}px`;
      card.style.height = `${CARD_H}px`;
      const n = el("span", "tab-canvas-n");
      n.textContent = String(i + 1);
      n.title = `Tab ${i + 1} in the strip`;
      const dot = el("span", c.dot);
      dot.title = c.dotTitle;
      const text = el("span", "tab-canvas-text");
      const label = el("span", "tab-canvas-label");
      label.textContent = c.label;
      text.append(label);
      if (c.sub) {
        const sub = el("span", "tab-canvas-sub");
        sub.textContent = c.sub;
        text.append(sub);
      }
      card.title = [c.label, c.sub].filter(Boolean).join("\n");
      card.append(n, dot, text);
      card.addEventListener("pointerdown", (e) => startCardDrag(e, c));
      card.addEventListener("dblclick", () => {
        close();
        deps.activate(c.id);
      });
      world.append(card);
      cardEls.set(c.key, card);
    });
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
    for (const c of cards) delete pos[c.key];
    reconcile();
    render();
    fit();
  });
  closeBtn.addEventListener("click", () => close());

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
