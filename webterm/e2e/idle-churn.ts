// Idle churn: with live data in every view and nobody touching anything, the page
// must not replace what you could be clicking, scrolling or selecting. Polls,
// server pushes and window focus re-render views; a view that rebuilt its elements
// eats a click whose press and release straddle the render (the browser sends it to
// the common ancestor), snaps a scrolled list to the top, and drops a selection.
//
// Each render may update text and classes in place; it may not remove or move an
// element while the data behind it is unchanged.
//
// Run: `pnpm test:browser`. Set CHROMIUM_PATH to use a preinstalled binary.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";

const ORIGIN = "http://eigenform.test";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** Long enough for the roster poll (3s), review poll (1.5s) and pushes to land a few times. */
const IDLE_MS = 8000;

const now = Date.now();
const uuid = (n: number) => `0000aaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = uuid(1);
const B = uuid(2);
const pty = (id: string, u: string, state: string) => ({
  id,
  cwd: "/srv/app",
  uuid: u,
  state,
  spawnedAt: new Date(0).toISOString(),
  lastActivity: new Date(now).toISOString(),
});
const session = (u: string, title: string, state: string, live: boolean) => ({
  uuid: u,
  title,
  peer: live ? `app-${title}` : null,
  cwd: "/srv/app",
  recency: new Date(now - 60_000).toISOString(),
  live,
  state,
  spark: [3, 4, 5],
  cacheAt: new Date(now - 5 * 60_000).toISOString(),
  cacheTtl: 3600,
  lastPromptAt: new Date(now - 120_000).toISOString(),
});
const FOREST = [
  session(A, "alpha", "working", true),
  session(B, "beta", "ready", true),
  ...Array.from({ length: 30 }, (_, i) => session(uuid(10 + i), `old ${i}`, "idle", false)),
];
const EXCHANGES = Array.from({ length: 12 }, (_, i) => ({
  n: i + 1,
  tok: 100,
  user: `prompt ${i}: see https://github.com/acme/app/pull/${i + 10} and https://docs.example.org/p${i}`,
  assistant: `answer ${i}, notes at https://example.com/notes-${i}`,
  uuid: `x-${i}`,
}));
const SESSION = (id: string) => ({ id, total: 12, branches: 0, windowStart: 0, exchanges: EXCHANGES, model: "claude-opus-5-5" });
const GRAPH = {
  nodes: [
    { id: A, label: "alpha", cwd: "/srv/app", live: true, state: "working", ghost: false },
    { id: B, label: "beta", cwd: "/srv/app", live: true, state: "ready", ghost: false },
  ],
  lineage: [{ from: A, to: B }],
  messages: [],
};
const FEED_ITEMS = Array.from({ length: 12 }, (_, i) => ({
  id: String(i),
  kind: "review",
  title: `PR ${i} wants a look`,
  detail: "a thing",
  at: new Date(now - i * 60_000).toISOString(),
  actions: [{ label: "Approve" }],
}));
const claim = (pid: number, health: string, ptyId: string | null) => ({
  pid,
  sessionId: uuid(100 + pid),
  cwd: "/srv/app",
  startedAt: now - pid * 60_000,
  kind: "interactive",
  entrypoint: "cli",
  status: "idle",
  name: `claim-${pid}`,
  title: `claim ${pid}`,
  health,
  headless: false,
  ptyId,
});
const CLAIMS = [
  ...Array.from({ length: 14 }, (_, i) => claim(i + 1, "alive", i === 0 ? "1" : null)),
  ...Array.from({ length: 6 }, (_, i) => claim(50 + i, "dead", null)),
];

