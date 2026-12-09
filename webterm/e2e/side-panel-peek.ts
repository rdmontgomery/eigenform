// The side panel: inspect, artifact and the PR / ticket view share one slot, switched
// from a strip along its top. A PR or Jira link clicked in the app reads there instead
// of opening a browser tab; a re-read that finds the review decision changed says so.
//
// Run: `pnpm test:browser`. Set CHROMIUM_PATH to use a preinstalled binary, and
// SCREENSHOT=<path.png> to save the PR view.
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

const UUID = "0000aaaa-0000-4000-8000-000000000002";
/** A second session that never read a PR. */
const UUID2 = "0000aaaa-0000-4000-8000-000000000003";
const PR = "https://github.com/acme/app/pull/56";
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
  {
    uuid: UUID2,
    title: "docs pass",
    peer: null,
    cwd: "/srv/docs",
    recency: new Date().toISOString(),
    live: false,
    state: "idle",
    spark: [],
  },
];
const EXCHANGES = [
  {
    n: 1,
    tok: 0,
    user: "",
    assistant: `opened ${PR}/files and filed https://acme.atlassian.net/browse/LOGIN-7`,
  },
];

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const checks = {
  total: 3,
  pass: 2,
  fail: 0,
  pending: 1,
  skip: 0,
  items: [
    { name: "CI / e2e", outcome: "pending", url: "https://github.com/acme/app/actions/runs/1" },
    { name: "CI / test", outcome: "pass", url: null },
    { name: "CI / lint", outcome: "pass", url: null },
  ],
};
let decision = "REVIEW_REQUIRED";
/** While set, PR reads wait on it: shows what paints before the daemon answers. */
let prGate: Promise<void> | null = null;
let prReads = 0;
function prView() {
  const approved = decision === "APPROVED";
  return {
    url: PR,
    number: 56,
    title: "Fix the login redirect loop",
    state: "OPEN",
    draft: false,
    reviewDecision: decision,
    latestReviews: approved ? [{ author: "dana", state: "APPROVED", at: ago(1) }] : [],
    checks,
    updatedAt: ago(1),
    repo: "acme/app",
    author: "rick",
    headRef: "fix/login-loop",
    baseRef: "main",
    createdAt: ago(300),
    mergedAt: null,
    closedAt: null,
    mergeable: "MERGEABLE",
    mergeState: "BLOCKED",
    additions: 42,
    deletions: 7,
    changedFiles: 3,
    bodyHtml:
      "<h2>What</h2><p>The callback set the cookie <em>after</em> the redirect, so <code>/login</code> bounced forever.</p><ul><li>set it first</li><li>add a regression test</li></ul>",
    labels: ["bug"],
    assignees: [],
    reviewRequests: approved ? [] : ["dana"],
    timeline: [
      { kind: "comment", author: "rick", at: ago(60), bodyHtml: "<p>@dana this is the one from standup.</p>" },
      ...(approved ? [{ kind: "review", state: "APPROVED", author: "dana", at: ago(1), bodyHtml: "<p>lgtm, nice catch</p>" }] : []),
    ],
    files: [
      { path: "src/auth/callback.ts", additions: 12, deletions: 5 },
      { path: "src/auth/callback.test.ts", additions: 28, deletions: 0 },
      { path: "CHANGELOG.md", additions: 2, deletions: 2 },
    ],
    fetchedAt: new Date().toISOString(),
  };
}

