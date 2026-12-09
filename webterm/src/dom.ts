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
  want.forEach((node, i) => {
    const at = parent.children[i] ?? null;
    if (at !== node) parent.insertBefore(node, at);
  });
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
