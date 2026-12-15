// The rail's Needs you list keeps its scroll position when it reloads: on every
// poll, on window focus and after an action. It used to rebuild the list, which
// started a new one scrolled to the top. Same stubbed-daemon harness as terminal-fit.ts.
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

const ITEMS = Array.from({ length: 20 }, (_, i) => ({
  id: String(i),
  kind: "review",
  title: `PR ${i} wants a look`,
  detail: "a thing to look at",
  at: new Date(Date.now() - i * 60_000).toISOString(),
  actions: [{ label: "Approve" }, { label: "Dismiss" }],
}));
let live = ITEMS;

let dir: string;
let browser: Browser;
let page: Page;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "rail-feeds-scroll-"));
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
    "/api/pty": [],
    "/api/forest": [],
    "/api/plan-reviews": [],
    "/api/feeds": { feeds: [{ name: "inbox", ok: true, items: ITEMS }] },
  };

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const file = files[url.pathname];
    if (file) return route.fulfill({ body: file.body, contentType: file.type });
    if (url.pathname === "/api/feeds/act") {
      const { item } = route.request().postDataJSON() as { item: string };
      live = live.filter((i) => i.id !== item);
      return route.fulfill({ json: { ok: true, status: 200 } });
    }
    if (url.pathname === "/api/feeds") return route.fulfill({ json: { feeds: [{ name: "inbox", ok: true, items: live }] } });
    if (url.pathname in json) return route.fulfill({ json: json[url.pathname] });
    return route.fulfill({ status: 404, body: "" });
  });

  page = await context.newPage();
  page.on("pageerror", (e) => console.error("page error:", e));
  await page.goto(`${ORIGIN}/`);
  await page.waitForSelector(".rail-feeds-list .rail-feed-row");
});

after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("a reload of Needs you keeps the list where you scrolled it", async () => {
  const scrollTop = () => page.$eval(".rail-feeds-list", (l) => l.scrollTop);
  await page.$eval(".rail-feeds-list", (l) => (l.scrollTop = 200));
  assert.equal(await scrollTop(), 200, "the list is long enough to scroll");
  const row = await page.$(".rail-feed-row:has-text('PR 7 wants a look')");

  // Coming back to the window reloads the feeds.
  const reloaded = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/feeds");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await reloaded;
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));

  assert.equal(await scrollTop(), 200);
  assert.equal(await row!.evaluate((r) => r.isConnected), true, "an unchanged row was rebuilt");
});

test("dismissing a row at the bottom leaves the list at the bottom", async () => {
  const list = ".rail-feeds-list";
  await page.$eval(list, (l) => (l.scrollTop = l.scrollHeight));
  const before = await page.$eval(list, (l) => ({ top: l.scrollTop, max: l.scrollHeight - l.clientHeight }));
  assert.ok(before.top > 200 && before.top === before.max, `scrolled to the bottom: ${JSON.stringify(before)}`);
  const last = page.locator(".rail-feed-row").last();
  const title = await last.locator(".rail-feed-title").textContent();
  const reloaded = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/feeds");
  await last.locator("button", { hasText: "Dismiss" }).click();
  await reloaded;
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50))));
  const after = await page.$eval(list, (l) => ({ top: l.scrollTop, max: l.scrollHeight - l.clientHeight }));
  assert.equal(await page.locator(".rail-feed-title", { hasText: title! }).count(), 0, "the dismissed row is gone");
  assert.ok(after.top > 200 && after.max - after.top < 2, `still at the bottom: ${JSON.stringify(after)}`);
});
