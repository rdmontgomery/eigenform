// Whatever page an agent writes is readable in the artifact pane, as an artifact or as
// an outbox brief: in a dark and a light app theme, under a dark and a light OS. The
// regression: a page with `color-scheme: light dark` and no colours of its own showed
// white text on the frame's white background.
//
// Run: `pnpm test:browser`. Set CHROMIUM_PATH to use a preinstalled binary, and
// SCREENSHOT_DIR=<dir> to save each frame.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser } from "playwright-core";

const ORIGIN = "http://eigenform.test";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const UUID = "0000aaaa-0000-4000-8000-000000000009";

// The daemon's own stylesheet for rendered markdown, so the test follows it.
const MD_CSS = /const MD_CSS: &str = r#"(.*?)"#;/s.exec(
  readFileSync(join(ROOT, "../crates/daemon/src/artifacts.rs"), "utf8"),
)?.[1];

const TEXT = "<h1>Heading</h1><p>Body text a person has to read.</p>";
const html = (css: string, body = TEXT) => `<!doctype html><meta charset="utf-8"><style>${css}</style>${body}`;
const PAGES: Record<string, { type: string; body: string }> = {
  "unstyled.html": { type: "text/html", body: html("") },
  "scheme-only.html": { type: "text/html", body: html(":root{color-scheme:light dark}") },
  "own-colours.html": {
    type: "text/html",
    body: html(
      ":root{color-scheme:light dark}body{background:#fff8e0;color:#222}" +
        "@media(prefers-color-scheme:dark){body{background:#102030;color:#cde}}",
    ),
  },
  "rendered-markdown.html": { type: "text/html", body: html(MD_CSS ?? "", `<main>${TEXT}</main>`) },
  "drawing.svg": {
    type: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="80"><text x="10" y="40" font-size="24">Label</text></svg>',
  },
};

const palette = (background: string, foreground: string) => ({
  background, foreground, cursor: "#b05020",
  black: "#222222", red: "#aa3333", green: "#338833", yellow: "#997700",
  blue: "#3355aa", magenta: "#883388", cyan: "#227777", white: "#bbbbbb",
  brightBlack: "#555555", brightRed: "#cc4444", brightGreen: "#44aa44", brightYellow: "#bb9900",
  brightBlue: "#5577cc", brightMagenta: "#aa55aa", brightCyan: "#339999", brightWhite: "#eeeeee",
});
const THEMES = {
  dark: { id: "custom-dark", name: "Dark", theme: palette("#111111", "#eeeeee") },
  light: { id: "custom-light", name: "Light", theme: palette("#fafafa", "#222222") },
};

let dir: string;
let browser: Browser;
let files: Record<string, { body: Buffer; type: string }>;

before(async () => {
  assert.ok(MD_CSS, "found the daemon's markdown stylesheet");
  dir = mkdtempSync(join(tmpdir(), "artifact-contrast-"));
  await build({
    entryPoints: [join(ROOT, "src/main.ts")],
    bundle: true,
    format: "esm",
    outdir: dir,
    logLevel: "silent",
  });
  files = {
    "/": { body: readFileSync(join(ROOT, "index.html")), type: "text/html" },
    "/dist/main.js": { body: readFileSync(join(dir, "main.js")), type: "text/javascript" },
    "/dist/main.css": { body: readFileSync(join(dir, "main.css")), type: "text/css" },
  };
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
});

after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type Pane = "artifact" | "brief";

/** Open the app with one page in the pane; returns the WCAG contrast between the
 *  frame's lightest and darkest pixels. */
