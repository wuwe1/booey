// Bench adapters: the one place that knows a checkout's client API. Scenarios in
// test/bench.mjs speak only the ops below, so the same scenario measures any
// version. The adapter is picked by the checkout's package major; a checkout with
// no adapter is an error, never a skip.
//
// make({ lib, base, browser, rec, cli, root }) returns:
//   browsers()                  -> connected browsers        uncounted setup only
//   tabs()                      -> [{ tab, url }]            uncounted setup only
//   open(url)                   -> tab                       new tab, ready to read
//   findTab(re)                 -> tab                       first tab whose URL matches
//   eval(tab, fn)               -> value of fn() in the page
//   settle(tab)                 -> after an action, the page stopped changing
//   capture(tab, re, trigger)   -> [{ url, status, body, json }] for responses that
//                                  match `re` after running `trigger` in the page
//   screenshot(tab)             -> PNG bytes
//   reachFrames(tab)            -> later snapshots and clicks cover cross-site iframes
//   snapshot(tab, phase?)       -> Snap
//   click(tab, ref)             -> clicks the element a snapshot named; throws if not done
//   detach(tab) / close(tab)
//   cli.open(url) -> tab, cli.eval(tab, expr) -> value, cli.snapshot(tab) -> Snap,
//   cli.click(tab, ref)
//
// Snap = { text, nodes, refs(role, name) -> ref[] }. A ref is whatever this
// version's snapshot hands a caller to act on; scenarios only pass it back.
// v3 spans two snapshot shapes (indexedText + selectorMap, then text + refs),
// two /act shapes (by index, then by ref), then /run (a click that settles in
// the daemon), then the daemon's waits (`wait --idle`, `net --bodies`); the
// adapter reads whichever the checkout answers and speaks whichever it takes.
// `rec.time(phase, fn)` records a phase; each op names its own phases.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** v3 before the one-tree snapshot printed `[12]<button …>name</button>`. */
const INDEXED_TEXT = /^\s*\*?\[\d+\]</m;
/** Since: `e52 button "Add to cart"`. */
const REF_LINE = /^\s*((?:f\d+)?e\d+) (\S+)(?: ("(?:[^"\\]|\\.)*"))?/gm;

function refsInText(text, role, name) {
  return [...text.matchAll(REF_LINE)]
    .filter((m) => m[2] === role && JSON.parse(m[3] ?? '""').includes(name))
    .map((m) => m[1]);
}