let dir: string;
let browser: Browser;
let page: Page;
const popups: string[] = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "side-panel-"));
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
    [`/api/session/${UUID2}/json`]: { exchanges: [] },
  };

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) {
      if (/github\.com|atlassian\.net/.test(url.hostname)) popups.push(url.href);
      return route.abort();
    }
    if (url.pathname === "/api/peek/pr") {
      assert.equal(url.searchParams.get("url"), PR);
      prReads++;
      if (prGate) await prGate;
      return route.fulfill({ json: prView() });
    }
    if (url.pathname === "/api/peek/ticket") {
      return route.fulfill({
        status: 404,
        json: { error: "no Jira command configured", unconfigured: true, key: url.searchParams.get("key") },
      });
    }
    const file = files[url.pathname];
    if (file) return route.fulfill({ body: file.body, contentType: file.type });
    if (url.pathname in json) return route.fulfill({ json: json[url.pathname] });
    return route.fulfill({ status: 404, body: "" });
  });
  await context.routeWebSocket(/\/pty/, () => {});
  await context.addInitScript(([uuid, uuid2]) => {
    if (window.top !== window) return; // the artifact pane's sandboxed frames
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    // Restore activates each tab in turn: "login fix" last, so it's the active one.
    localStorage.setItem(
      "eigenform:term:tabs:v1",
      JSON.stringify([
        { uuid: uuid2, label: "docs pass", cwd: "/srv/docs" },
        { uuid, label: "login fix", cwd: "/srv/app" },
      ]),
    );
    // The old layout had both panes open: the artifact pane wins the slot.
    localStorage.setItem("eigenform:term:drawer:v1", "1");
    localStorage.setItem("eigenform:term:artifact:v1", "1");
  }, [UUID, UUID2]);

  page = await context.newPage();
  page.on("pageerror", (e) => console.error("page error:", e));
  page.on("popup", (p) => popups.push(p.url()));
  await page.goto(`${ORIGIN}/`);
  await page.waitForSelector(".rail-link-row");
});

after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const visible = (sel: string) => page.locator(sel).isVisible();

test("one slot: the old two open panes become the artifact view", async () => {
  assert.equal(await visible(".side-panel"), true);
  assert.equal(await visible(".artifact-host"), true);
  assert.equal(await visible(".drawer-dock"), false);
  assert.equal(await page.locator(".side-tab--on").textContent(), "Artifact");
});

test("a PR link in the rail reads in the side panel, not a new tab", async () => {
  await page.locator(".rail-link-row", { hasText: "app#56" }).click();
  await page.waitForSelector(".peek-title");
  assert.equal(await page.locator(".peek-title").textContent(), "Fix the login redirect loop");
  assert.deepEqual(await page.locator(".peek-top .peek-chips .peek-chip").allTextContents(), [
    "Open",
    "Review required",
    "1 running",
  ]);
  assert.equal(await visible(".artifact-host"), false);
  assert.equal(await page.locator(".side-tab--on").textContent(), "app#56");
  assert.deepEqual(popups, []);
});

test("a re-read that finds it approved says what changed", async () => {
  decision = "APPROVED";
  await page.locator(".peek-head .peek-btn").first().click();
  await page.waitForSelector(".peek-flash");
  assert.equal(await page.locator(".peek-flash").textContent(), "Review required → Approved");
  assert.match((await page.locator(".peek-reviewers").textContent()) ?? "", /dana approved/);
  assert.equal(await page.locator(".side-tab-badge").count(), 0, "read as it lands: no badge");
  if (process.env.SCREENSHOT) {
    await page.waitForTimeout(3500); // let the flash settle
    await page.screenshot({ path: process.env.SCREENSHOT });
  }
});

test("one width for every view: switching never moves the terminal", async () => {
  const termW = async () => (await page.locator(".term-stack").boundingBox())!.width;
  const peekW = await termW();
  await page.locator(".side-tab", { hasText: "Artifact" }).click();
  assert.equal(await termW(), peekW);
  await page.locator(".side-tab", { hasText: "Inspect" }).click();
  assert.equal(await termW(), peekW);
  // Drag the slot's edge 100px left: wider for every view, and it survives a reload.
  const edge = (await page.locator(".side-resizer").boundingBox())!;
  const y = edge.y + edge.height / 2;
  await page.mouse.move(edge.x + 2, y);
  await page.mouse.down();
  await page.mouse.move(edge.x - 50, y, { steps: 3 });
  await page.mouse.move(edge.x - 98, y, { steps: 3 });
  await page.mouse.up();
  const wide = await termW();
  assert.ok(Math.abs(peekW - wide - 100) <= 6, `the terminal gave up ~100px (${peekW} → ${wide})`);
  await page.locator(".side-tab", { hasText: "app#56" }).click();
  assert.equal(await termW(), wide);
  await page.reload();
  await page.waitForSelector(".side-panel .side-tab--on");
  assert.equal(await termW(), wide);
});