let dir: string;
let browser: Browser;
let page: Page;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "idle-churn-"));
  await build({
    entryPoints: [join(ROOT, "src/main.ts")],
    bundle: true,
    format: "esm",
    outdir: dir,
    logLevel: "silent",
  });
  const files: Record<string, { body: Buffer; type: string }> = {
    "/": { body: readFileSync(join(ROOT, "index.html")), type: "text/html" },
    "/dist/main.js": { body: readFileSync(join(dir, "main.js")), type: "text/javascript" },
    "/dist/main.css": { body: readFileSync(join(dir, "main.css")), type: "text/css" },
  };
  const json: Record<string, unknown> = {
    "/api/pty": [pty("1", A, "working"), pty("2", B, "waiting")],
    "/api/forest": FOREST,
    "/api/graph": GRAPH,
    "/api/plan-reviews": [],
    "/api/pins": [],
    "/api/snoozes": [],
    "/api/outboxes": [],
    "/api/claims": CLAIMS,
    "/api/feeds": { feeds: [{ name: "inbox", ok: true, items: FEED_ITEMS }] },
    [`/api/session/${A}/json`]: SESSION(A),
    [`/api/session/${B}/json`]: SESSION(B),
    [`/api/session/${A}/artifacts`]: [],
    [`/api/session/${B}/artifacts`]: [],
  };

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const file = files[url.pathname];
    if (file) return route.fulfill({ body: file.body, contentType: file.type });
    // Server pushes: each answer is one event, then the stream ends and EventSource
    // reconnects after `retry` — a session that keeps writing, a forest that keeps
    // pushing the (same) snapshot.
    if (url.pathname === "/api/watch/forest") {
      return route.fulfill({ body: `retry: 1500\ndata: ${JSON.stringify(FOREST)}\n\n`, contentType: "text/event-stream" });
    }
    if (url.pathname.startsWith("/api/watch/")) {
      return route.fulfill({ body: "retry: 1000\ndata: {}\n\n", contentType: "text/event-stream" });
    }
    if (url.pathname in json) return route.fulfill({ json: json[url.pathname] });
    return route.fulfill({ status: 404, body: "" });
  });
  await context.routeWebSocket(/\/pty/, (ws) => {
    const id = new URL(ws.url()).searchParams.get("attach");
    if (id) ws.send(JSON.stringify({ type: "pty", id }));
  });
  await context.addInitScript(
    ([a, b]) => {
      localStorage.setItem("eigenform:term:drawer:v1", "1");
      localStorage.setItem(
        "eigenform:term:tabs:v1",
        JSON.stringify([
          { ptyId: "1", uuid: a, label: "alpha", cwd: "/srv/app" },
          { ptyId: "2", uuid: b, label: "beta", cwd: "/srv/app" },
        ]),
      );
      // Record every element that leaves the page once armed: removed for good, or
      // moved (taken out and put back), and whether you could have been clicking it.
      const w = window as unknown as { churn: Record<string, { removed: number; moved: number }>; armChurn(): void };
      const name = (n: Element) => (n.getAttribute("class") ?? "").split(/\s+/).find(Boolean) ?? n.tagName.toLowerCase();
      const where = (t: Element) => {
        const parts: string[] = [];
        for (let e: Element | null = t; e && parts.length < 2; e = e.parentElement) {
          const c = name(e);
          if (!/^(div|span|g)$/.test(c)) parts.unshift(c);
        }
        return parts.join(" > ") || name(t);
      };
      const INTERACTIVE = "button, a[href], input, textarea, select, [draggable=true], [tabindex]";
      w.churn = {};
      w.armChurn = () => {
        w.churn = {};
        new MutationObserver((muts) => {
          for (const m of muts) {
            for (const n of m.removedNodes) {
              if (!(n instanceof Element)) continue;
              const moved = n.isConnected;
              if (!moved && !n.matches(INTERACTIVE) && !n.querySelector(INTERACTIVE)) continue;
              const k = `${where(m.target as Element)} ⟵ ${name(n)}`;
              const c = (w.churn[k] ??= { removed: 0, moved: 0 });
              if (moved) c.moved++;
              else c.removed++;
            }
          }
        }).observe(document, { childList: true, subtree: true });
      };
    },
    [A, B],
  );

  page = await context.newPage();
  page.on("pageerror", (e) => console.error("page error:", e));
  await page.goto(`${ORIGIN}/`);
  await page.waitForSelector(".tab--active");
  await page.waitForSelector(".drawer-body .drawer-group");
  await page.waitForSelector(".rail-links-list a[href]");
  await page.waitForSelector(".rail-feeds-list .rail-feed-row");
  await page.waitForTimeout(1500); // first polls and pushes settle
});

after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const churn = () => page.evaluate(() => (window as unknown as { churn: Record<string, { removed: number; moved: number }> }).churn);
const report = (c: Record<string, { removed: number; moved: number }>) =>
  Object.entries(c)
    .map(([k, v]) => `${k}: ${v.removed} removed, ${v.moved} moved`)
    .join("\n");

/** Scroll each list a little way down; return what was set, by selector. */
async function scrollLists(selectors: string[]): Promise<Record<string, number>> {
  return page.evaluate((sels) => {
    const out: Record<string, number> = {};
    for (const s of sels) {
      const e = document.querySelector(s);
      if (!e || e.scrollHeight <= e.clientHeight + 40) continue;
      e.scrollTop = 40;
      out[s] = e.scrollTop;
    }
    return out;
  }, selectors);
}
const scrollOf = (s: string) => page.$eval(s, (e) => e.scrollTop);

test("idle with live data: nothing you could click is replaced, scroll and selection hold", async () => {
  const lists = [".rail-scroll", ".rail-links-list", ".rail-feeds-list", ".drawer-body"];
  const set = await scrollLists(lists);
  assert.deepEqual(Object.keys(set).sort(), [...lists].sort(), "every list is long enough to scroll");
  const selected = await page.evaluate(() => {
    const t = document.querySelector(".drawer-body .drawer-group")!;
    const r = document.createRange();
    r.selectNodeContents(t);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(r);
    return getSelection()!.toString().length;
  });
  assert.ok(selected > 0);

  await page.evaluate(() => (window as unknown as { armChurn(): void }).armChurn());
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(IDLE_MS);

  const c = await churn();
  assert.equal(Object.keys(c).length, 0, `replaced or moved while idle:\n${report(c)}`);
  for (const [s, v] of Object.entries(set)) assert.equal(await scrollOf(s), v, `${s} kept its scroll`);
  assert.equal(await page.evaluate(() => getSelection()!.toString().length), selected, "the transcript selection held");
});

test("the claims panel, open and idle: its rows hold still", async () => {
  await page.click(".claims-btn");
  await page.waitForSelector(".cl-row");
  await page.waitForTimeout(500);
  const LIST = ".cl-panel .ix-body";
  const set = await scrollLists([LIST]);
  assert.deepEqual(Object.keys(set), [LIST], "the claims list is long enough to scroll");
  await page.evaluate(() => (window as unknown as { armChurn(): void }).armChurn());
  await page.waitForTimeout(7000); // two of its 3s polls
  const c = await churn();
  assert.equal(Object.keys(c).length, 0, `replaced or moved while idle:\n${report(c)}`);
  assert.equal(await scrollOf(LIST), set[LIST], "the claims list kept its scroll");
});