function v3({ lib, base, browser, rec, cli }) {
  const relay = new lib.RelayClient({ base, browser });
  // /act took {index} (the number in a main-frame ref) while snapshots were cached.
  const byIndex = "snapshotRead" in lib.RelayClient.prototype;
  // Since /run: a click settles in the daemon, settled() is `wait --idle` there,
  // and Network is always recorded (no `net` subscription to ask for).
  const hasRun = "run" in lib.RelayClient.prototype;
  // Since the daemon's waits: the client's own event fold is gone, and a
  // capture is one /run.
  const daemonWaits = !("collectNetRecords" in lib);
  const tabOf = (info) => ({ tabId: info.tabId, attached: false });
  // v3 has attach-before-send: the first op on a tab pays for it, as a caller would.
  const ready = async (tab, opts) => {
    if (tab.attached) return;
    await rec.time("attach", () => relay.attach(tab.tabId, opts));
    tab.attached = true;
  };
  const snapOf = (raw) =>
    typeof raw.text === "string" ? textSnapOf(raw.text) : indexedSnapOf(raw);
  const indexedSnapOf = (raw) => ({
    text: raw.indexedText,
    nodes: raw.nodes.length,
    refs(role, name) {
      const indexOf = new Map(Object.entries(raw.selectorMap).map(([i, m]) => [m.id, Number(i)]));
      return lib
        .nodesByRole(raw, role, name)
        .map((n) => indexOf.get(n.id))
        .filter((i) => i !== undefined);
    },
  });
  const textSnapOf = (text) => ({
    text,
    nodes: undefined,
    refs: (role, name) =>
      INDEXED_TEXT.test(text)
        ? [
            ...text.matchAll(new RegExp(`\\[(\\d+)\\]<${role}[^>\\n]*>\\s*${escapeRe(name)}`, "g")),
          ].map((m) => Number(m[1]))
        : refsInText(text, role, name),
  });
  /** One /act draft for a snapshot's ref, in the shape this checkout's /act takes. */
  const draft = (ref) => {
    if (typeof ref === "number") return { index: ref };
    if (!byIndex) return { ref };
    if (ref.startsWith("f"))
      throw new Error(`act failed: v3 /act has no index for frame ref ${ref}`);
    return { index: Number(ref.slice(1)) };
  };
  const cliTab = async (tab) => {
    if (tab.attached) return;
    await cli(["attach", String(tab.tabId)]);
    tab.attached = true;
  };
  return {
    browsers: () => relay.browsers(),
    tabs: async () => (await relay.tabs()).map((t) => ({ tab: tabOf(t), url: t.url })),
    open: async (url) => tabOf(await rec.time("openTab", () => relay.openTab(url))),
    findTab: async (re) => tabOf(await rec.time("findTab", () => relay.findTab(re))),
    async eval(tab, fn) {
      await ready(tab);
      return await rec.time("eval", () => relay.evalFn(tab.tabId, fn));
    },
    async settle(tab) {
      await ready(tab);
      await rec.time("settled", () => relay.settled(tab.tabId));
    },
    async capture(tab, re, trigger) {
      await ready(tab, hasRun ? {} : { events: ["net"] });
      if (daemonWaits) {
        // The first matching response to a request the trigger started, then
        // idle (the rest of its burst), then every matching record with its body.
        const steps = [
          { cmd: "eval", js: `(${trigger})()` },
          { cmd: "wait", cond: { response: re.source } },
          { cmd: "wait", cond: { idle: true } },
          { cmd: "net", filter: re.source, bodies: true, max: 50_000_000 },
        ];
        const r = await rec.time("capture", () => relay.run(steps, { tab: tab.tabId }));
        if (!r.ok) throw new Error(`capture failed: ${r.text}`);
        return r.steps[3].result.records.filter((x) => x.body != null);
      }
      await rec.time("click", () => relay.evalFn(tab.tabId, trigger));
      return await rec.time("capture", () => relay.captureResponses(tab.tabId, re));
    },
    async screenshot(tab) {
      await ready(tab);
      return await rec.time("screenshot", () => relay.screenshot(tab.tabId));
    },
    // v3 reaches out-of-process iframes only through flat sessions, opted into at attach.
    async reachFrames(tab) {
      await rec.time("attach", () => relay.attach(tab.tabId, { sessions: true }));
      tab.attached = true;
    },
    async snapshot(tab, phase = "snapshot") {
      await ready(tab);
      return snapOf(await rec.time(phase, () => relay.snapshot(tab.tabId)));
    },
    async click(tab, ref) {
      await ready(tab);
      if (hasRun) {
        const r = await rec.time("act", () => relay.run(`click ${ref}`, { tab: tab.tabId }));
        if (!r.ok) throw new Error(`act failed: ${r.text}`);
        return r.steps[0];
      }
      const action = { ...draft(ref), method: "click" };
      const acted = await rec.time("act", () => relay.act(tab.tabId, [action]));
      if (!acted[0]?.ok) throw new Error(`act failed: ${JSON.stringify(acted)}`);
      return acted[0];
    },
    detach: (tab) => relay.detach(tab.tabId),
    close: (tab) => relay.closeTab(tab.tabId),
    cli: {
      open: async (url) => tabOf(JSON.parse(await cli(["open", url]))),
      async eval(tab, expr) {
        await cliTab(tab);
        return JSON.parse(await cli(["eval", String(tab.tabId), expr])).value;
      },
      async snapshot(tab) {
        await cliTab(tab);
        return textSnapOf(await cli(["snapshot", String(tab.tabId)]));
      },
      async click(tab, ref) {
        await cliTab(tab);
        const d = draft(ref);
        const acted = JSON.parse(
          await cli(["act", String(tab.tabId), `${d.ref ?? d.index} click`]),
        );
        if (!acted[0]?.ok) throw new Error(`act failed: ${JSON.stringify(acted)}`);
        return acted[0];
      },
    },
  };
}

