// Notes to self, end to end in the real app: write one in the forest preview, see
// the session's tab sit back with a glyph and its forest row show the note, come
// back to the tab and meet the note over the terminal, Keep it for the visit, and
// clear it with Done. Plus the header's note button as an editor. Also: the forest's
// "idle" tag holds only while a tab does. Same stubbed-daemon harness as
// overstory-crowded.ts.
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
const LS_NOTES = "eigenform:term:notes:v1";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = Date.now();
const PTYS = [0, 1].map((n) => ({
  id: `pty-${n}`,
  cwd: `/srv/repo-${n}`,
  uuid: uuid(n),
  state: "idle",
  spawnedAt: new Date(0).toISOString(),
  lastActivity: new Date(now - n * 60_000).toISOString(),
}));
const SAVED_TABS = PTYS.map((p, n) => ({ ptyId: p.id, uuid: p.uuid, label: `session ${n}`, cwd: p.cwd }));
const FOREST = PTYS.map((p, n) => ({
  uuid: p.uuid,
  title: `session ${n}`,
  cwd: p.cwd,
  recency: new Date(now - n * 60_000).toISOString(),
  live: true,
  state: "ready",
  spark: [],
}));

let dir: string;
let browser: Browser;
let page: Page;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "notes-"));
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
    if (!sessionStorage.getItem("seeded")) {
      localStorage.setItem("eigenform:term:tabs:v1", JSON.stringify(tabs));
      sessionStorage.setItem("seeded", "1");
    }
  }, SAVED_TABS);

  page = await context.newPage();
  page.on("pageerror", (e) => console.error("page error:", e));
  await page.goto(`${ORIGIN}/`);
  await page.waitForFunction(() => document.querySelectorAll(".tab").length === 2);
  await page.waitForSelector(".rail-row-label:text-is('session 1')");
});

after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const tab = (n: number) => page.locator(".tab", { has: page.locator(`.tab-label:text-is('session ${n}')`) });
const row = (n: number) => page.locator(".rail-row", { has: page.locator(`.rail-row-label:text-is('session ${n}')`) });

test("a tab's session says idle in the forest, and not once the tab is closed", async () => {
  await row(1).locator(".rail-row-live:text-is('· idle')").waitFor();
  await tab(1).hover();
  await tab(1).locator(".tab-close").click();
  await page.waitForFunction(() => document.querySelectorAll(".tab").length === 1);
  // The stub daemon keeps the pty, so the process outlived the tab.
  await row(1).locator(".rail-row-live:text-is('· detached')").waitFor();
  assert.equal(await row(1).locator(".rail-row-live:text-is('· idle')").count(), 0);
  await row(1).dblclick();
  await page.waitForFunction(() => document.querySelectorAll(".tab").length === 2);
  await row(1).locator(".rail-row-live:text-is('· idle')").waitFor();
});

test("a note written in the preview parks the session: muted tab, glyph, note on its row", async () => {
  await tab(0).click(); // be on the other one
  await row(1).locator(".rail-row-label").click();
  await page.click(".forest-preview-note");
  await page.keyboard.type("wait for Dana's review on the PR");
  await page.keyboard.press("Control+Enter");
  const stored = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "{}"), LS_NOTES);
  assert.equal(stored[uuid(1)]?.text, "wait for Dana's review on the PR");

  await tab(1).locator(".tab-note-ico").waitFor();
  assert.ok(await tab(1).evaluate((t) => t.classList.contains("tab--noted")));
  await page.mouse.move(640, 600); // off the tabs: hover brings a parked one forward
  // It eases back over a moment; wait for it to get there.
  await tab(1).locator(".tab-text").evaluate((t) =>
    new Promise<void>((done, fail) => {
      const end = Date.now() + 2000;
      const check = () =>
        Number(getComputedStyle(t).opacity) < 0.6 ? done()
        : Date.now() > end ? fail(new Error(`the parked tab doesn't sit back (opacity ${getComputedStyle(t).opacity})`))
        : requestAnimationFrame(check);
      check();
    }),
  );
  assert.match((await tab(1).getAttribute("title")) ?? "", /note to self: wait for Dana/);
  assert.equal(await row(1).locator(".rail-row-note-text").textContent(), "wait for Dana's review on the PR");
  assert.equal(await tab(0).locator(".tab-note-ico").count(), 0);
  await page.keyboard.press("Escape");
});

test("coming back raises the note over the terminal; Keep hides it for the visit", async () => {
  await tab(1).click();
  await page.waitForSelector(".note-banner .note-banner-text:text-is(\"wait for Dana's review on the PR\")");
  await page.click(".note-banner-btn:text-is('Keep')");
  assert.equal(await page.$(".note-banner"), null);
  await tab(0).click();
  assert.equal(await page.$(".note-banner"), null, "the other tab has no note");
  await tab(1).click();
  await page.waitForSelector(".note-banner", { state: "attached" });
});

test("Edit rewrites it, Done clears it and the tab comes forward", async () => {
  await page.click(".note-banner-btn:text-is('Edit')");
  await page.waitForSelector(".note-banner-input:focus");
  await page.keyboard.press("Control+A");
  await page.keyboard.type("merge after CI");
  await page.keyboard.press("Control+Enter");
  assert.equal(await page.$(".note-banner"), null, "just written: not read back this visit");
  assert.equal(await row(1).locator(".rail-row-note-text").textContent(), "merge after CI");
  await tab(0).click();
  await tab(1).click();
  await page.click(".note-banner-btn:text-is('Done')");
  assert.equal(await page.$(".note-banner"), null);
  assert.equal(await tab(1).locator(".tab-note-ico").count(), 0);
  assert.equal(await row(1).locator(".rail-row-note").count(), 0);
  assert.ok(!(await tab(1).evaluate((t) => t.classList.contains("tab--noted"))));
});

test("the header's note button opens the editor; the note survives a reload", async () => {
  await page.click(".term-note-btn");
  await page.waitForSelector(".note-banner-input:focus");
  await page.keyboard.type("ask about the schema first");
  await page.click(".note-banner-btn:text-is('Save')");
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll(".tab").length === 2);
  await tab(1).locator(".tab-note-ico").waitFor();
  if (process.env.SHOT) {
    await tab(0).click();
    await tab(1).click();
    await page.waitForSelector(".note-banner");
    await row(1).locator(".rail-row-label").click();
    await page.screenshot({ path: `${process.env.SHOT}/notes.png` });
  }
});
