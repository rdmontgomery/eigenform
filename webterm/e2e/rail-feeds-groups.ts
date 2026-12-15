// Needs you groups rows by kind when there is more than one; a kind folds, and a row
// whose provider offers no dismiss can be hidden here. Same harness as rail-feeds-scroll.ts.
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

const ITEMS = [
  ...Array.from({ length: 3 }, (_, i) => ({
    id: `r${i}`,
    kind: "review",
    title: `PR ${i} wants a look`,
    at: new Date(Date.now() - i * 60_000).toISOString(),
    actions: [{ label: "Start review" }, { label: "Dismiss" }],
  })),
  ...Array.from({ length: 2 }, (_, i) => ({
    id: `s${i}`,
    kind: "sprint",
    title: `Ticket ${i}`,
    actions: [{ label: "Start session" }],
  })),
];
let live = ITEMS;

let dir: string;
let browser: Browser;
let page: Page;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "rail-feeds-groups-"));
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

test("rows group by kind; a kind folds and stays folded across a reload", async () => {
  assert.deepEqual(await page.locator(".rail-feed-kindhead-label").allTextContents(), ["review", "sprint"]);
  assert.equal(await page.locator(".rail-feed-title", { hasText: "Ticket" }).count(), 2);
  await page.locator(".rail-feed-kindhead", { hasText: "sprint" }).click();
  assert.equal(await page.locator(".rail-feed-title", { hasText: "Ticket" }).count(), 0);
  await page.reload();
  await page.waitForSelector(".rail-feed-kindhead");
  assert.equal(await page.locator(".rail-feed-title", { hasText: "Ticket" }).count(), 0);
  await page.locator(".rail-feed-kindhead", { hasText: "sprint" }).click();
  assert.equal(await page.locator(".rail-feed-title", { hasText: "Ticket" }).count(), 2);
});

test("only rows the provider can't dismiss get a hide button, and hiding sticks", async () => {
  assert.equal(await page.locator(".rail-feed-row:has-text('PR 0') .rail-feed-hide").count(), 0);
  const row = page.locator(".rail-feed-row", { hasText: "Ticket 0" });
  await row.hover();
  await row.locator(".rail-feed-hide").click();
  assert.equal(await page.locator(".rail-feed-title", { hasText: "Ticket 0" }).count(), 0);
  assert.equal(await page.locator(".rail-feeds .rail-links-header .rail-group-count").textContent(), "4");
  await page.reload();
  await page.waitForSelector(".rail-feed-kindhead");
  assert.equal(await page.locator(".rail-feed-title", { hasText: "Ticket 0" }).count(), 0);
  assert.equal(await page.locator(".rail-feed-title", { hasText: "Ticket 1" }).count(), 1);
});
