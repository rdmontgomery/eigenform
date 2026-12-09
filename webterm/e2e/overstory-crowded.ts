// Browser test for a crowded overstory: with many sessions open, every tab must
// still show some of its name, not just its status dot and cache clock. Same
// stubbed-daemon harness as terminal-fit.ts.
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
const COUNT = 30;
/** Enough for roughly eight characters of a label at the tab's font size. */
const MIN_LABEL_PX = 48;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = Date.now();
const PTYS = Array.from({ length: COUNT }, (_, n) => ({
  id: `pty-${n}`,
  cwd: `/srv/repo-${n}`,
  uuid: uuid(n),
  state: "idle",
  spawnedAt: new Date(0).toISOString(),
  lastActivity: new Date(0).toISOString(),
}));
const SAVED_TABS = PTYS.map((p, n) => ({
  ptyId: p.id,
  uuid: p.uuid,
  label: `session number ${n}`,
  cwd: p.cwd,
}));
// Every session has a cache clock, the widest case ("55m", "cold").
const FOREST = PTYS.map((p, n) => ({
  uuid: p.uuid,
  title: `session number ${n}`,
  cwd: p.cwd,
  recency: new Date(now).toISOString(),
  live: true,
  state: "ready",
  spark: [],
  cacheAt: new Date(now - 55 * 60_000).toISOString(),
  cacheTtl: 3600,
  peer: `repo-${n}-ab`,
}));

let dir: string;
let browser: Browser;
let page: Page;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "overstory-crowded-"));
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
  };

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const file = files[url.pathname];
    if (file) return route.fulfill({ body: file.body, contentType: file.type });
    if (url.pathname in json) return route.fulfill({ json: json[url.pathname] });
    return route.fulfill({ status: 404, body: "" });
  });
  await context.addInitScript((tabs) => {
    localStorage.setItem("eigenform:term:tabs:v1", JSON.stringify(tabs));
  }, SAVED_TABS);

  page = await context.newPage();
  page.on("pageerror", (e) => console.error("page error:", e));
  await page.goto(`${ORIGIN}/`);
  await page.waitForFunction((n) => document.querySelectorAll(".tab").length === n, COUNT);
  await page.waitForFunction(() => document.querySelectorAll(".tab-cache").length > 0);
});

after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("every tab in a crowded overstory still shows part of its name", async () => {
  const widths = await page.$$eval(".tab .tab-label", (labels) =>
    labels.map((l) => (l as HTMLElement).getBoundingClientRect().width),
  );
  assert.equal(widths.length, COUNT);
  const narrow = widths.filter((w) => w < MIN_LABEL_PX);
  assert.deepEqual(narrow, [], `label widths: ${widths.map((w) => Math.round(w)).join(", ")}`);
});

test("each tab names its session and its peer name on hover", async () => {
  const titles = await page.$$eval(".tab", (tabs) => tabs.map((t) => (t as HTMLElement).title));
  assert.ok(
    titles.every((t, n) => t.includes(`session number ${n}`) && t.includes(`repo-${n}-ab`)),
    titles.join(" | "),
  );
});

test("a live session's tab shows the name its peers message it by", async () => {
  const subs = await page.$$eval(".tab .tab-sub", (s) => s.map((e) => e.textContent));
  assert.deepEqual(subs, Array.from({ length: COUNT }, (_, n) => `repo-${n}-ab`));
});

test("the active tab is scrolled into view", async () => {
  await page.keyboard.press("Control+Shift+Tab");
  const visible = await page.$eval(".tab--active", (t) => {
    const strip = t.parentElement!.getBoundingClientRect();
    const r = t.getBoundingClientRect();
    return r.left >= strip.left - 1 && r.right <= strip.right + 1;
  });
  assert.ok(visible, "the active tab sits inside the overstory's visible area");
});

test("Wrap into rows stacks the tabs in rows, every one on screen, and the terminal re-fits", async () => {
  const termBefore = (await page.locator(".term-area").boundingBox())!.height;
  await page.click(".topbar-sort-btn");
  await page.click(".tab-order-rows");
  await page.waitForFunction(() => document.querySelector(".topbar")!.classList.contains("topbar--rows"));
  const tops = await page.$$eval(".tab", (ts) => ts.map((t) => Math.round(t.getBoundingClientRect().top)));
  const rows = new Set(tops).size;
  assert.ok(rows >= 2, `tabs sit on ${rows} rows`);
  const offscreen = await page.$$eval(".tab", (ts) => {
    const strip = ts[0]!.parentElement!.getBoundingClientRect();
    return ts.filter((t) => {
      const r = t.getBoundingClientRect();
      return r.left < strip.left - 1 || r.right > strip.right + 1;
    }).length;
  });
  assert.equal(offscreen, 0, "no tab is scrolled off sideways");
  const termAfter = (await page.locator(".term-area").boundingBox())!.height;
  assert.ok(termAfter < termBefore, `the terminal gave the rows room (${termBefore} → ${termAfter})`);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/overstory-rows.png` });

  // Rows are an even grid across the full width: every tab is the same width, the
  // last column reaches the strip's right edge, and clicking a tab moves nothing.
  const rects = () =>
    page.$$eval(".tab", (ts) =>
      ts.map((t) => {
        const r = t.getBoundingClientRect();
        return [Math.round(r.left), Math.round(r.top), Math.round(r.width)].join(",");
      }),
    );
  const widths = new Set((await rects()).map((r) => r.split(",")[2]));
  assert.equal(widths.size, 1, `one tab width in rows, got ${[...widths].join(" / ")}`);
  const reach = await page.$$eval(".tab", (ts) => {
    const strip = ts[0]!.parentElement!.getBoundingClientRect();
    return strip.right - Math.max(...ts.map((t) => t.getBoundingClientRect().right));
  });
  assert.ok(reach < 2, `the rows span the strip (${reach}px short)`);
  // Click tabs that are on screen (Playwright would scroll others into view itself).
  const shown = await page.$$eval(".tab", (ts) => {
    const strip = ts[0]!.parentElement!.getBoundingClientRect();
    return ts
      .map((t, i) => [i, t.getBoundingClientRect()] as const)
      .filter(([, r]) => r.top >= strip.top - 1 && r.bottom <= strip.bottom + 1)
      .map(([i]) => i);
  });
  assert.ok(shown.length >= 6, `tabs on screen: ${shown.length}`);
  const before = await rects();
  for (const i of [shown[4]!, shown[0]!, shown[shown.length - 1]!]) {
    await page.locator(".tab").nth(i).click();
    assert.deepEqual(await rects(), before, `clicking tab ${i} moved the tabs`);
  }
  // The roster poll re-renders the strip every few seconds: the scroll stays put.
  await page.waitForTimeout(3500);
  assert.deepEqual(await rects(), before, "a re-render moved the tabs");

  await page.reload();
  await page.waitForSelector(".topbar--rows .tab");
  await page.click(".topbar-sort-btn");
  await page.click(".tab-order-rows");
  await page.waitForFunction(() => !document.querySelector(".topbar")!.classList.contains("topbar--rows"));
  const one = await page.$$eval(".tab", (ts) => new Set(ts.map((t) => Math.round(t.getBoundingClientRect().top))).size);
  assert.equal(one, 1, "off again: one scrolling row");
});
