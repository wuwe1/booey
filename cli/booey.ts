#!/usr/bin/env node
// booey CLI: argv → client.run, plus the daemon, the extension, and a doctor.
//
//   booey run [-t t7] [-b shopA] [--timeout ms] [--max-out N] [--json] '<script>' | -f file | -
//   booey <command> [args] [-t t7] [-b shopA] [--json]    # = booey run '<command> args'
//   booey daemon start|stop|status · booey ext path|prepare|zip · booey doctor
//
// Every command takes --port N (else $BOOEY_PORT, else 9224). The first command
// that needs the daemon starts it when nothing answers on the port.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { REST_COMMANDS, type StepCmd } from "../daemon/run/ast.ts";
import { DEFAULT_PORT } from "../daemon/wire.ts";
import { exit } from "./exit.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

// Two layouts: the repo (cli/ next to daemon/, .ts) and the package (dist/cli/
// next to dist/daemon/, .js). The extension ships uncompiled at the package root.
const firstExisting = (...paths: string[]) => paths.find((p) => existsSync(p)) ?? paths.at(-1)!;
const PARSE_MODULE = firstExisting(
  resolve(HERE, "..", "daemon", "run", "parse.ts"),
  resolve(HERE, "..", "daemon", "run", "parse.js"),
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

/** Print a run (or why nothing ran) and exit: 0 ok, 1 a step failed, 2 the script did not parse. */
async function execute(script: string, opts: { timeoutMs?: number; maxOut?: number }) {
  const client = booey({ port: g.port });
  let r: RunResult;
  try {
    r = await client.run(script, {
      ...(g.tab ? { tab: g.tab } : {}),
      ...(g.browser ? { browser: g.browser } : {}),
      ...opts,
    });
  } catch (e) {
    if (!(e instanceof BooeyError)) throw e;
    if (g.json) {
      const { message: error, code, retriable, errors } = e;
      console.log(JSON.stringify({ error, code, retriable, ...(errors ? { errors } : {}) }));
    } else if (e.errors?.length)
      for (const x of e.errors)
        console.error(`booey: ${e.code} line ${x.line} col ${x.col}: ${x.message}`);
    else console.error(`booey: ${e.code} ${e.message}`);
    process.exitCode = e.code === "BAD_SCRIPT" ? 2 : 1;
    return;
  }
  console.log(g.json ? JSON.stringify(r) : r.text);
  process.exitCode = r.ok ? 0 : 1;
}

async function run(argv: string[]) {
  let timeoutMs: number | undefined;
  let maxOut: number | undefined;
  let script: string | undefined;
  const num = (v: string | undefined, name: string) =>
    v !== undefined && /^\d+$/.test(v) ? Number(v) : fail(`run: ${name} wants a whole number`);
  const setScript = (src: string) => {
    if (script !== undefined) fail("run: give one script (a quoted argument, -f file, or -)");
    script = src;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") {
      // Loaded only here: every other CLI process would pay for the grammar's imports.
      const { helpText } = await import(PARSE_MODULE);
      console.log(`booey run [-t t7] [-b shopA] [--timeout ms] [--max-out N] [--json] '<script>' | -f file | -

One command per line; # comments; "double quotes" group. Commands:
${helpText()}`);
      return;
    }
    if (a === "--timeout") timeoutMs = num(argv[++i], a);
    else if (a === "--max-out") maxOut = num(argv[++i], a);
    else if (a === "-f") setScript(readFileSync(argv[++i] ?? fail("run: -f needs a file"), "utf8"));
    else if (a === "-") setScript(readFileSync(0, "utf8"));
    else if (/^-\S+$/.test(a)) fail(`run: unknown flag ${a}`);
    else setScript(a);
  }
  if (script === undefined) fail("run: no script; booey run --help");
  await execute(script, {
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(maxOut ? { maxOut } : {}),
  });
}

/** `booey click e5` → the script line `click e5`, each argument quoted when it would read differently. */
function sugarLine(command: string, argv: string[]): string {
  if (REST_COMMANDS.has(command as StepCmd)) return [command, ...argv].join(" ");
  const quote = (t: string) =>
    t !== "" && !/\s/.test(t) && !/^["#]/.test(t) ? t : `"${t.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  return [command, ...argv.map((t) => (t.startsWith("--") ? t : quote(t)))].join(" ");
}

// ---- daemon ----

async function statusOf(port: number) {
  try {
    return await booey({ port, autoStart: false }).status();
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
    const started = await startDaemon(port);
    console.log(JSON.stringify({ running: true, pid: pidOf(port), ...started }));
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
  const connected = s?.browsers.filter((b) => b.connected) ?? [];
  const problems: string[] = [];
  if (!s)
    problems.push(
      `no daemon on :${g.port}; any booey command starts one (or \`booey daemon start\`)`,
    );
  else if (bundled !== null && s.protocol !== bundled)
    problems.push(
      `the daemon speaks protocol v${s.protocol} but the bundled extension speaks v${bundled}: ` +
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
        version: s?.version ?? null,
        protocolVersion: s?.protocol ?? null,
      },
      browsers: connected.map((b) => ({ id: b.id, label: b.label, tabs: b.tabs })),
      problems,
    }),
  );
  if (problems.length) process.exitCode = 1;
}

const HELP = `booey: drive your logged-in browsers (see docs/SPEC.md)

  booey run [-t t7] [-b shopA] [--timeout ms] [--max-out N] [--json] '<script>' | -f file | -
      one command per line; prints ✓ ✗ - lines and a "-- t4 shopA <url> <title>" trailer.
      exit 1: a step failed; exit 2: the script did not parse. booey run --help lists the commands.
  booey <command> [args] [-t t7] [-b shopA] [--json]
      one line: the same as booey run '<command> args' (booey tabs, booey snap -t t4, ...)
  booey daemon start|stop|status     the first command starts it anyway
  booey ext path                     the dir to "Load unpacked" in chrome://extensions
  booey ext prepare [--out dir]      a copy that dials --port; prints the dir
  booey ext zip [out.zip]
  booey doctor                       daemon / extension / protocol-version check

  -t (--tab) also reads BOOEY_TAB, -b (--browser) BOOEY_BROWSER; --port N (or BOOEY_PORT,
  default 9224).`;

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
  await (Object.hasOwn(main, cmd) ? main[cmd]!() : execute(sugarLine(cmd, args), {}));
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