test("the strip switches views; its close button empties the slot", async () => {
  await page.locator(".side-tab", { hasText: "Inspect" }).click();
  assert.equal(await visible(".drawer-dock"), true);
  assert.equal(await visible(".peek-host"), false);
  await page.locator(".side-close").click();
  assert.equal(await visible(".side-panel"), false);
  // The top bar's one side-panel button brings it back on the last view, and the
  // strip goes back to the PR.
  await page.locator(".topbar-controls .side-btn").click();
  assert.equal(await visible(".drawer-dock"), true);
  await page.locator(".side-tab", { hasText: "app#56" }).click();
  assert.equal(await visible(".peek-host"), true);
  assert.equal(await page.locator(".peek-title").textContent(), "Fix the login redirect loop");
});

test("a Jira link with no CLI configured says how to set one up", async () => {
  await page.locator(".rail-link-row", { hasText: "LOGIN-7" }).click();
  await page.waitForSelector(".peek-example-label");
  assert.match((await page.locator(".peek-empty p").textContent()) ?? "", /LOGIN-7.*peek\.json/);
  assert.match((await page.locator(".peek-text").first().textContent()) ?? "", /"browse": "https:\/\/acme\.atlassian\.net\/browse\/\{key\}"/);
  assert.deepEqual(popups, []);
});

test("the view is per session: a new one opens on Inspect, each comes back to its own", async () => {
  const on = () => page.locator(".side-tab--on").textContent();
  assert.equal(await on(), "LOGIN-7");
  await page.locator(".tab", { hasText: "docs pass" }).click();
  assert.equal(await on(), "Inspect", "a session that never had a view opens on Inspect");
  assert.equal(await visible(".peek-host"), false);
  assert.equal(await page.locator(".side-tab", { hasText: "PR" }).count(), 1, "and its PR tab names no one else's PR");
  await page.locator(".side-tab", { hasText: "PR" }).click();
  assert.match((await page.locator(".peek-empty").textContent()) ?? "", /Nothing read here for this session yet/);
  assert.equal(await page.locator(".peek-title").count(), 0);
  await page.locator(".side-tab", { hasText: "Artifact" }).click();
  await page.locator(".tab", { hasText: "login fix" }).click();
  assert.equal(await on(), "LOGIN-7", "back to the ticket it was reading");
  assert.equal(await visible(".peek-host"), true);
  await page.locator(".tab", { hasText: "docs pass" }).click();
  assert.equal(await on(), "Artifact");
});

test("each tab's view survives a reload", async () => {
  const on = () => page.locator(".side-tab--on").textContent();
  await page.locator(".tab", { hasText: "login fix" }).click();
  await page.reload();
  await page.waitForSelector(".side-panel .side-tab--on");
  assert.equal(await on(), "LOGIN-7");
  await page.locator(".tab", { hasText: "docs pass" }).click();
  assert.equal(await on(), "Artifact");
  await page.locator(".tab", { hasText: "login fix" }).click();
  assert.equal(await on(), "LOGIN-7");
});

test("switching back paints the PR it had at once, then refreshes it quietly", async () => {
  await page.locator(".tab", { hasText: "login fix" }).click();
  await page.locator(".rail-link-row", { hasText: "app#56" }).click();
  await page.waitForSelector(".peek-title");
  await page.locator(".tab", { hasText: "docs pass" }).click();
  await page.locator(".side-tab", { hasText: "PR" }).click();
  await page.waitForSelector(".peek-empty");

  let release!: () => void;
  prGate = new Promise((r) => (release = r));
  decision = "CHANGES_REQUESTED"; // changed while you were away
  const before = prReads;
  await page.locator(".tab", { hasText: "login fix" }).click();
  // The daemon hasn't answered, and the PR is already there: no blank, no spinner.
  assert.equal(await page.locator(".peek-title").textContent(), "Fix the login redirect loop");
  assert.equal(await page.locator(".peek-body--loading").count(), 0);
  for (let i = 0; i < 50 && prReads <= before; i++) await page.waitForTimeout(20);
  assert.ok(prReads > before, "a refresh went out behind it");
  release();
  prGate = null;
  await page.waitForSelector(".peek-flash");
  assert.match((await page.locator(".peek-flash").textContent()) ?? "", /→ Changes requested/);
});
