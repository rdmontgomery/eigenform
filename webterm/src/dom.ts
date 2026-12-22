// Shared DOM construction helper — the one `el` every view module uses.

/** Create an element, optionally with a class string. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

/**
 * Make `parent`'s element children exactly `want`, in order, touching only what is
 * out of place: unwanted children are removed first, so the rest keep their order and
 * only a newcomer or a reordered node is inserted. A node that stays put is never
 * detached, so a click or a hover on it survives a re-render.
 */
export function syncChildren(parent: Element, want: readonly Element[]): void {
  const keep = new Set(want);
  for (const c of [...parent.children]) if (!keep.has(c)) c.remove();
  // A cursor, not `parent.children[i]`: indexing the live collection after each
  // insert recounts it, which made attaching thousands of rows quadratic.
  let at = parent.firstElementChild;
  for (const node of want) {
    if (node === at) at = at.nextElementSibling;
    else parent.insertBefore(node, at);
  }
}

/**
 * Elements kept by key across renders and rebuilt only when their signature (what
 * they show, as a string) changes. A view that polls renders through this so an
 * unchanged item keeps its node: clicks, hovers, scroll and selection survive.
 * Call `sweep()` after a render to forget the keys it didn't ask for.
 */
export class KeyedEls<E extends Element = HTMLElement> {
  private els = new Map<string, { sig: string; el: E }>();
  private used = new Set<string>();

  get(key: string, sig: string, build: () => E): E {
    this.used.add(key);
    const had = this.els.get(key);
    if (had && had.sig === sig) return had.el;
    const el = build();
    this.els.set(key, { sig, el });
    return el;
  }

  /** Forget the elements not asked for since the last sweep, except those `keep` holds on to. */
  sweep(keep?: (key: string) => boolean): void {
    for (const k of this.els.keys()) if (!this.used.has(k) && !keep?.(k)) this.els.delete(k);
    this.used.clear();
  }

  /** Forget every element: the next render builds all of them anew. */
  clear(): void {
    this.els.clear();
    this.used.clear();
  }
}

/** Set text, title or class only when it differs (an equal write still restyles). */
export function setText(e: HTMLElement, s: string): void {
  if (e.textContent !== s) e.textContent = s;
}
export function setTitle(e: HTMLElement, s: string): void {
  if (e.title !== s) e.title = s;
}
export function setClass(e: Element, s: string): void {
  if (e.className !== s) e.className = s;
}

/**
 * Make `handle` a drag splitter: `onMove` per mousemove while dragging, `onEnd` on
 * release. While dragging, the body carries `is-dragging` so CSS can stop iframes
 * (the artifact pane) from swallowing mousemove.
 */
export function makeDragHandle(
  handle: HTMLElement,
  cls: string,
  cursor: string,
  onMove: (e: MouseEvent) => void,
  onEnd: () => void,
): void {
  let dragging = false;
  handle.addEventListener("mousedown", (e) => {
    dragging = true;
    e.preventDefault();
    handle.classList.add(cls);
    document.body.classList.add("is-dragging");
    document.body.style.cursor = cursor;
    document.body.style.userSelect = "none";
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    onMove(e);
  });
  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove(cls);
    document.body.classList.remove("is-dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    onEnd();
  });
}
