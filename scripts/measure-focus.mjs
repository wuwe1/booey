// Headful measurement (macOS): what keeps a background agent tab alive, and what
// takes focus from the person. Not part of `npm run check`: it opens real windows
// and switches apps, so a human runs it (`node scripts/measure-focus.mjs`) after a
// Chrome bump and compares with docs/booey-design.md §17.5.
//
// Raw Chromium (the pinned playwright-core build, none of Playwright's flags) over
// --remote-debugging-port, which is fine for a measurement. A tiny extension
// (written to the profile dir) reads chrome.windows/chrome.tabs and makes the
// extension-side tabs/windows. "Another app" is whatever app was in front when
// the script started (your terminal); the script switches back to it with `open -a`.
import { execSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const front = () =>
  execSync("lsappinfo info -only name `lsappinfo front`")
    .toString()
    .replace(/.*="?|"?\s*$/gs, "");
const OTHER = front();
const toOther = async () => {
  execSync(`open -a ${JSON.stringify(OTHER)}`);
  await sleep(1200);
};
const log = (...a) => console.log(...a);

const PAGE = `<!doctype html><title>agent</title><body style="font:20px sans-serif">
<p id=plain>plain text</p>
<a id=blank href="/p?blank" target=_blank>blank link</a><br><br>
<button id=tab onclick="window.open('/p?tab')">window.open tab</button><br><br>
<button id=pop onclick="window.open('/p?pop','_blank','popup,width=400,height=300')">window.open popup</button>`;
const srv = createServer((q, r) => {
  r.setHeader("content-type", "text/html");
  r.end(q.url === "/agent" ? PAGE : `<title>${q.url}</title>${q.url}`);
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;

const dir = mkdtempSync(join(tmpdir(), "booey-measure-"));
const ext = join(dir, "probe-ext");
mkdirSync(ext);
writeFileSync(
  join(ext, "manifest.json"),
  JSON.stringify({
    manifest_version: 3,
    name: "probe",
    version: "1",
    background: { service_worker: "sw.js" },
    permissions: ["tabs"],
  }),
);
writeFileSync(
  join(ext, "sw.js"),
  "self.state = async () => (await chrome.windows.getAll({ populate: true })).map((w) => ({ id: w.id, focused: w.focused, type: w.type, state: w.state, active: (w.tabs.find((t) => t.active) || {}).url, n: w.tabs.length }));",
);
const proc = spawn(
  process.env.BOOEY_CHROME ?? chromium.executablePath(),
  [
    `--user-data-dir=${join(dir, "profile")}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--use-mock-keychain",
    "--password-store=basic",
    "--window-size=900,700",
    "--window-position=80,80",
    `--load-extension=${ext}`,
    `--disable-extensions-except=${ext}`,
    `${base}/p?user`,
  ],
  { stdio: "ignore" },
);
process.on("exit", () => proc.kill());
const portFile = join(dir, "profile", "DevToolsActivePort");
while (!existsSync(portFile)) await sleep(100);
const [port, path] = readFileSync(portFile, "utf8").trim().split("\n");
const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
await new Promise((r) => {
  ws.onopen = r;
});
let nextId = 1;
const waiting = new Map();
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  const w = d.id && waiting.get(d.id);
  if (!w) return;
  waiting.delete(d.id);
  d.error ? w.no(new Error(d.error.message)) : w.ok(d.result);
};
const cdp = (method, params = {}, sessionId) =>
  new Promise((ok, no) => {
    const id = nextId++;
    waiting.set(id, { ok, no });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "TIMEOUT")]);
const pages = async () =>
  (await cdp("Target.getTargets")).targetInfos.filter((t) => t.type === "page");
const attach = async (targetId) =>
  (await cdp("Target.attachToTarget", { targetId, flatten: true })).sessionId;
const evalIn = async (s, expression) =>
  (await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, s)).result
    .value;
const windowOf = async (targetId) =>
  (await cdp("Browser.getWindowForTarget", { targetId })).windowId;

await sleep(800);
const user = (await pages()).find((t) => t.url.endsWith("?user"));

const W1 = await windowOf(user.targetId);
// x1: a background tab in the person's window W1. x2: the active tab of its own window W2.
const x1 = (await cdp("Target.createTarget", { url: `${base}/agent`, background: true })).targetId;
const x2 = (
  await cdp("Target.createTarget", { url: `${base}/agent`, newWindow: true, background: true })
).targetId;
const X1 = await attach(x1);
const X2 = await attach(x2);
const W2 = await windowOf(x2);
await cdp("Browser.setWindowBounds", {
  windowId: W2,
  bounds: { left: 80, top: 80, width: 900, height: 700 },
});
const workerOf = async () =>
  (await cdp("Target.getTargets")).targetInfos.find(
    (t) => t.type === "service_worker" && t.url.endsWith("/sw.js"),
  );
let sw = await workerOf();
while (!sw) {
  await sleep(200);
  sw = await workerOf();
}
const SW = await attach(sw.targetId);
const state = async () =>
  (await evalIn(SW, "state()"))
    .map((w) => {
      const name =
        w.id === W1 ? "W1(person)" : w.id === W2 ? "W2(agent)" : `NEW ${w.type}/${w.state}`;
      return `${name}${w.focused ? "*focused" : ""} active=${(w.active || "").replace(base, "")} tabs=${w.n}`;
    })
    .join(" | ");
const showPerson = async () => {
  await cdp("Target.activateTarget", { targetId: user.targetId });
  await sleep(1500);
};
await showPerson();

// ---- 1. Visibility of an agent tab, with and without focus emulation ----
const PROBE = `new Promise(res => {
  let raf = 0, tmo = 0; const t0 = performance.now();
  const r = () => { raf++; if (performance.now() - t0 < 1000) requestAnimationFrame(r); }; requestAnimationFrame(r);
  const t = () => { tmo++; if (performance.now() - t0 < 1000) setTimeout(t, 0); }; setTimeout(t, 0);
  setTimeout(() => res({ vis: document.visibilityState, focus: document.hasFocus(), raf, tmo }), 1100);
})`;
async function measure(name, s) {
  log(`\n[${name}]`);
  for (const emu of [false, true]) {
    await cdp("Emulation.setFocusEmulationEnabled", { enabled: emu }, s);
    await sleep(300);
    const p = await within(evalIn(s, PROBE), 6000);
    const t0 = Date.now();
    const shot = await within(
      cdp("Page.captureScreenshot", { format: "png" }, s).then(
        () => `${Date.now() - t0}ms`,
        (e) => e.message,
      ),
      5000,
    );
    const row =
      p === "TIMEOUT"
        ? p
        : `${p.vis} focus=${p.focus} raf/s=${p.raf} timers/s=${p.tmo} shot=${shot}`;
    log(`  ${emu ? "emulation:   " : "no emulation:"} ${row}`);
  }
}
await measure("background tab, its window in front", X1);
await cdp("Target.activateTarget", { targetId: x2 });
await sleep(1500);
await measure("background tab, its window fully covered by another Chrome window", X1);
await showPerson();
await measure("active tab of a window fully covered by the person's window", X2);
await cdp("Browser.setWindowBounds", { windowId: W2, bounds: { windowState: "minimized" } });
await sleep(1500);
await measure("active tab of a minimized window", X2);
await cdp("Browser.setWindowBounds", { windowId: W1, bounds: { windowState: "minimized" } });
await sleep(1500);
await measure("background tab of a minimized window", X1);
await cdp("Browser.setWindowBounds", { windowId: W1, bounds: { windowState: "normal" } });
await cdp("Browser.setWindowBounds", { windowId: W2, bounds: { windowState: "normal" } });
await cdp("Browser.setWindowBounds", {
  windowId: W2,
  bounds: { left: 1000, top: 80, width: 600, height: 500 },
});

// ---- 2. What an action takes: page-opened tabs, extension-opened tabs/windows ----
const keep = new Set([user.targetId, x1, x2]);
async function click(s, sel, modifiers) {
  const r = await evalIn(
    s,
    `(() => { const b = document.querySelector('${sel}').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`,
  );
  for (const type of ["mousePressed", "mouseReleased"])
    await cdp(
      "Input.dispatchMouseEvent",
      { type, x: r.x, y: r.y, button: "left", clickCount: 1, modifiers },
      s,
    );
}
async function trial(label, act) {
  for (const personElsewhere of [false, true]) {
    for (const t of await pages())
      if (!keep.has(t.targetId))
        await cdp("Target.closeTarget", { targetId: t.targetId }).catch(() => {});
    await showPerson();
    if (personElsewhere) await toOther();
    const before = [front(), await state()];
    await act();
    await sleep(1500);
    log(`\n[${label}; the person ${personElsewhere ? `in ${OTHER}` : "in W1"}]`);
    log(
      `  front app: ${before[0]} → ${front()}\n  before: ${before[1]}\n  after:  ${await state()}`,
    );
  }
}
for (const [s, where] of [
  [X1, "agent tab in W1"],
  [X2, "agent tab in W2"],
]) {
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true }, s);
  await trial(`${where}: click on text (opens nothing)`, () => click(s, "#plain", 0));
  await trial(`${where}: click target=_blank`, () => click(s, "#blank", 0));
  await trial(`${where}: click → window.open(url)`, () => click(s, "#tab", 0));
  await trial(`${where}: click → window.open popup`, () => click(s, "#pop", 0));
  await trial(`${where}: Meta+click target=_blank`, () => click(s, "#blank", 4));
  await trial(`${where}: Meta+click → window.open(url)`, () => click(s, "#tab", 4));
}
const viaExt = (expr) => () => evalIn(SW, expr);
await trial(
  "extension: tabs.create({active:false}) in W1",
  viaExt(
    `chrome.tabs.create({ url: "${base}/p?ext", active: false, windowId: ${W1} }).then(() => 1)`,
  ),
);
await trial(
  "extension: tabs.create({active:false}) in W2",
  viaExt(
    `chrome.tabs.create({ url: "${base}/p?ext", active: false, windowId: ${W2} }).then(() => 1)`,
  ),
);
await trial(
  "extension: windows.create({focused:false})",
  viaExt(
    `chrome.windows.create({ url: "${base}/p?ext", focused: false, left: 120, top: 120, width: 600, height: 400 }).then(() => 1)`,
  ),
);
await trial(
  "extension: windows.create({state:'minimized'})",
  viaExt(`chrome.windows.create({ url: "${base}/p?ext", state: "minimized" }).then(() => 1)`),
);

await toOther();
ws.close();
srv.close();
log("\ndone");
process.exit(0);
