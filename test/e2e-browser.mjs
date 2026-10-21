// Hermetic real-browser test: own daemon on a free port + own headless Chromium
// (temp profile) with a port-baked copy of the extension. Never touches 9224.
// Needs Playwright's Chromium; fails (exit 1) when none is found: a test that
// didn't run must never read as a pass.
//
//   node test/e2e-browser.mjs        (npm run test:e2e)
//   BOOEY_CHROME=<binary> BOOEY_PLAYWRIGHT=<playwright-core entry> to override
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDaemon } from "../daemon/create.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let PASS = 0;
let FAIL = 0;
function ok(name, cond, detail = "") {
  if (cond) PASS++;
  else FAIL++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${!cond && detail ? ` — ${detail}` : ""}`);
}

async function loadPlaywright() {
  const cands = [process.env.BOOEY_PLAYWRIGHT, "playwright-core", "playwright"].filter(Boolean);
  for (const c of cands) {
    try {
      return await import(c.startsWith("/") ? pathToFileURL(c).href : c);
    } catch {}
  }
  return null;
}

function findChrome() {
  if (process.env.BOOEY_CHROME) return process.env.BOOEY_CHROME;
  const cache = join(homedir(), "Library/Caches/ms-playwright");
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache)
    .filter((n) => n.startsWith("chromium-"))
    .sort()
    .reverse()) {
    const p = join(
      cache,
      d,
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    );
    if (existsSync(p)) return p;
  }
  return null;
}

const pw = await loadPlaywright();
const chrome = findChrome();
if (!pw || !chrome) {
  console.error(
    `FAIL e2e-browser: ${!pw ? "playwright-core" : "Chromium"} not found. ` +
      "Set BOOEY_PLAYWRIGHT=<playwright-core entry> / BOOEY_CHROME=<binary>, " +
      "or install them (npx playwright install chromium).",
  );
  process.exit(1);
}
const { chromium } = pw.chromium ? pw : pw.default;

const scratch = mkdtempSync(join(tmpdir(), "booey-e2e-"));
const daemon = await createDaemon({ port: 0, log: () => {} });
const port = daemon.httpServer.address().port;
let ctx;
try {
  ok("daemon is on a free port, not 9224", port !== 9224, String(port));

  const prep = spawnSync(
    process.execPath,
    [
      join(ROOT, "cli/booey.ts"),
      "ext",
      "prepare",
      "--port",
      String(port),
      "--out",
      join(scratch, "ext"),
    ],
    { encoding: "utf8" },
  );
  const extDir = prep.stdout.trim();
  ok(
    "`ext prepare` prints the dir",
    prep.status === 0 && extDir === join(scratch, "ext"),
    prep.stderr,
  );
  ok(
    "booey.json carries the port",
    JSON.parse(readFileSync(join(extDir, "booey.json"), "utf8")).port === port,
  );
  ok("repo extension/ left untouched", !existsSync(join(ROOT, "extension/booey.json")));

  ctx = await chromium.launchPersistentContext(join(scratch, "profile"), {
    executablePath: chrome,
    headless: true,
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto("data:text/html,<title>booey-e2e</title><h1>hi</h1>");

  const get = async (path) => (await fetch(`http://127.0.0.1:${port}${path}`)).json();
  const until = async (fn) => {
    for (let i = 0; i < 100; i++) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  };
  const browsers = await until(async () => {
    const b = await get("/browsers");
    return (b.browsers || b).length ? b : null;
  });
  ok("browser appears in /browsers", !!browsers, "none connected");
  const list = browsers ? browsers.browsers || browsers : [];
  console.log("  browsers:", JSON.stringify(list));
  const tabs = await until(async () => {
    const t = await get("/tabs");
    const arr = t.tabs || t;
    return arr.some((x) => String(x.title).includes("booey-e2e")) ? arr : null;
  });
  ok("navigated tab appears in /tabs", !!tabs, "tab not listed");
  console.log("  tabs:", JSON.stringify(tabs));
} finally {
  await ctx?.close().catch(() => {});
  await daemon.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(`PASS=${PASS} FAIL=${FAIL}`);
process.exit(FAIL ? 1 : 0);