/**
 * v4: `booey()` and `/run`. A tab is a BooeyTab (its `.handle` is what the CLI
 * takes). Attach is implicit, Network is always recorded, settle and waits are
 * the daemon's, and cross-site frames are always reached.
 */
function v4({ lib, base, browser, rec, cli, root }) {
  const b = lib.booey({ port: Number(new URL(base).port), autoStart: false, browser });
  // The character budget was `max` until it became `chars` (a count it never was).
  const grammar = readFileSync(join(root, "daemon/run/commands.ts"), "utf8");
  const whole = { [grammar.includes('chars: "int"') ? "chars" : "max"]: 50_000_000 };
  const ok = (r, what) => {
    if (!r.ok) throw new Error(`${what} failed: ${r.text}`);
    return r;
  };
  const onTab = (tab, steps, phase) =>
    rec.time(phase, () => b.run(steps, { tab: tab.handle })).then((r) => ok(r, phase));
  /** A snap step's body in a CLI transcript: the lines under the ✓, unindented. */
  const cliSnapText = (out) =>
    out
      .split("\n")
      .slice(1)
      .filter((l) => !l.startsWith("-- "))
      .map((l) => l.replace(/^ {2}/, ""))
      .join("\n");
  return {
    browsers: async () => (await b.status()).browsers.filter((x) => x.connected),
    tabs: async () => (await b.tabs()).map((t) => ({ tab: { handle: t.tab }, url: t.url })),
    open: (url) => rec.time("open", () => b.open(url)),
    findTab: (re) => rec.time("findTab", () => b.tab(re)),
    async eval(tab, fn) {
      const r = await onTab(tab, [{ cmd: "eval", js: `(${fn})()`, ...whole }], "eval");
      return r.steps[0].result.value;
    },
    async settle(tab) {
      await onTab(tab, [{ cmd: "wait", cond: { idle: true } }], "settled");
    },
    async capture(tab, re, trigger) {
      // One script, as an agent would write it: the trigger, the first matching
      // response it caused, the rest of its burst, then every match with its body.
      const r = await onTab(
        tab,
        [
          { cmd: "eval", js: `(${trigger})()` },
          { cmd: "wait", cond: { response: re.source } },
          { cmd: "wait", cond: { idle: true } },
          { cmd: "net", filter: re.source, bodies: true, ...whole },
        ],
        "capture",
      );
      return r.steps[3].result.records.filter((x) => x.body != null);
    },
    async screenshot(tab) {
      const r = await onTab(tab, [{ cmd: "shot" }], "screenshot");
      return readFileSync(r.steps[0].result.path);
    },
    async reachFrames() {},
    async snapshot(tab, phase = "snapshot") {
      const r = await onTab(tab, [{ cmd: "snap" }], phase);
      const text = r.steps[0].result.text;
      return { text, nodes: undefined, refs: (role, name) => refsInText(text, role, name) };
    },
    async click(tab, ref) {
      return (await onTab(tab, [{ cmd: "click", ref }], "act")).steps[0];
    },
    detach: (tab) => b.run([{ cmd: "detach" }], { tab: tab.handle }),
    close: (tab) => b.run([{ cmd: "close" }], { tab: tab.handle }),
    cli: {
      async open(url) {
        return { handle: JSON.parse(await cli(["open", url, "--json"])).tab.tab };
      },
      async eval(tab, expr) {
        return JSON.parse(await cli(["eval", expr, "-t", tab.handle, "--json"])).steps[0].result
          .value;
      },
      async snapshot(tab) {
        const text = cliSnapText(await cli(["snap", "-t", tab.handle]));
        return { text, nodes: undefined, refs: (role, name) => refsInText(text, role, name) };
      },
      async click(tab, ref) {
        const r = JSON.parse(await cli(["click", ref, "-t", tab.handle, "--json"]));
        return ok(r, "act").steps[0];
      },
    },
  };
}

const ADAPTERS = { 3: v3, 4: v4 };

/** The adapter for the checkout at `root`, by its package major. */
export function adapterFor(root) {
  const { name, version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const major = Number.parseInt(version, 10);
  const make = ADAPTERS[major];
  if (!make) throw new Error(`no bench adapter for ${name}@${version} (${root})`);
  return { major, make };
}
