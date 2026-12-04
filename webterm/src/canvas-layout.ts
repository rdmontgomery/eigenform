/**
 * canvas-layout.ts — the tab canvas's geometry: where each overstory tab sits on the
 * plane, and the rule that ties the plane to the strip. The overstory's order is the
 * canvas projected onto its x axis: left to right, a tie going to the card higher up.
 *
 * The rule holds both ways. Dragging a card reorders the tabs (`projectOrder`); a tab
 * reordered in the strip, opened or closed moves the fewest cards it can on the canvas
 * (`reconcilePositions`): the cards whose order already agrees stay where they are, and
 * the rest slide sideways into place, keeping their row.
 *
 * No DOM — safe to test with `node --test`.
 */

export interface Pt {
  x: number;
  y: number;
}

/** Card size and spacing, in canvas units. */
export const CARD_W = 200;
export const CARD_H = 58;
export const STEP_X = CARD_W + 24;
export const STEP_Y = CARD_H + 22;

function before(a: Pt, b: Pt, ka: string, kb: string): number {
  return a.x - b.x || a.y - b.y || (ka < kb ? -1 : ka > kb ? 1 : 0);
}

/** Keys sorted by position: x, then y, then key, so the order is a function of the plane. */
export function projectOrder(keys: readonly string[], pos: Readonly<Record<string, Pt>>): string[] {
  return keys.filter((k) => pos[k]).sort((a, b) => before(pos[a]!, pos[b]!, a, b));
}

/** Indices of one longest strictly increasing subsequence of `xs`. */
function longestIncreasing(xs: readonly number[]): number[] {
  const tails: number[] = [];
  const prev = new Array<number>(xs.length).fill(-1);
  xs.forEach((v, i) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[tails[mid]!]! < v) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1]!;
    tails[lo] = i;
  });
  const out: number[] = [];
  for (let i = tails.length ? tails[tails.length - 1]! : -1; i >= 0; i = prev[i]!) out.push(i);
  return out.reverse();
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((k, i) => k === b[i]);

/**
 * Positions for exactly the keys of `order` whose x projection is `order`. Cards that
 * already sit in agreeing order keep their spot; each one out of place, and each card
 * new to the canvas, is spaced evenly between the anchors on either side of it in
 * `order`. A moved card keeps its row; a new one goes a row below its left neighbour.
 */
export function reconcilePositions(
  order: readonly string[],
  saved: Readonly<Record<string, Pt>>,
): Record<string, Pt> {
  const out: Record<string, Pt> = {};
  if (order.length === 0) return out;
  const placed = order.filter((k) => saved[k]);
  if (same(projectOrder(placed, saved), placed)) {
    for (const k of placed) out[k] = { ...saved[k]! };
  } else {
    const rank = new Map(projectOrder(placed, saved).map((k, i) => [k, i] as const));
    for (const i of longestIncreasing(placed.map((k) => rank.get(k)!))) {
      out[placed[i]!] = { ...saved[placed[i]!]! };
    }
  }

  // Fill each run of unanchored keys between two anchors.
  let i = 0;
  while (i < order.length) {
    if (out[order[i]!]) {
      i++;
      continue;
    }
    let j = i;
    while (j < order.length && !out[order[j]!]) j++;
    const left = i > 0 ? out[order[i - 1]!]! : null;
    const right = j < order.length ? out[order[j]!]! : null;
    const n = j - i;
    for (let m = 0; m < n; m++) {
      const k = order[i + m]!;
      const x = left && right
        ? left.x + ((right.x - left.x) * (m + 1)) / (n + 1)
        : left
          ? left.x + STEP_X * (m + 1)
          : right
            ? right.x - STEP_X * (n - m)
            : STEP_X * m;
      const y = saved[k]?.y ?? (left ? left.y + STEP_Y : (right?.y ?? 0));
      out[k] = { x, y };
    }
    i = j;
  }

  // Equal x with rows the wrong way round can still disagree: then spread the x's.
  if (!same(projectOrder(order, out), order)) {
    const xs = order.map((k) => out[k]!.x).sort((a, b) => a - b);
    order.forEach((k, idx) => {
      const x = idx > 0 ? Math.max(xs[idx]!, out[order[idx - 1]!]!.x + 1) : xs[idx]!;
      out[k] = { x, y: out[k]!.y };
    });
  }
  return out;
}

/** Bounding box of the given positions (cards included), or null when empty. */
export function bounds(pos: Readonly<Record<string, Pt>>): { x0: number; y0: number; x1: number; y1: number } | null {
  const pts = Object.values(pos);
  if (pts.length === 0) return null;
  return {
    x0: Math.min(...pts.map((p) => p.x)),
    y0: Math.min(...pts.map((p) => p.y)),
    x1: Math.max(...pts.map((p) => p.x + CARD_W)),
    y1: Math.max(...pts.map((p) => p.y + CARD_H)),
  };
}

/** Gap between suggested groups, beyond the usual card spacing. */
export const GROUP_GAP = 56;

/**
 * Lay groups out as columns, left to right, each group's keys top to bottom, so the
 * projection reads group by group. Returns the positions and where each column's
 * heading goes.
 */
export function columnLayout(groups: readonly (readonly string[])[]): {
  pos: Record<string, Pt>;
  heads: Pt[];
} {
  const pos: Record<string, Pt> = {};
  const heads: Pt[] = [];
  groups.forEach((keys, g) => {
    const x = g * (STEP_X + GROUP_GAP);
    heads.push({ x, y: -34 });
    keys.forEach((k, i) => {
      pos[k] = { x, y: i * STEP_Y };
    });
  });
  return { pos, heads };
}
