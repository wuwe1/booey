#!/usr/bin/env node
// booey CLI: argv → one /run, plus the daemon, the extension, and a doctor.
//
//   booey run [-t t7] [-b shopA] [--arg k=v]... [--args json] [--since cursor] [--json] '<script>' | -f file | -
//   booey <command> [args] [-t t7] [-b shopA] [--json]    # = booey run '<command> args'
//   booey daemon start|stop|status · booey ext path|prepare|zip · booey doctor
//
// Every command takes --port N (else $BOOEY_PORT, else 9225). The first command
// that needs the daemon starts it when nothing answers on the port.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BooeyError,
  booey,
  daemonFiles,
  type RunResult,
  startDaemon,
} from "../clients/ts/index.ts";
import { DEFAULT_PORT } from "../daemon/wire.ts";
import { exit } from "./exit.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

// Two layouts: the repo (cli/ next to lang/, .ts) and the package (dist/cli/
// next to dist/lang/, .js). The extension ships uncompiled at the package root.
const firstExisting = (...paths: string[]) => paths.find((p) => existsSync(p)) ?? paths.at(-1)!;
const PRELUDE_MODULE = firstExisting(
  resolve(HERE, "..", "lang", "prelude.ts"),
  resolve(HERE, "..", "lang", "prelude.js"),
);
const EXTENSION_DIR = firstExisting(
  resolve(HERE, "..", "extension"),
  resolve(HERE, "..", "..", "extension"),
);

/** A usage problem: printed as `booey: <message>` by start's handler, which exits with `code`. */
class CliExit extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

function fail(msg: string, code = 1): never {
  throw new CliExit(msg, code);
}

// ---- global flags: taken out wherever they sit; everything else is the command's ----

interface Global {
  port: number;
  tab: string | undefined;
  browser: string | undefined;
  json: boolean;
  rest: string[];
}

function globals(argv: string[]): Global {
  const g: Global = {
    port: Number(process.env.BOOEY_PORT) || DEFAULT_PORT,
    tab: process.env.BOOEY_TAB || undefined,
    browser: process.env.BOOEY_BROWSER || undefined,
    json: false,
    rest: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = () => argv[++i] ?? fail(`${a} needs a value`);
    if (a === "--port") {
      g.port = Number(value());
      if (!Number.isInteger(g.port) || g.port < 1 || g.port > 65535) fail("--port wants 1-65535");
    } else if (a === "-t" || a === "--tab") g.tab = value();
    else if (a === "-b" || a === "--browser") g.browser = value();
    else if (a === "--json") g.json = true;
    else g.rest.push(a);
  }
  return g;
}

// Set first thing in start(), before anything reads them.
let g: Global = { port: DEFAULT_PORT, tab: undefined, browser: undefined, json: false, rest: [] };
let cmd: string | undefined;
let args: string[] = [];

// ---- run ----

interface RunIn {
  args?: Record<string, unknown>;
  since?: string;
}

// ---- the event window across calls ----
//
// Each CLI call is a process of its own, so the CLI keeps each tab's last mark in
// a file, as a client's Tab keeps it in memory: `booey -t t3 click ...`, then
// `booey -t t3 expect response /x/` sees the click's request.

type Marks = Record<string, string>;

function readMarks(): Marks {
  try {
    return JSON.parse(readFileSync(daemonFiles(g.port).marks, "utf8")) as Marks;
  } catch {
    return {};
  }
}

