// The transcript drawer's tool outputs read well: a markdown file a command prints
// renders (with a toggle back to its source), a file Read shows its content with
// syntax colours, and a grip under each output box drags it taller.
//
// Run: `pnpm test:browser`. Set CHROMIUM_PATH to use a preinstalled binary, and
// SCREENSHOT=<path.png> to save the drawer.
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

const UUID = "0000aaaa-0000-4000-8000-000000000007";
const FOREST = [
  {
    uuid: UUID,
    title: "login fix",
    peer: null,
    cwd: "/srv/app",
    recency: new Date().toISOString(),
    live: false,
    state: "idle",
    spark: [],
  },
];
const BRIEF = [
  "# Peer brief: the login fix",
  "",
  "Lead: `lead` (SendMessage that name). Read **CONTRIBUTING.md** first.",
  "",
  "## Steps",
  "",
  "1. Score the fresh sample",
  "2. Write the table",
  "",
  "```py",
  "def score(k: int) -> float:",
  "    return 0.5",
  "```",
  "",
  "| route | p50 ms |",
  "|---|---|",
  "| a | 41 |",
  "",
  ...Array.from({ length: 30 }, (_, i) => `- note ${i}`),
].join("\n");
const PY = ["import json", "", "@cache", "def score(rows):", '    """Mean of the hits."""', "    return sum(r[\"hit\"] for r in rows) / len(rows)  # avg"]
  .map((l, i) => `${i + 1}\t${l}`)
  .join("\n");
const EXCHANGES = [
  {
    n: 1,
    tok: 0,
    user: "read the brief",
    assistant: "Reading it.",
    tool: { kind: "Bash", arg: "cat brief.md", delta: "", input: { command: "cat /srv/app/brief.md" }, output: BRIEF },
  },
  {
    n: 1,
    tok: 0,
    user: "",
    tool: { kind: "Read", arg: "score.py", delta: "", input: { file_path: "/srv/app/score.py" }, output: PY },
  },
];

let dir: string;
let browser: Browser;
let page: Page;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "transcript-outputs-"));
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
    "/api/pins": [],
    [`/api/session/${UUID}/json`]: { exchanges: EXCHANGES },
  };

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const file = files[url.pathname];
    if (file) return route.fulfill({ body: file.body, contentType: file.type });
    if (url.pathname in json) return route.fulfill({ json: json[url.pathname] });
    return route.fulfill({ status: 404, body: "" });
  });
  await context.routeWebSocket(/\/pty/, () => {});
  await context.addInitScript((uuid) => {
    if (window.top !== window) return;
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem("eigenform:term:tabs:v1", JSON.stringify([{ uuid, label: "login fix", cwd: "/srv/app" }]));
    localStorage.setItem("eigenform:term:drawer:v1", "1");
    localStorage.setItem(
      `eigenform:term:drawerstate:${uuid}`,
      JSON.stringify({ turnCol: { "a:1": false }, toolMap: { "1:0": true, "1:1": true } }),
    );
  }, UUID);

  page = await context.newPage();
  page.on("pageerror", (e) => console.error("page error:", e));
  await page.goto(`${ORIGIN}/`);
  await page.waitForSelector(".tool-inset-box--md");
});

after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const mdBox = () => page.locator(".tool-inset-box--md").first();

test("a printed markdown file renders: headings, list, code, table", async () => {
  const box = mdBox();
  assert.equal(await box.locator("h1").textContent(), "Peer brief: the login fix");
  assert.equal(await box.locator("h2").textContent(), "Steps");
  assert.equal(await box.locator(".md-code").first().textContent(), "lead");
  assert.equal(await box.locator(".md-strong").textContent(), "CONTRIBUTING.md");
  assert.equal(await box.locator(".md-pre .hl-kw").first().textContent(), "def");
  assert.equal(await box.locator(".md-table th").first().textContent(), "route");
  if (process.env.SCREENSHOT) await page.locator(".drawer-dock").screenshot({ path: process.env.SCREENSHOT });
});

test("a read Python file is coloured, without Read's line numbers", async () => {
  const code = page.locator(".tool-inset-box:not(.tool-inset-box--md)").filter({ has: page.locator(".hl-dec") });
  const text = (await code.textContent()) ?? "";
  assert.ok(text.startsWith("import json"), text);
  assert.equal(await code.locator(".hl-dec").textContent(), "@cache");
  assert.equal(await code.locator(".hl-com").textContent(), "# avg");
  assert.ok((await code.locator(".hl-kw").allTextContents()).includes("return"));
});

test("dragging the grip makes the box taller, and the height survives a re-render", async () => {
  const before = (await mdBox().boundingBox())!.height;
  const grip = (await page.locator(".tool-grip").first().boundingBox())!;
  const x = grip.x + grip.width / 2;
  const y = grip.y + grip.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 150, { steps: 5 });
  await page.mouse.up();
  const after = (await mdBox().boundingBox())!.height;
  assert.ok(after > before + 100, `${before} → ${after}`);

  // The source toggle re-renders the drawer; the height is kept.
  await page.locator(".tool-inset-toggle").first().click();
  const src = page.locator(".tool-inset-box").filter({ hasText: "# Peer brief" }).first();
  assert.ok(Math.abs((await src.boundingBox())!.height - after) < 2);
  await page.locator(".tool-inset-toggle").first().click();
  await page.waitForSelector(".tool-inset-box--md");
});

test("double-clicking the grip fits the box to its content", async () => {
  await page.locator(".tool-grip").first().dblclick();
  const box = mdBox();
  const { clientHeight, scrollHeight } = await box.evaluate((e) => ({
    clientHeight: e.clientHeight,
    scrollHeight: e.scrollHeight,
  }));
  assert.ok(scrollHeight - clientHeight <= 2, `${clientHeight} vs ${scrollHeight}`);
});