async function renderedContrast(pane: Pane, name: string, app: "dark" | "light", os: "dark" | "light"): Promise<number> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 800 }, colorScheme: os });
  try {
    const now = new Date().toISOString();
    const json: Record<string, unknown> = {
      "/api/pty": [],
      "/api/forest": [
        { uuid: UUID, title: "demo", peer: null, cwd: "/srv/app", recency: now, live: false, state: "idle", spark: [] },
      ],
      "/api/plan-reviews": [],
      "/api/pins": [],
      "/api/themes": [THEMES[app]],
      [`/api/session/${UUID}/json`]: { exchanges: [] },
      [`/api/session/${UUID}/artifacts`]:
        pane === "artifact"
          ? [{ path: `/srv/app/${name}`, name, kind: "html", turn: 1, by: "session", mtime: now, url: `/page/${name}` }]
          : [],
      "/api/outboxes":
        pane === "brief"
          ? [
              {
                id: "ob1", title: "demo", status: "pending", sessionId: UUID, ptyId: "p1", cwd: "/srv/app",
                dir: "/srv/app/out", brief: name, createdAt: now, live: true, files: [name], items: [],
              },
            ]
          : [],
    };
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN) return route.abort();
      const file = files[url.pathname];
      if (file) return route.fulfill({ body: file.body, contentType: file.type });
      if (url.pathname in json) return route.fulfill({ json: json[url.pathname] });
      const doc = /^\/(?:page|api\/outboxes\/ob1\/file)\/(.+)$/.exec(url.pathname);
      if (doc && PAGES[doc[1]]) return route.fulfill({ body: PAGES[doc[1]].body, contentType: PAGES[doc[1]].type });
      return route.fulfill({ status: 404, body: "" });
    });
    await context.routeWebSocket(/\/pty/, () => {});
    await context.addInitScript(
      ({ uuid, theme }) => {
        if (window.top !== window) return;
        localStorage.setItem("eigenform:term:tabs:v1", JSON.stringify([{ uuid, label: "demo", cwd: "/srv/app" }]));
        localStorage.setItem("eigenform:term:artifact:v1", "1");
        localStorage.setItem("eigenform:term:theme:v2", theme.id);
        localStorage.setItem("eigenform:term:theme:custom:v1", JSON.stringify(theme));
      },
      { uuid: UUID, theme: THEMES[app] },
    );

    const page = await context.newPage();
    page.on("pageerror", (e) => console.error("page error:", e));
    const loaded = page.waitForEvent("requestfinished", (r) => r.url().includes(name));
    await page.goto(`${ORIGIN}/`);
    await loaded;
    assert.equal(await page.evaluate(() => document.documentElement.style.colorScheme), app, "the app theme applied");

    const frame = page.locator(pane === "brief" ? "iframe.outbox-brief" : ".artifact-pane > iframe.artifact-frame");
    const text = frame.contentFrame().locator(name.endsWith(".svg") ? "text" : "p");
    await text.waitFor();
    const path = process.env.SCREENSHOT_DIR && join(process.env.SCREENSHOT_DIR, `${pane}-${name}-app-${app}-os-${os}.png`);
    const png = await text.screenshot({ path: path || undefined });

    return await page.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const ctx = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      const { data } = ctx.getImageData(0, 0, image.width, image.height);
      const linear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      let min = 1;
      let max = 0;
      for (let i = 0; i < data.length; i += 4) {
        const l =
          0.2126 * linear(data[i] / 255) + 0.7152 * linear(data[i + 1] / 255) + 0.0722 * linear(data[i + 2] / 255);
        min = Math.min(min, l);
        max = Math.max(max, l);
      }
      return (max + 0.05) / (min + 0.05);
    }, png.toString("base64"));
  } finally {
    await context.close();
  }
}

for (const pane of ["artifact", "brief"] as const) {
  for (const name of Object.keys(PAGES)) {
    // A brief is always HTML.
    if (pane === "brief" && name.endsWith(".svg")) continue;
    test(`${pane}: ${name} is readable in every theme`, async () => {
      for (const app of ["dark", "light"] as const) {
        for (const os of ["dark", "light"] as const) {
          const ratio = await renderedContrast(pane, name, app, os);
          assert.ok(ratio >= 4.5, `app ${app}, OS ${os}: contrast ${ratio.toFixed(2)}`);
        }
      }
    });
  }
}