/** Write through a rename: a concurrent call reads the old file or the new, never half. */
function writeMarks(m: Marks): void {
  const file = daemonFiles(g.port).marks;
  const tmp = `${file}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(m));
  renameSync(tmp, file);
}

function setMark(tab: string, mark: string | undefined): void {
  const m = readMarks();
  if (mark === undefined) delete m[tab];
  else m[tab] = mark;
  writeMarks(m);
}

/** Print a run (or why nothing ran): exit 0 ok, 1 a line failed, 2 the script did not compile. */
async function execute(script: string, o: RunIn = {}) {
  const client = booey({ port: g.port, ...(g.browser ? { browser: g.browser } : {}) });
  const once = async (since: string | undefined) => {
    const opts = { ...(o.args ? { args: o.args } : {}), ...(since ? { since } : {}) };
    return g.tab ? (await client.tab(g.tab)).run(script, opts) : client.run(script, opts);
  };
  const kept = o.since ?? (g.tab ? readMarks()[g.tab] : undefined);
  let r: RunResult;
  try {
    try {
      r = await once(kept);
    } catch (e) {
      // A kept mark from an earlier daemon: refused before any line ran, so
      // running again without it sends nothing twice.
      if (!(e instanceof BooeyError && e.code === "DAEMON_RESTARTED" && !o.since && g.tab)) throw e;
      setMark(g.tab, undefined);
      r = await once(undefined);
    }
  } catch (e) {
    if (!(e instanceof BooeyError)) throw e;
    // A failed line: the run as far as it went is the answer. It moved the window too.
    if (e.run) {
      if (e.run.tab) setMark(e.run.tab.handle, e.run.mark);
      console.log(g.json ? JSON.stringify(e.run) : e.run.text);
      process.exitCode = 1;
      return;
    }
    if (g.json)
      console.log(JSON.stringify({ error: e.message, code: e.code, retriable: e.retriable }));
    else console.error(`booey: ${e.code} ${e.message}`);
    process.exitCode = e.code === "BAD_SCRIPT" ? 2 : 1;
    return;
  }
  if (r.tab) setMark(r.tab.handle, r.mark);
  console.log(g.json ? JSON.stringify(r) : r.text);
}

async function run(argv: string[]) {
  let script: string | undefined;
  const o: RunIn = {};
  const setScript = (src: string) => {
    if (script !== undefined) fail("run: give one script (a quoted argument, -f file, or -)");
    script = src;
  };
  const value = (i: number, a: string) => argv[i] ?? fail(`run: ${a} needs a value`);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") {
      // Loaded only here: every other CLI process would pay for the compiler's imports.
      const { helpText } = await import(PRELUDE_MODULE);
      console.log(`booey run [-t t7] [-b shopA] [--arg k=v]... [--args json] [--since cursor] [--json] '<script>' | -f file | -

One command per line; # comments; "double quotes" group; $name is an argument (--arg),
$N the value of line N. A def block is a new verb for this script.

${helpText()}`);
      return;
    }
    if (a === "--arg") {
      const kv = value(++i, a);
      const eq = kv.indexOf("=");
      if (eq < 1) fail("run: --arg wants name=value");
      o.args = { ...o.args, [kv.slice(0, eq)]: kv.slice(eq + 1) };
    } else if (a === "--args") {
      let v: unknown;
      try {
        v = JSON.parse(value(++i, a));
      } catch {
        fail("run: --args wants a JSON object");
      }
      if (!v || typeof v !== "object" || Array.isArray(v)) fail("run: --args wants a JSON object");
      o.args = { ...o.args, ...(v as object) };
    } else if (a === "--since") o.since = value(++i, a);
    else if (a === "-f") setScript(readFileSync(value(++i, a), "utf8"));
    else if (a === "-") setScript(readFileSync(0, "utf8"));
    else if (/^-\S+$/.test(a)) fail(`run: unknown flag ${a}`);
    else setScript(a);
  }
  if (script === undefined) fail("run: no script; booey run --help");
  await execute(script, o);
}

/** `booey click e5` → the line `click e5`, each argument quoted when it would read differently. */
function sugarLine(command: string, argv: string[]): string {
  // `eval` takes the rest of the line as written.
  if (command === "eval") return [command, ...argv].join(" ");
  const quote = (t: string) =>
    t !== "" && !/[\s"#]/.test(t) ? t : `"${t.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  return [command, ...argv.map((t) => (t.startsWith("--") ? t : quote(t)))].join(" ");
}

// ---- daemon ----

interface Status {
  version: number;
  browsers: { id: string; label: string; up: boolean; paused: boolean; tabs: unknown[] }[];
}

