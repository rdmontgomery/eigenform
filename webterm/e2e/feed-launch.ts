// A feed action that starts a session opens its tab on the press, before the provider
// answers (it takes seconds: checkout, fetch, launch). The launch's focus event then
// attaches that same tab to the new pty; a failed action leaves the error in it.
//
// Run: `pnpm test:browser`. Needs Chromium for playwright-core; set
// CHROMIUM_PATH to use a preinstalled binary.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Page, type Route } from "playwright-core";

const ORIGIN = "http://eigenform.test";
const ROOT = fileURLToPath(new URL("..", import.meta.url));

const item = (n: number) => ({
  id: `review:acme/app#${n}`,
  kind: "review",
  title: `acme/app#${n}`,
  actions: [
    { label: "Start review", post: "/launch", body: {}, opens: "session" },
    { label: "Dismiss", post: "/dismiss", body: {} },
  ],
});
const FEEDS = { feeds: [{ name: "tasks", ok: true, items: [item(12), item(13)] }] };

let ptys: unknown[] = [];
const held: Route[] = [];

let dir: string;
let browser: Browser;
let page: Page;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "feed-launch-"));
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

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.route("**/*", (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== ORIGIN) return route.abort();
    const file = files[url.pathname];
    if (file) return route.fulfill({ body: file.body, contentType: file.type });
    if (url.pathname === "/api/feeds/act") {
      held.push(route);
      return;
    }
    if (url.pathname === "/api/feeds") return route.fulfill({ json: FEEDS });
    if (url.pathname === "/api/pty") return route.fulfill({ json: ptys });
    if (url.pathname === "/api/forest") return route.fulfill({ json: [] });
    return route.fulfill({ status: 404, body: "" });
  });
  await context.routeWebSocket(/\/pty/, (ws) => {
    const id = new URL(ws.url()).searchParams.get("attach");
    if (id !== "7") return;
    ws.send(JSON.stringify({ type: "pty", id }));
    ws.send(Buffer.from("review session up\r\n"));
  });
  // The event stream, driven by the test: `__emit(record)` delivers one event.
  await context.addInitScript(() => {
    const sources: { onmessage: ((e: { data: string }) => void) | null }[] = [];
    class FakeSource {
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror = null;
      onopen = null;
      constructor() {
        sources.push(this);
      }
      close() {}
    }
    Object.assign(window, {
      EventSource: FakeSource,
      __emit: (ev: unknown) => {
        for (const s of sources) s.onmessage?.({ data: JSON.stringify(ev) });
      },
    });
  });

  page = await context.newPage();
  page.on("pageerror", (e) => console.error("page error:", e));
  await page.goto(`${ORIGIN}/`);
  await page.waitForSelector(".rail-feed-action");
});

after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const labels = () => page.$$eval(".tab .tab-label", (els) => els.map((e) => e.textContent));

test("the tab opens on the press, and the launched pty attaches to it", async () => {
  await page.locator(".rail-feed-row", { hasText: "acme/app#12" }).getByText("Start review").click();

  // Before the provider has answered anything.
  assert.equal(held.length, 1, "the action is still in flight");
  assert.deepEqual(await labels(), ["acme/app#12"]);
  await page.waitForSelector(".tab--active .tab-label:text('acme/app#12')");
  await page.waitForSelector(".xterm-rows :text('Starting acme/app#12')");

  ptys = [{ id: "7", cwd: "/reviews/app-12", uuid: null, state: "working", spawnedAt: new Date().toISOString(), lastActivity: null }];
  await page.evaluate(() =>
    (window as unknown as { __emit(ev: unknown): void }).__emit({
      seq: 1, at: new Date().toISOString(), kind: "focus", data: { pty: "7", replayed: true },
    }),
  );
  await page.waitForSelector(".xterm-rows :text('review session up')");
  assert.deepEqual(await labels(), ["acme/app#12"], "the same tab, not a second one");
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("eigenform:term:tabs:v1") ?? "[]"));
  assert.deepEqual(saved.map((t: { ptyId?: string }) => t.ptyId), ["7"]);

  await held.shift()!.fulfill({ json: { ok: true, status: 200 } });
});

test("a failed action leaves its error in the tab", async () => {
  await page.waitForSelector(".rail-feed-action:not(:disabled)");
  await page.locator(".rail-feed-row", { hasText: "acme/app#13" }).getByText("Start review").click();
  await page.waitForSelector(".tab--active .tab-label:text('acme/app#13')");

  await held.shift()!.fulfill({ status: 502, json: { ok: false, error: "provider could not open acme/app#13" } });
  await page.waitForSelector(".tab--active .tab-label:text('✗ acme/app#13')");
  await page.waitForSelector(".xterm-rows :text('provider could not open acme/app#13')");
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("eigenform:term:tabs:v1") ?? "[]"));
  assert.equal(saved.length, 1, "a pending tab is never saved");
});
