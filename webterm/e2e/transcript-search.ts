// Typing in the rail's search also searches what was said in sessions: once typing
// pauses, one /api/search request (stubbed here) lists sessions whose conversation
// holds the words under "In transcripts", with the passage that matched. Opening one
// marks the words in its preview, and the foot widens the search to 30 days.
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

const A = "0000aaaa-0000-4000-8000-000000000001";
const B = "0000bbbb-0000-4000-8000-000000000002";
const session = (uuid: string, title: string) => ({
  uuid,
  title,
  peer: null,
  cwd: "/srv/app",
  recency: new Date(Date.now() - 60_000).toISOString(),
  live: false,
  state: "idle",
  spark: [],
});
const FOREST = [session(A, "fix login"), session(B, "commander")];
const EXCHANGES = [
  { n: 1, tok: 10, user: "start", assistant: "nothing yet", uuid: "x-1" },
  { n: 2, tok: 10, user: "why does it fail", assistant: "The worktree needs a rebase onto main.", uuid: "x-2" },
];
const SESSION = { id: B, total: 2, branches: 0, windowStart: 0, exchanges: EXCHANGES, model: "claude-opus-5-5" };

let dir: string;
let browser: Browser;
let page: Page;
const searches: URLSearchParams[] = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "transcript-search-"));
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
    "/api/forest": FOREST,
    "/api/plan-reviews": [],
    [`/api/session/${B}/json`]: SESSION,
  };

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === "/api/search") {
      searches.push(url.searchParams);
      const results = url.searchParams.get("q") === "rebase"
        ? [{ uuid: B, mtime: Date.now(), hits: 3, role: "assistant", snippet: "The worktree needs a rebase onto main." }]
        : [];
      return route.fulfill({ json: { results, scanned: 40, truncated: false, elapsed_ms: 12 } });
    }
    const file = files[url.pathname];
    if (file) return route.fulfill({ body: file.body, contentType: file.type });
    if (url.pathname in json) return route.fulfill({ json: json[url.pathname] });
    return route.fulfill({ status: 404, body: "" });
  });
  page = await context.newPage();
  page.on("pageerror", (e) => console.error("page error:", e));
  await page.goto(`${ORIGIN}/`);
  await page.waitForSelector(".rail-row-label:text-is('commander')");
});

after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("a pause in typing searches transcripts once and lists what matched", async () => {
  await page.locator(".rail-search-input").pressSequentially("rebase", { delay: 30 });
  await page.waitForSelector(".rail-row--hit");
  assert.equal(searches.length, 1, "one request for the whole word");
  assert.equal(searches[0]!.get("q"), "rebase");
  assert.equal(searches[0]!.get("since"), "7d");

  assert.ok((await page.locator(".rail-group-label").allTextContents()).includes("In transcripts"));
  const hit = page.locator(".rail-row--hit");
  assert.equal(await hit.locator(".rail-row-label").textContent(), "commander");
  assert.equal(await hit.locator(".rail-row-snippet mark").textContent(), "rebase");
  assert.match((await page.locator(".rail-transcript-foot").textContent()) ?? "", /the last 7 days/);
  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
});

test("opening a hit marks the words in its transcript", async () => {
  await page.locator(".rail-row--hit").click();
  await page.waitForSelector(".forest-preview .turn-text");
  await page.waitForFunction(() => {
    const h = (CSS as unknown as { highlights: Map<string, { size: number }> }).highlights.get("transcript-hit");
    return !!h && h.size > 0;
  });
  await page.keyboard.press("Escape");
});

test("the foot widens the search to 30 days", async () => {
  await page.locator(".rail-search-input").fill("nowhere");
  await page.waitForSelector(".rail-transcript-foot:has-text('nothing in the last 7 days')");
  await page.locator(".rail-transcript-wider").click();
  assert.equal(await page.locator(".rail-search-input").inputValue(), "nowhere in:30d");
  await page.waitForSelector(".rail-transcript-foot:has-text('nothing in the last 30 days')");
  assert.equal(searches.at(-1)!.get("since"), "30d");
  assert.equal(await page.locator(".rail-transcript-wider").textContent(), "search all time");
});
