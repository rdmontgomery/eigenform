// Browser test for the tab canvas (the overstory arranged in 2D, read left to right
// into the strip) and the rail's Needs you / Links border drags. Same stubbed-daemon
// harness as terminal-fit.ts.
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

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = Date.now();
const minsAgo = (m: number) => new Date(now - m * 60_000).toISOString();
// label, cwd, minutes since the last prompt (null: none found)
const SESSIONS: [string, string, number | null][] = [
  ["alpha", "/u/src/app/main", 30],
  ["beta", "/u/notes", 5],
  ["gamma", "/u/src/app", 50],
  ["delta", "/u/src/other", null],
  ["epsilon", "/u/src/app/feat-x", 1],
];
const PTYS = SESSIONS.map(([, cwd], n) => ({
  id: `pty-${n}`,
  cwd,
  uuid: uuid(n),
  state: "idle",
  spawnedAt: new Date(0).toISOString(),
  lastActivity: new Date(0).toISOString(),
}));
const SAVED_TABS = SESSIONS.map(([label, cwd], n) => ({ ptyId: `pty-${n}`, uuid: uuid(n), label, cwd }));
const FOREST = SESSIONS.map(([label, cwd, sent], n) => ({
  uuid: uuid(n),
  title: label,
  cwd,
  recency: new Date(now).toISOString(),
  live: true,
  state: "ready",
  spark: [],
  cacheAt: minsAgo(10),
  cacheTtl: 3600,
  lastPromptAt: sent === null ? null : minsAgo(sent),
}));

let dir: string;
let browser: Browser;
let page: Page;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "tab-canvas-"));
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
    "/api/pty": PTYS,
    "/api/forest": FOREST,
    "/api/plan-reviews": [],
    "/api/feeds": { feeds: [{ name: "inbox", ok: true, items: [{ id: "1", kind: "review", title: "Look at this", detail: "a thing", actions: [] }] }] },
  };

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const file = files[url.pathname];
    if (file) return route.fulfill({ body: file.body, contentType: file.type });
    if (url.pathname === "/api/tabs/suggest") {
      const req = route.request().postDataJSON() as { tabs: { id: string; title: string }[]; guidance: string };
      suggestRequests.push(req);
      const ids = (t: string) => req.tabs.filter((x) => x.title === t).map((x) => x.id);
      return route.fulfill({
        json: {
          groups: [
            { name: "app work", why: "the guidance put app first", ids: [...ids("gamma"), ...ids("alpha")] },
            { name: "everything else", ids: [...ids("epsilon"), ...ids("beta"), ...ids("delta")] },
          ],
          note: "app first, as asked",
        },
      });
    }
    if (url.pathname in json) return route.fulfill({ json: json[url.pathname] });
    return route.fulfill({ status: 404, body: "" });
  });
  await context.addInitScript((tabs) => {
    localStorage.setItem("eigenform:term:tabs:v1", JSON.stringify(tabs));
    localStorage.setItem("eigenform:term:theme:v2", "warm-ink-light");
  }, SAVED_TABS);

  page = await context.newPage();
  page.on("pageerror", (e) => console.error("page error:", e));
  await page.goto(`${ORIGIN}/`);
  await page.waitForFunction((n) => document.querySelectorAll(".tab").length === n, SESSIONS.length);
  await page.waitForFunction(() => document.querySelectorAll(".tab-cache").length > 0);
});

after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});


const suggestRequests: { tabs: { id: string; title: string; cwd?: string }[]; guidance: string }[] = [];

const order = () =>
  page.$$eval(".tab .tab-label", (labels) => labels.map((l) => l.textContent));

/** Wait out the next roster poll: its GET /api/pty, then the render that follows. */
async function nextPoll() {
  await page.waitForResponse((r) => new URL(r.url()).pathname === "/api/pty", { timeout: 5000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));
}

async function cardCenter(label: string) {
  const box = await page.locator(`.tab-canvas-card:has-text("${label}")`).boundingBox();
  assert.ok(box, label);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function drag(from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

test("the canvas opens with one card per tab, in strip order", async () => {
  await page.click(".topbar-canvas-btn");
  await page.waitForSelector(".tab-canvas:not([hidden]) .tab-canvas-card");
  const labels = await page.$$eval(".tab-canvas-card .tab-canvas-label", (ls) => ls.map((l) => l.textContent));
  assert.deepEqual(labels, await order());
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/canvas-open.png` });
});

test("a roster poll updates the cards in place instead of replacing them", async () => {
  const card = await page.$(`.tab-canvas-card:has-text("gamma")`);
  // The strip re-renders on every roster poll (3s) and refreshes the canvas last.
  await nextPoll();
  assert.equal(await card!.evaluate((c) => c.isConnected), true, "the card was rebuilt by the poll");
});

test("dragging a card past its neighbours reorders the strip", async () => {
  const alpha = await cardCenter("alpha");
  const delta = await cardCenter("delta");
  await drag(alpha, { x: delta.x + 30, y: delta.y + 90 });
  assert.deepEqual(await order(), ["beta", "gamma", "delta", "alpha", "epsilon"]);
  const saved = await page.evaluate(() =>
    (JSON.parse(localStorage.getItem("eigenform:term:tabs:v1")!) as { label: string }[]).map((t) => t.label),
  );
  assert.deepEqual(saved, ["beta", "gamma", "delta", "alpha", "epsilon"]);
});

test("box-select then drag moves a group, and the strip follows", async () => {
  const beta = await cardCenter("beta");
  const gamma = await cardCenter("gamma");
  await page.mouse.click(beta.x, beta.y - 200);
  await page.keyboard.down("Shift");
  await drag({ x: beta.x - 120, y: beta.y - 50 }, { x: gamma.x + 10, y: gamma.y + 40 });
  await page.keyboard.up("Shift");
  assert.equal(await page.locator(".tab-canvas-card--selected").count(), 2);
  const eps = await cardCenter("epsilon");
  await drag(beta, { x: eps.x + 260, y: beta.y });
  assert.deepEqual(await order(), ["delta", "alpha", "epsilon", "beta", "gamma"]);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/canvas-arranged.png` });
});