async function statusOf(port: number): Promise<Status | null> {
  try {
    return (await booey({ port, autoStart: false }).status()) as Status;
  } catch {
    return null;
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function pidOf(port: number): number | null {
  try {
    const n = Number(readFileSync(daemonFiles(port).pid, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

async function daemon(sub: string | undefined) {
  const port = g.port;
  if (sub === "status") {
    const s = await statusOf(port);
    console.log(
      JSON.stringify(s ? { running: true, pid: pidOf(port), ...s } : { running: false, port }),
    );
    return;
  }
  if (sub === "start") {
    const s = await statusOf(port);
    if (s)
      return console.log(JSON.stringify({ running: true, already: true, pid: pidOf(port), port }));
    await startDaemon(port);
    console.log(
      JSON.stringify({ running: true, pid: pidOf(port), port, log: daemonFiles(port).log }),
    );
    return;
  }
  if (sub === "stop") {
    const pid = pidOf(port);
    const asked = await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST" })
      .then((r) => r.ok)
      .catch(() => false);
    if (pid && alive(pid) && !asked) process.kill(pid, "SIGTERM");
    for (let i = 0; i < 40 && pid && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    if (pid && !alive(pid)) rmSync(daemonFiles(port).pid, { force: true });
    rmSync(daemonFiles(port).marks, { force: true });
    console.log(JSON.stringify({ stopped: asked || (pid !== null && !alive(pid)), port }));
    return;
  }
  fail(`daemon: expected start|stop|status, got ${sub ?? "(nothing)"}`);
}

// ---- extension ----

function pkgVersion(): string | null {
  try {
    return JSON.parse(readFileSync(resolve(dirname(EXTENSION_DIR), "package.json"), "utf8"))
      .version;
  } catch {
    return null;
  }
}

/** The protocol the bundled extension speaks (its generated wire.gen.js). */
function bundledExtProtocol(): number | null {
  try {
    const src = readFileSync(resolve(EXTENSION_DIR, "wire.gen.js"), "utf8");
    const m = src.match(/PROTOCOL_VERSION\s*=\s*(\d+)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function ext(sub: string | undefined, rest: string[]) {
  if (!sub || sub === "path") return console.log(EXTENSION_DIR);
  if (sub === "zip") {
    const dest = resolve(rest[0] ?? `booey-ext-${pkgVersion() ?? "dev"}.zip`);
    const { status, error } = spawnSync("zip", ["-qr", dest, ".", "-x", ".*", "-x", "__MACOSX/*"], {
      cwd: EXTENSION_DIR,
      stdio: "inherit",
    });
    if (error || status !== 0)
      fail(`ext zip: needs the \`zip\` command (${error?.message ?? `exit ${status}`})`);
    return console.log(dest);
  }
  if (sub === "prepare") {
    // A copy of the extension that dials daemon port N (booey.json beats the default).
    const at = rest.indexOf("--out");
    const dest =
      at >= 0
        ? resolve(rest[at + 1] ?? fail("ext prepare: --out needs a dir"))
        : mkdtempSync(resolve(tmpdir(), "booey-ext-"));
    cpSync(EXTENSION_DIR, dest, { recursive: true });
    writeFileSync(resolve(dest, "booey.json"), `${JSON.stringify({ port: g.port })}\n`);
    return console.log(dest);
  }
  fail(`ext: expected path|zip|prepare, got ${sub}`);
}

// Version drift is this system's characteristic failure: the daemon updates with
// npm, the extension only when a human reloads it. A mismatched extension is
// closed with 4000 and stops reconnecting, which looks like "nothing happens".
async function doctor() {
  const bundled = bundledExtProtocol();
  const s = await statusOf(g.port);
  const connected = s?.browsers.filter((b) => b.up) ?? [];
  const problems: string[] = [];
  if (!s)
    problems.push(
      `no daemon on :${g.port}; any booey command starts one (or \`booey daemon start\`)`,
    );
  else if (bundled !== null && s.version !== bundled)
    problems.push(
      `the daemon speaks protocol v${s.version} but the bundled extension speaks v${bundled}: ` +
        `reload ${EXTENSION_DIR} in every browser (chrome://extensions)`,
    );
  else if (!connected.length)
    problems.push(
      "the daemon is up but no browser is connected: load the extension (booey ext path) and " +
        "check its popup. A protocol mismatch closes the socket with 4000 and the extension " +
        "then stops retrying.",
    );
  console.log(
    JSON.stringify({
      cli: { version: pkgVersion(), root: dirname(EXTENSION_DIR) },
      extension: { dir: EXTENSION_DIR, protocolVersion: bundled },
      daemon: {
        port: g.port,
        running: !!s,
        protocolVersion: s?.version ?? null,
      },
      browsers: connected.map((b) => ({
        id: b.id,
        label: b.label,
        paused: b.paused,
        tabs: b.tabs,
      })),
      problems,
    }),
  );
  if (problems.length) process.exitCode = 1;
}

const HELP = `booey: drive your logged-in browsers (see docs/SPEC.md)

  booey run [-t t7] [-b shopA] [--arg k=v]... [--args json] [--since cursor] [--json] '<script>' | -f file | -
      one command per line; prints ✓ ✗ - lines and a "-- t4 shopA <url> <title>" trailer.
      exit 1: a line failed; exit 2: the script did not compile. booey run --help lists the commands.
      With -t, an event expect looks back to the previous call's last action on that tab
      (its mark is kept in /tmp/booey-<port>.marks.json); --since <cursor> overrides it.
      --json prints the run with each line's value and its mark.
  booey <command> [args] [-t t7] [-b shopA] [--json]
      one line: the same as booey run '<command> args' (booey tabs, booey snap -t t4, ...)
  booey daemon start|stop|status     the first command starts it anyway
  booey ext path                     the dir to "Load unpacked" in chrome://extensions
  booey ext prepare [--out dir]      a copy that dials --port; prints the dir
  booey ext zip [out.zip]
  booey doctor                       daemon / extension / protocol-version check

  -t (--tab) also reads BOOEY_TAB, -b (--browser) BOOEY_BROWSER; --port N (or BOOEY_PORT,
  default 9225).`;

// ---- dispatch ----

const main: Record<string, () => Promise<void> | void> = {
  run: () => run(args),
  daemon: () => daemon(args[0]),
  ext: () => ext(args[0], args.slice(1)),
  doctor,
  help: () => console.log(HELP),
};

async function start(): Promise<void> {
  g = globals(process.argv.slice(2));
  [cmd, ...args] = g.rest;
  if (!cmd || cmd === "-h" || cmd === "--help") return console.log(HELP);
  await (Object.hasOwn(main, cmd) ? main[cmd]!() : execute(sugarLine(cmd, args)));
}

// The one way out (cli/exit.ts): exit only once the output has flushed.
start().then(
  () => exit(Number(process.exitCode ?? 0)),
  (e) => {
    const msg =
      e instanceof BooeyError ? `${e.code} ${e.message}` : (e as Error)?.message || String(e);
    console.error(`booey: ${msg}`);
    return exit(e instanceof CliExit ? e.code : 1);
  },
);
