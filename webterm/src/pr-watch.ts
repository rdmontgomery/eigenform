// The approval watcher: tells you when a PR one of your open sessions worked on gets
// approved, so you stop checking. Opt-in (it makes the daemon call GitHub through
// your `gh` login in the background); the switch lives in the PR panel's header.
//
// Which PRs: the `pr:` facets of the sessions in the overstory (the daemon already
// extracts them from transcripts for search; see facets.ts). Every few minutes the
// watcher asks GET /api/peek/pr?light=1 about each. A PR that turns approved while
// open becomes "fresh": its session's tab and the PR button get a ✓ until you open
// it in the panel. The first read of a PR only learns its state; it never alerts.
// The PR panel's own reads feed the same memory (note()).

import { isApproved, type PrStatus } from "./peek.ts";

const LS_WATCH = "eigenform:term:pr-watch:v1";
export const WATCH_POLL_MS = 3 * 60_000;
/** At most this many PRs per round: one `gh` call each. */
export const WATCH_MAX = 15;

interface Saved {
  enabled: boolean;
  /** url → was it approved (and open) at the last read. */
  seen: Record<string, boolean>;
  /** Approved since you last looked: url → title. */
  fresh: Record<string, string>;
}

export interface Storage {
  get(): string | null;
  set(v: string): void;
}

export interface PrWatchHandle {
  enabled(): boolean;
  setEnabled(on: boolean): void;
  /** A PR's status was read, by the watcher or the panel. */
  note(url: string, status: PrStatus): void;
  /** You opened it: no longer fresh. */
  ack(url: string): void;
  isFresh(url: string): boolean;
  /** Approved (and open) at the last read, by the watcher or the panel. */
  approved(url: string): boolean;
  /** The PR button's badge (`✓2`), undefined when nothing's fresh. */
  badge(): string | undefined;
  badgeTitle(): string;
  /** One round over these PRs (deduped, capped). No-op while disabled. */
  poll(urls: string[]): Promise<void>;
}

function load(storage: Storage): Saved {
  try {
    const v = JSON.parse(storage.get() ?? "{}") as Partial<Saved>;
    return {
      enabled: v.enabled === true,
      seen: v.seen && typeof v.seen === "object" ? v.seen : {},
      fresh: v.fresh && typeof v.fresh === "object" ? v.fresh : {},
    };
  } catch {
    return { enabled: false, seen: {}, fresh: {} };
  }
}

export function createPrWatch(deps: {
  storage?: Storage;
  fetchStatus?: (url: string) => Promise<PrStatus | null>;
  /** Something fresh appeared or went away. */
  onChange(): void;
  /** A PR just turned approved. */
  onApproved?(url: string, status: PrStatus): void;
}): PrWatchHandle {
  const storage: Storage = deps.storage ?? {
    get: () => localStorage.getItem(LS_WATCH),
    set: (v) => {
      try {
        localStorage.setItem(LS_WATCH, v);
      } catch {
        // Losing the watcher's memory only costs a missed alert.
      }
    },
  };
  const fetchStatus =
    deps.fetchStatus ??
    (async (url: string) => {
      try {
        const res = await fetch(`/api/peek/pr?light=1&url=${encodeURIComponent(url)}`);
        return res.ok ? ((await res.json()) as PrStatus) : null;
      } catch {
        return null;
      }
    });
  const saved = load(storage);
  const save = () => storage.set(JSON.stringify(saved));
  let polling = false;

  function note(url: string, status: PrStatus) {
    const approved = isApproved(status) && status.state === "OPEN";
    const before = saved.seen[url];
    saved.seen[url] = approved;
    // A first read that finds it approved isn't news, but it does repaint (the Links icon).
    let changed = (before ?? false) !== approved;
    if (before === false && approved) {
      saved.fresh[url] = status.title ?? url;
      changed = true;
      deps.onApproved?.(url, status);
    } else if (!approved && url in saved.fresh) {
      delete saved.fresh[url];
    }
    save();
    if (changed) deps.onChange();
  }

  return {
    enabled: () => saved.enabled,
    setEnabled(on) {
      saved.enabled = on;
      save();
      deps.onChange();
    },
    note,
    ack(url) {
      if (!(url in saved.fresh)) return;
      delete saved.fresh[url];
      save();
      deps.onChange();
    },
    isFresh: (url) => url in saved.fresh,
    approved: (url) => saved.seen[url] === true,
    badge() {
      const n = Object.keys(saved.fresh).length;
      return n ? `✓${n}` : undefined;
    },
    badgeTitle() {
      const titles = Object.values(saved.fresh);
      return titles.length ? `approved: ${titles.join("; ")}` : "";
    },
    async poll(urls) {
      if (!saved.enabled || polling) return;
      polling = true;
      try {
        for (const url of [...new Set(urls)].slice(0, WATCH_MAX)) {
          const st = await fetchStatus(url);
          if (st) note(url, st);
        }
      } finally {
        polling = false;
      }
    },
  };
}