test("reordering the strip with the canvas open slides only that card", async () => {
  const before = await page.$$eval(".tab-canvas-card", (cs) =>
    Object.fromEntries(cs.map((c) => [c.querySelector(".tab-canvas-label")!.textContent, (c as HTMLElement).style.left])),
  );
  await page.click(".topbar-sort-btn");
  await page.click(`.tab-order-menu .snooze-opt:has-text("newest first")`);
  const now = await order();
  assert.deepEqual(now, ["epsilon", "beta", "alpha", "gamma", "delta"]);
  const xs = await page.$$eval(".tab-canvas-card", (cs) =>
    cs.map((c) => [c.querySelector(".tab-canvas-label")!.textContent, parseFloat((c as HTMLElement).style.left)] as const),
  );
  const sorted = [...xs].sort((a, b) => a[1] - b[1]).map(([l]) => l);
  assert.deepEqual(sorted, now, "canvas reads left to right as the strip");
  const unmoved = xs.filter(([l, x]) => before[l!] === `${x}px`).length;
  assert.ok(unmoved >= 2, `some cards kept their place (${unmoved})`);
});

test("double-clicking a card opens its tab and closes the canvas", async () => {
  await page.dblclick(`.tab-canvas-card:has-text("gamma")`);
  assert.equal(await page.isHidden(".tab-canvas"), true);
  assert.equal(await page.textContent(".tab--active .tab-label"), "gamma");
});

test("the Needs you border drags to a height that survives a reload", async () => {
  await page.waitForSelector(".rail-feeds:not(.rail-feeds--empty)");
  const split = page.locator(".rail-hsplit--feeds");
  assert.equal(await split.isVisible(), true);
  const box = (await split.boundingBox())!;
  const feedsTop = (await page.locator(".rail-feeds").boundingBox())!.y;
  await drag({ x: box.x + box.width / 2, y: box.y + 2 }, { x: box.x + box.width / 2, y: feedsTop + 260 });
  const h = (await page.locator(".rail-feeds").boundingBox())!.height;
  assert.ok(Math.abs(h - 260) <= 3, `height ${h}`);
  await page.reload();
  await page.waitForSelector(".rail-feeds:not(.rail-feeds--empty)");
  const h2 = (await page.locator(".rail-feeds").boundingBox())!.height;
  assert.ok(Math.abs(h2 - 260) <= 3, `height after reload ${h2}`);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/rail-split.png` });
  await page.dblclick(".rail-hsplit--feeds");
  const h3 = (await page.locator(".rail-feeds").boundingBox())!.height;
  assert.ok(h3 < 200, `fits content again (${h3})`);
});

test("the canvas layout survives a reload", async () => {
  await page.click(".topbar-canvas-btn");
  const xs = await page.$$eval(".tab-canvas-card", (cs) =>
    cs.map((c) => [c.querySelector(".tab-canvas-label")!.textContent, parseFloat((c as HTMLElement).style.left)] as const),
  );
  assert.deepEqual([...xs].sort((a, b) => a[1] - b[1]).map(([l]) => l), await order());
});

test("Suggest groups asks with your guidance, lays out labelled columns, and undoes", async () => {
  const before = await order();
  if (await page.isHidden(".tab-canvas")) await page.click(".topbar-canvas-btn");
  await page.click(".tab-canvas-suggest");
  await page.fill(".tab-canvas-ask-input", "focus on app today");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".tab-canvas-head");
  const req = suggestRequests.at(-1)!;
  assert.equal(req.guidance, "focus on app today");
  assert.equal(req.tabs.length, 5);
  assert.ok(req.tabs.every((t) => t.id && t.title && t.cwd));
  assert.deepEqual(await order(), ["gamma", "alpha", "epsilon", "beta", "delta"]);
  assert.deepEqual(await page.$$eval(".tab-canvas-head", (hs) => hs.map((h) => h.textContent)), [
    "app work",
    "everything else",
  ]);
  assert.equal(await page.textContent(".tab-canvas-ask-status"), "app first, as asked");
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/canvas-suggested.png` });
  await page.click(".tab-canvas-ask button:has-text('Undo')");
  assert.deepEqual(await order(), before);
  assert.equal(await page.locator(".tab-canvas-head").count(), 0);
});
