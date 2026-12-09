// The side panel's PR / ticket view: a GitHub PR or Jira ticket read natively (through
// the daemon's `gh` and Jira command, crates/daemon/src/peek.rs) beside the terminal,
// instead of in yet another browser tab. One of the side panel's views (side-panel.ts).
//
// While it's showing a PR it re-reads it every minute, and at once when the window
// comes back into view; a change in the review decision, state or checks flashes and
// says what moved. Bodies arrive as HTML the daemon already tamed (no raw HTML, no
// script URLs, no loaded images), so they render in place.

import { el } from "./dom.ts";
import { icon } from "./icons.ts";
import {
  ago,
  approvers,
  checksChip,
  decisionChip,
  prStateChip,
  statusChanges,
  targetId,
  type PeekTarget,
  type PrStatus,
  type PrView,
  type TicketView,
  type Tone,
} from "./peek.ts";

const LS_PEEK_RECENT = "eigenform:term:peek-recent:v1";
const RECENT_MAX = 12;
const POLL_MS = 60_000;
/** How many read PRs / tickets stay rendered-ready for an instant switch back. */
const CACHE_MAX = 24;

/** The last good read of one PR or ticket, and where it was scrolled to. */
interface Cached {
  data: { kind: "pr"; view: PrView } | { kind: "ticket"; view: TicketView };
  fetchedAt: string;
  scroll: number;
}

export interface PeekPaneHandle {
  el: HTMLElement;
  /** Shown or hidden by the side panel. Hidden stops the polling. */
  setOpen(open: boolean): void;
  isOpen(): boolean;
  /** Show a PR or ticket (also remembers it in the recent list); null shows nothing:
   *  the empty state, with the recent list still in the picker. */
  show(target: PeekTarget | null): void;
  current(): PeekTarget | null;
  /** The last status read for a PR, if this pane has read it. */
  lastStatus(url: string): PrStatus | null;
}

export interface PeekPaneDeps {
  /** The approval watcher's opt-in switch (pr-watch.ts), shown in the header. */
  watch: { enabled(): boolean; setEnabled(on: boolean): void };
  /** Open a URL outside the app (the browser, for now). */
  openExternal(url: string): void;
  /** A PR's status was read (the watcher's cache learns from the panel). */
  onStatus(url: string, status: PrStatus): void;
}

function loadRecent(): PeekTarget[] {
  try {
    const v = JSON.parse(localStorage.getItem(LS_PEEK_RECENT) ?? "[]") as PeekTarget[];
    return Array.isArray(v) ? v.filter((t) => t && (t.kind === "pr" || t.kind === "ticket")) : [];
  } catch {
    return [];
  }
}

function chip(label: string, tone: Tone, extra = ""): HTMLElement {
  const c = el("span", `peek-chip peek-chip--${tone}${extra ? ` ${extra}` : ""}`);
  c.textContent = label;
  return c;
}

/** Body HTML from the daemon (already tamed), with every link opening outside. */
function html(cls: string, markup: string | null | undefined): HTMLElement {
  const d = el("div", cls);
  d.innerHTML = markup ?? "";
  for (const a of d.querySelectorAll("a")) {
    a.target = "_blank";
    a.rel = "noopener noreferrer";
  }
  return d;
}

function section(title: string, count?: number, folded = false): { root: HTMLElement; body: HTMLElement } {
  const root = el("details", "peek-section");
  root.open = !folded;
  const sum = el("summary", "peek-section-head");
  sum.textContent = title;
  if (count !== undefined) {
    const n = el("span", "peek-count");
    n.textContent = String(count);
    sum.append(n);
  }
  const body = el("div", "peek-section-body");
  root.append(sum, body);
  return { root, body };
}

const REVIEW_WORD: Record<string, string> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "requested changes",
  COMMENTED: "reviewed",
  DISMISSED: "review dismissed",
};

