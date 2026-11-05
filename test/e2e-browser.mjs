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
import { RelayClient } from "../clients/ts/index.ts";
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

  // L3 against a real page: a same-tag sibling inserted above the target shifts
  // its sibling-index XPath onto the neighbour.
  const relay = new RelayClient({ base: `http://127.0.0.1:${port}` });
  const html = `<title>booey-l3</title>
    <ul id=list>${["A", "B", "C"].map((x) => `<li><button class=add onclick="this.dataset.clicked=1">Add ${x}</button></li>`).join("")}</ul>
    <div>${'<button class=buy onclick="this.dataset.clicked=1">Buy</button>'.repeat(2)}</div>
    <span id=cart-count role=status>Cart (1)</span>`;
  await page.goto(`data:text/html,${encodeURIComponent(html)}`);
  const l3 = await until(async () =>
    (await relay.tabs()).find((t) => String(t.title).includes("booey-l3")),
  );
  await relay.attach(l3.tabId);
  const clicked = () =>
    relay.evalFn(l3.tabId, () =>
      [...document.querySelectorAll("button[data-clicked]")].map((b) => b.textContent),
    );
  const snap = await relay.snapshot(l3.tabId);
  const refOf = (text, name) =>
    [...text.matchAll(/^\s*e(\d+) button "([^"]*)"/gm)]
      .filter((m) => m[2] === name)
      .map((m) => Number(m[1]));
  const [idxB] = refOf(snap.text, "Add B");
  ok("snapshot gives the target button a ref", idxB > 0, snap.text);
  ok("a live region's text shows in the snapshot", snap.text.includes('"Cart (1)"'), snap.text);
  await relay.eval(
    l3.tabId,
    `document.getElementById("list").insertAdjacentHTML("afterbegin", '<li><button class=add onclick="this.dataset.clicked=1">Add X</button></li>')`,
  );
  const moved = await relay.act(l3.tabId, [{ index: idxB, method: "click" }]);
  console.log("  act on the shifted index:", JSON.stringify(moved[0]));
  ok(
    "act by an index whose XPath now names the neighbour clicks the meant button",
    JSON.stringify(await clicked()) === '["Add B"]',
    JSON.stringify(await clicked()),
  );
  ok("...by healing, not by trusting level 1", moved[0].healed === true, JSON.stringify(moved[0]));
  const cached = (await relay.snapshotRead(l3.tabId)).snapshot.text;
  const buy = refOf(snap.text, "Buy");
  const buyTargets = (
    await relay.act(
      l3.tabId,
      buy.map((index) => ({ index, method: "hover" })),
    )
  ).map((r) => r.target);
  ok(
    "identical twins share an elementHash in a real page",
    buy.length === 2 && buyTargets[0].elementHash === buyTargets[1].elementHash,
    JSON.stringify(buyTargets),
  );
  const twinAct = await relay.act(l3.tabId, [
    {
      method: "click",
      xpath: "/html[1]/body[1]/div[1]/button[9]",
      elementHash: buyTargets[0].elementHash,
      fingerprint: buyTargets[0].fingerprint,
    },
  ]);
  console.log("  act needing a heal among twins:", JSON.stringify(twinAct[0]));
  ok("a heal among twins defers to inference", twinAct[0].needsInference === true);
  ok(
    "...and clicks neither twin",
    !(await clicked()).includes("Buy"),
    JSON.stringify(await clicked()),
  );
  ok(
    "...and the cached snapshot still names Add B by the same ref",
    refOf(cached, "Add B")[0] === idxB,
    cached,
  );
} finally {
  await ctx?.close().catch(() => {});
  await daemon.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(`PASS=${PASS} FAIL=${FAIL}`);
process.exit(FAIL ? 1 : 0);