export function mountPeekPane(deps: PeekPaneDeps): PeekPaneHandle {
  const host = el("div", "peek-host");
  const head = el("div", "peek-head");
  const picker = el("select", "peek-picker");
  picker.title = "Recently peeked";
  const stamp = el("span", "peek-stamp");
  const reload = el("button", "icon-btn peek-btn");
  reload.title = "Re-read now";
  reload.append(icon("refresh", 13));
  const out = el("button", "icon-btn peek-btn");
  out.title = "Open in the browser";
  out.append(icon("external", 13));
  const watchBtn = el("button", "peek-watch");
  watchBtn.type = "button";
  const renderWatch = () => {
    const on = deps.watch.enabled();
    watchBtn.classList.toggle("peek-watch--on", on);
    watchBtn.setAttribute("aria-pressed", String(on));
    watchBtn.textContent = on ? "watching" : "watch";
    watchBtn.title = on
      ? "Watching the PRs your open sessions worked on: an approval badges the tab. Click to stop."
      : "Watch the PRs your open sessions worked on, and badge the tab when one is approved (asks GitHub through gh every few minutes)";
  };
  watchBtn.addEventListener("click", () => {
    deps.watch.setEnabled(!deps.watch.enabled());
    renderWatch();
  });
  renderWatch();
  head.append(picker, stamp, watchBtn, reload, out);
  const body = el("div", "peek-body");
  host.append(head, body);
  host.style.display = "none";

  let open = false;
  let recent = loadRecent();
  let target: PeekTarget | null = recent[0] ?? null;
  let seq = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let fetchedAt: string | null = null;
  const statuses = new Map<string, PrStatus>();
  /** Last good reads, oldest first (a Map keeps insertion order: re-set = most recent). */
  const cache = new Map<string, Cached>();
  function cachePut(id: string, c: Cached) {
    cache.delete(id);
    cache.set(id, c);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
  /** Paint a cached read at once, no spinner; the caller's load() refreshes it quietly. */
  function paintCached(t: PeekTarget): boolean {
    const c = cache.get(targetId(t));
    if (!c) return false;
    if (c.data.kind === "pr") renderPr(c.data.view, []);
    else renderTicket(c.data.view);
    body.dataset.shown = targetId(t);
    body.scrollTop = c.scroll;
    fetchedAt = c.fetchedAt;
    renderStamp();
    return true;
  }


  reload.addEventListener("click", () => void load(true));
  out.addEventListener("click", () => {
    if (target) deps.openExternal(target.url);
  });
  picker.addEventListener("change", () => {
    const t = recent.find((r) => targetId(r) === picker.value);
    if (t) show(t);
  });

  function remember(t: PeekTarget) {
    recent = [t, ...recent.filter((r) => targetId(r) !== targetId(t))].slice(0, RECENT_MAX);
    try {
      localStorage.setItem(LS_PEEK_RECENT, JSON.stringify(recent));
    } catch {
      // The recent list is a convenience.
    }
  }

  function renderPicker() {
    picker.innerHTML = "";
    if (recent.length === 0) {
      const o = el("option");
      o.textContent = "Nothing peeked yet";
      picker.append(o);
      picker.disabled = true;
      return;
    }
    picker.disabled = false;
    if (!target) {
      const o = el("option");
      o.value = "";
      o.textContent = "Recently peeked…";
      o.disabled = true;
      picker.append(o);
    }
    for (const r of recent) {
      const o = el("option");
      o.value = targetId(r);
      o.textContent = r.label;
      picker.append(o);
    }
    picker.value = target ? targetId(target) : "";
  }

  function renderStamp() {
    stamp.textContent = fetchedAt ? ago(fetchedAt) : "";
    stamp.title = fetchedAt ? `read ${new Date(fetchedAt).toLocaleTimeString()}` : "";
  }

  function empty(text: string, extra?: HTMLElement) {
    body.innerHTML = "";
    const e = el("div", "peek-empty");
    e.textContent = text;
    if (extra) e.append(extra);
    body.append(e);
  }

  function failed(message: string) {
    body.innerHTML = "";
    const e = el("div", "peek-empty peek-error");
    const p = el("p");
    p.textContent = message;
    const b = el("button", "peek-link-btn");
    b.textContent = "Open in the browser instead";
    b.addEventListener("click", () => target && deps.openExternal(target.url));
    e.append(p, b);
    body.append(e);
  }

  async function load(force = false) {
    if (!target) {
      empty(
        "Nothing read here for this session yet. Click a pull request or Jira link (in the rail's Links, the terminal or a transcript), or pick a recent one above.",
      );
      return;
    }
    const t = target;
    const mine = ++seq;
    if (force || !body.dataset.shown || body.dataset.shown !== targetId(t)) {
      body.classList.add("peek-body--loading");
    }
    const url =
      t.kind === "pr" ? `/api/peek/pr?url=${encodeURIComponent(t.url)}` : `/api/peek/ticket?key=${encodeURIComponent(t.key)}`;
    let res: Response;
    let data: unknown;
    try {
      res = await fetch(url);
      data = await res.json();
    } catch {
      if (mine !== seq) return;
      body.classList.remove("peek-body--loading");
      failed("The daemon didn't answer.");
      return;
    }
    if (mine !== seq) return;
    body.classList.remove("peek-body--loading");
    const err = (data as { error?: string; unconfigured?: boolean }) ?? {};
    if (!res.ok) {
      if (t.kind === "ticket" && err.unconfigured) return renderUnconfigured(t);
      failed(err.error ?? `HTTP ${res.status}`);
      return;
    }
    const sameTarget = body.dataset.shown === targetId(t);
    const scroll = sameTarget ? body.scrollTop : 0;
    fetchedAt = (data as { fetchedAt?: string }).fetchedAt ?? new Date().toISOString();
    if (t.kind === "pr") {
      const view = data as PrView;
      const prev = statuses.get(t.url) ?? null;
      const changes = statusChanges(prev, view);
      statuses.set(t.url, view);
      deps.onStatus(t.url, view);
      // A quiet refresh after a switch back flashes what changed while you were away.
      renderPr(view, sameTarget ? changes : []);
      cachePut(targetId(t), { data: { kind: "pr", view }, fetchedAt, scroll });
    } else {
      renderTicket(data as TicketView);
      cachePut(targetId(t), { data: { kind: "ticket", view: data as TicketView }, fetchedAt, scroll });
    }
    body.dataset.shown = targetId(t);
    body.scrollTop = scroll;
    renderStamp();
  }

  function renderPr(p: PrView, changes: string[]) {
    body.innerHTML = "";
    if (changes.length > 0) {
      const flash = el("div", "peek-flash");
      flash.textContent = changes.join(" · ");
      body.append(flash);
    }
    const top = el("div", "peek-top");
    const ref = el("div", "peek-ref");
    ref.textContent = `${p.repo}#${p.number ?? ""}`;
    const chips = el("div", "peek-chips");
    const st = prStateChip(p);
    chips.append(chip(st.label, st.tone));
    const dec = decisionChip(p);
    if (dec) chips.append(chip(dec.label, dec.tone, changes.length ? "peek-chip--pulse" : ""));
    const ck = checksChip(p.checks);
    if (ck) chips.append(chip(ck.label, ck.tone));
    const title = el("h2", "peek-title");
    title.textContent = p.title ?? "";
    const meta = el("div", "peek-meta");
    const bits = [
      p.author ? `${p.author}` : "",
      p.headRef && p.baseRef ? `${p.headRef} → ${p.baseRef}` : "",
      `+${p.additions} −${p.deletions}`,
      `${p.changedFiles} file${p.changedFiles === 1 ? "" : "s"}`,
      p.updatedAt ? `updated ${ago(p.updatedAt)}` : "",
    ].filter(Boolean);
    meta.textContent = bits.join(" · ");
    top.append(ref, chips, title, meta);
    if (p.labels.length) {
      const labels = el("div", "peek-labels");
      for (const l of p.labels) labels.append(chip(l, "muted"));
      top.append(labels);
    }
    body.append(top);

    // Reviewers: who said what, and who's still asked.
    const who = el("div", "peek-reviewers");
    for (const r of p.latestReviews) {
      const row = el("div", `peek-reviewer peek-reviewer--${(r.state ?? "").toLowerCase()}`);
      const name = el("b");
      name.textContent = r.author ?? "someone";
      const what = el("span");
      what.textContent = ` ${REVIEW_WORD[r.state ?? ""] ?? (r.state ?? "").toLowerCase()} ${ago(r.at)}`;
      row.append(name, what);
      who.append(row);
    }
    for (const n of p.reviewRequests) {
      const row = el("div", "peek-reviewer peek-reviewer--pending");
      const name = el("b");
      name.textContent = n;
      const what = el("span");
      what.textContent = " review requested";
      row.append(name, what);
      who.append(row);
    }
    if (who.childElementCount) body.append(who);
    const ok = approvers(p);
    if (ok.length && p.state === "OPEN") {
      top.title = `Approved by ${ok.join(", ")}`;
    }
    if (p.mergeState && p.state === "OPEN" && !["CLEAN", "UNKNOWN", "HAS_HOOKS"].includes(p.mergeState)) {
      const m = el("div", "peek-note");
      m.textContent = `Merge state: ${p.mergeState.toLowerCase().replace(/_/g, " ")}`;
      body.append(m);
    }

    if (p.checks.total > 0) {
      const s = section("Checks", p.checks.total, p.checks.fail === 0 && p.checks.pending === 0);
      for (const c of p.checks.items) {
        const row = el(c.url ? "a" : "div", `peek-check peek-check--${c.outcome}`);
        if (row instanceof HTMLAnchorElement && c.url) {
          row.href = c.url;
          row.target = "_blank";
          row.rel = "noopener noreferrer";
        }
        const dot = el("span", "peek-check-dot");
        const name = el("span", "peek-check-name");
        name.textContent = c.name;
        row.append(dot, name);
        s.body.append(row);
      }
      body.append(s.root);
    }

    const desc = section("Description");
    desc.body.append(p.bodyHtml ? html("peek-md", p.bodyHtml) : Object.assign(el("div", "peek-none"), { textContent: "No description." }));
    body.append(desc.root);

    if (p.timeline.length > 0) {
      const s = section("Conversation", p.timeline.length);
      for (const e of p.timeline) {
        const item = el("div", `peek-entry${e.state ? ` peek-entry--${e.state.toLowerCase()}` : ""}`);
        const h = el("div", "peek-entry-head");
        const name = el("b");
        name.textContent = e.author ?? "someone";
        const what = el("span");
        what.textContent = ` ${e.kind === "review" ? (REVIEW_WORD[e.state ?? ""] ?? "reviewed") : "commented"} · ${ago(e.at)}`;
        h.append(name, what);
        item.append(h);
        if (e.bodyHtml) item.append(html("peek-md", e.bodyHtml));
        s.body.append(item);
      }
      body.append(s.root);
    }

    if (p.files.length > 0) {
      const s = section("Files", p.files.length, true);
      for (const f of p.files) {
        const row = el("div", "peek-file");
        const path = el("span", "peek-file-path");
        path.textContent = f.path ?? "";
        const n = el("span", "peek-file-n");
        n.innerHTML = `<span class="peek-add">+${f.additions}</span> <span class="peek-del">−${f.deletions}</span>`;
        row.append(path, n);
        s.body.append(row);
      }
      body.append(s.root);
    }
  }

  function renderTicket(t: TicketView) {
    body.innerHTML = "";
    const top = el("div", "peek-top");
    const ref = el("div", "peek-ref");
    ref.textContent = [t.key, t.type].filter(Boolean).join(" · ");
    top.append(ref);
    if (t.text !== undefined) {
      const pre = el("pre", "peek-text");
      pre.textContent = t.text;
      body.append(top, pre);
      return;
    }
    const chips = el("div", "peek-chips");
    if (t.status) {
      const tone: Tone = t.statusCategory === "done" ? "ok" : t.statusCategory === "indeterminate" ? "wait" : "muted";
      chips.append(chip(t.status, tone));
    }
    if (t.priority) chips.append(chip(t.priority, "muted"));
    const title = el("h2", "peek-title");
    title.textContent = t.summary ?? "";
    const meta = el("div", "peek-meta");
    meta.textContent = [
      t.assignee ? `assignee ${t.assignee}` : "unassigned",
      t.reporter ? `reporter ${t.reporter}` : "",
      t.updated ? `updated ${ago(t.updated)}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    top.append(chips, title, meta);
    if (t.labels?.length) {
      const labels = el("div", "peek-labels");
      for (const l of t.labels) labels.append(chip(String(l), "muted"));
      top.append(labels);
    }
    body.append(top);
    const desc = section("Description");
    desc.body.append(t.descriptionHtml ? html("peek-md", t.descriptionHtml) : Object.assign(el("div", "peek-none"), { textContent: "No description." }));
    body.append(desc.root);
    if (t.comments?.length) {
      const s = section("Comments", t.comments.length);
      for (const c of t.comments) {
        const item = el("div", "peek-entry");
        const h = el("div", "peek-entry-head");
        const name = el("b");
        name.textContent = c.author ?? "someone";
        const what = el("span");
        what.textContent = ` · ${ago(c.at)}`;
        h.append(name, what);
        item.append(h);
        if (c.bodyHtml) item.append(html("peek-md", c.bodyHtml));
        s.body.append(item);
      }
      body.append(s.root);
    }
  }

  function renderUnconfigured(t: Extract<PeekTarget, { kind: "ticket" }>) {
    body.innerHTML = "";
    body.dataset.shown = targetId(t);
    const e = el("div", "peek-empty");
    const p = el("p");
    p.textContent = `To read ${t.key} here, tell eigenform which Jira CLI to run in ~/.eigenform/peek.json. It's read on every request, so no restart is needed. For example:`;
    const browse = t.url.replace(t.key, "{key}");
    const example = (label: string, command: string[]) => {
      const l = el("div", "peek-example-label");
      l.textContent = label;
      const pre = el("pre", "peek-text");
      pre.textContent = JSON.stringify({ jira: { command, browse } }, null, 2);
      return [l, pre];
    };
    const b = el("button", "peek-link-btn");
    b.textContent = `Open ${t.key} in the browser`;
    b.addEventListener("click", () => deps.openExternal(t.url));
    e.append(
      p,
      ...example("jira-cli (ankitpokhrel)", ["jira", "issue", "view", "{key}", "--raw"]),
      ...example("Atlassian's acli", ["acli", "jira", "workitem", "view", "{key}", "--json"]),
      b,
    );
    body.append(e);
    fetchedAt = null;
    renderStamp();
  }

  function startPolling() {
    stopPolling();
    timer = setInterval(() => {
      renderStamp();
      if (document.visibilityState === "visible" && target?.kind === "pr") void load();
    }, POLL_MS);
  }
  function stopPolling() {
    if (timer) clearInterval(timer);
    timer = null;
  }
  document.addEventListener("visibilitychange", () => {
    if (open && document.visibilityState === "visible") void load();
  });

  function show(t: PeekTarget | null) {
    const changed = (target ? targetId(target) : null) !== (t ? targetId(t) : null);
    // Leaving a read: keep where it was scrolled, for the switch back.
    const leaving = target && body.dataset.shown === targetId(target) ? cache.get(targetId(target)) : undefined;
    if (changed && leaving && open) leaving.scroll = body.scrollTop;
    target = t;
    if (t) remember(t);
    renderPicker();
    // Changed to something read before: paint it now and refresh it quietly behind.
    const instant = changed && t !== null && paintCached(t);
    if (changed && !instant) {
      fetchedAt = null;
      renderStamp();
      body.innerHTML = "";
      delete body.dataset.shown;
    }
    if (open) void load(changed && !instant);
  }

  renderPicker();

  return {
    el: host,
    setOpen(next) {
      if (next === open) return;
      // A hidden element reads and keeps no scroll: save it going out, restore it coming in.
      const c = target && body.dataset.shown === targetId(target) ? cache.get(targetId(target)) : undefined;
      if (c && open) c.scroll = body.scrollTop;
      open = next;
      host.style.display = open ? "flex" : "none";
      if (c && open) body.scrollTop = c.scroll;
      if (open) {
        void load();
        startPolling();
      } else {
        stopPolling();
      }
    },
    isOpen: () => open,
    show,
    current: () => target,
    lastStatus: (url) => statuses.get(url) ?? null,
  };
}
