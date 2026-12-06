// Packaging test: build the tarball, install it the way a consumer would, load
// its extension into real headless Chromium, and drive the daemon, the client
// and the CLI *from inside node_modules*.
//
// This exists because of one hard fact: Node refuses to strip types for files
// under node_modules (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING). The repo
// runs .ts directly, so nothing else here would ever notice a package that
// ships sources instead of dist/, or an export map pointing at a .ts file —
// it would fail only in the consumer, on install day.
//
//   node test/pack.mjs [port]
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG_NAME = "@wuwe1/booey";

let PASS = 0;
let FAIL = 0;
const procs = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function ok(name, cond, detail = "") {
  if (cond) {
    PASS++;
    console.log(`  ok   ${name}`);
  } else {
    FAIL++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${r.status})\n${r.stderr || r.stdout}`);
  }
  return r.stdout.trim();
}

async function pollUntil(fn, tries = 100, gap = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      if (await fn()) return true;
    } catch {}
    await wait(gap); // not shell `sleep` — some sandboxes block it
  }
  return false;
}

// realpath: macOS hands out /var/... which is a symlink to /private/var/...,
// and the CLI resolves the real one — compare like for like.
const tmp = realpathSync(mkdtempSync(resolve(tmpdir(), "booey-pack-")));
const consumer = resolve(tmp, "consumer");
const installed = resolve(consumer, "node_modules", PKG_NAME);

function cleanup() {
  for (const p of procs) {
    try {
      p.kill("SIGKILL");
    } catch {}
  }
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {}
}
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));

console.log("\n=== pack ===");

// 1. pack exactly what `npm publish` would send (this runs `prepare` → build)
const tarball = resolve(
  tmp,
  run("npm", ["pack", "--silent", "--pack-destination", tmp], { cwd: ROOT }),
);

// 2. install it the cheap way: extract into node_modules and drop `ws` beside it.
//    (`npm install <tarball>` would do the same thing plus a network round-trip.)
mkdirSync(installed, { recursive: true });
run("tar", ["-xzf", tarball, "-C", installed, "--strip-components=1"]);
cpSync(resolve(ROOT, "node_modules", "ws"), resolve(consumer, "node_modules", "ws"), {
  recursive: true,
});
writeFileSync(resolve(consumer, "package.json"), JSON.stringify({ type: "module" }) + "\n");

// 3. the tarball carries what a consumer needs — and the extension is one of them
const listed = run("tar", ["-tzf", tarball]).split("\n");
ok(
  "tarball ships dist/",
  listed.some((f) => f.startsWith("package/dist/clients/ts/index.js")),
);
ok(
  "tarball ships .d.ts",
  listed.some((f) => f.endsWith("dist/clients/ts/index.d.ts")),
);
ok("tarball ships extension/", listed.includes("package/extension/manifest.json"));
ok("tarball ships the SPEC", listed.includes("package/docs/SPEC.md"));
ok("tarball ships NO .ts sources", !listed.some((f) => f.endsWith(".ts") && !f.endsWith(".d.ts")));
ok(
  "tarball ships the prelude next to its module",
  listed.includes("package/dist/lang/prelude.booey"),
);

// 3b. the published types never reach `ws`: a strict consumer without @types/ws
//     would fail to compile (it did, once). Walk the client's import closure.
const seen = new Set();
const pending = [resolve(installed, "dist/clients/ts/index.d.ts")];
const wsIn = [];
while (pending.length) {
  const f = pending.pop();
  if (seen.has(f) || !existsSync(f)) continue;
  seen.add(f);
  for (const [, spec] of readFileSync(f, "utf8").matchAll(/from\s+"([^"]+)"/g)) {
    if (spec === "ws") wsIn.push(f.slice(installed.length));
    else if (spec.startsWith("."))
      pending.push(resolve(dirname(f), spec.replace(/\.[jt]s$/, ".d.ts")));
  }
}
ok(
  `the client's .d.ts closure (${seen.size} files) never imports ws`,
  seen.size > 1 && wsIn.length === 0,
  wsIn.join(", "),
);

// 4. the import a consumer actually writes — the type-stripping trap lives here
const imported = spawnSync(
  process.execPath,
  [
    "--input-type=module",
    "-e",
    `import { booey, BooeyError, byText } from "${PKG_NAME}";
     if (typeof booey !== "function" || typeof byText !== "function") throw new Error("no booey");
     if (typeof BooeyError !== "function") throw new Error("no BooeyError");
     console.log("import-ok");`,
  ],
  { cwd: consumer, encoding: "utf8" },
);
ok(
  "import from node_modules works",
  imported.status === 0 && imported.stdout.includes("import-ok"),
  imported.stderr.trim().split("\n")[0],
);

// 5. the CLI, run from inside node_modules, finds the extension and the language
const bin = resolve(installed, "dist", "cli", "booey.js");
const cli = (...args) =>
  spawnSync(process.execPath, [bin, ...args], { cwd: consumer, encoding: "utf8" });
/** The CLI without blocking this process: the page server below lives in it. */
const cliAsync = (...args) =>
  new Promise((res) => {
    const p = spawn(process.execPath, [bin, ...args], { cwd: consumer });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => {
      stdout += d;
    });
    p.stderr.on("data", (d) => {
      stderr += d;
    });
    p.on("exit", (status) => res({ status, stdout, stderr }));
  });
const extPath = run(process.execPath, [bin, "ext", "path"], { cwd: consumer });
ok("`ext path` resolves inside the package", extPath === resolve(installed, "extension"), extPath);
const runHelp = run(process.execPath, [bin, "run", "--help"], { cwd: consumer });
ok(
  "`run --help` prints the primitives and the prelude's verbs from the package",
  runHelp.includes("pointer el:ref") && runHelp.includes("fill el:ref text:string"),
  runHelp.slice(0, 200),
);

// 6. end to end from the installed copy, on a free port: the daemon the CLI
//    starts, the extension `ext prepare` writes, a real browser, the client.
const pages = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end("<title>packed</title><button onclick=\"this.textContent='done'\">Go</button>");
});
await new Promise((r) => pages.listen(0, "127.0.0.1", r));
const site = `http://127.0.0.1:${pages.address().port}`;
const free = await new Promise((res) => {
  const srv = createServer();
  srv.listen(0, "127.0.0.1", () => {
    const { port } = srv.address();
    srv.close(() => res(port));
  });
});
const port = String(free);

const noBrowser = cli("run", "--port", port, `open ${site}/`);
ok(
  "`booey run` on a free port starts the packaged daemon, and says to load the extension",
  noBrowser.status === 1 && /NO_BROWSER.*booey ext path/.test(noBrowser.stderr),
  noBrowser.stdout + noBrowser.stderr,
);

const extDir = resolve(tmp, "ext");
const prepared = cli("ext", "prepare", "--port", port, "--out", extDir);
ok(
  "`ext prepare` writes the packaged extension, dialing this port",
  prepared.status === 0 &&
    JSON.parse(readFileSync(resolve(extDir, "booey.json"), "utf8")).port === free,
  prepared.stderr,
);
const ctx = await chromium.launchPersistentContext(resolve(tmp, "profile"), {
  executablePath: process.env.BOOEY_CHROME ?? chromium.executablePath(),
  headless: true,
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
});
try {
  const joined = await pollUntil(async () => {
    const s = await (await fetch(`http://127.0.0.1:${free}/status`)).json();
    return s.browsers.some((b) => b.up);
  });
  ok("the packaged extension connects (protocol versions agree)", joined);

  const opened = await cliAsync(
    "run",
    "--port",
    port,
    `open ${site}/\nclick --find Go\nexpect text done`,
  );
  ok(
    "`booey run` drives the browser through the packaged daemon",
    opened.status === 0 && opened.stdout.startsWith("✓ open") && opened.stdout.includes("held"),
    opened.stdout + opened.stderr,
  );

  const { booey, Ref } = await import(resolve(installed, "dist/clients/ts/index.js"));
  const c = booey({ port: free, autoStart: false });
  const t = await c.open(`${site}/`);
  const refs = await t.find("Go");
  ok(
    "the packaged client opens, finds and reads",
    refs[0] instanceof Ref && (await t.gettext(refs[0])) === "Go",
    JSON.stringify(refs),
  );

  const doctor = await cliAsync("doctor", "--port", port);
  const report = JSON.parse(doctor.stdout || "{}");
  ok(
    "`doctor` reports a healthy install",
    doctor.status === 0 && report.problems?.length === 0,
    JSON.stringify(report.problems || doctor.stderr),
  );
  ok(
    "`doctor` sees the packaged extension's protocol version",
    report.extension?.protocolVersion === report.daemon?.protocolVersion,
    JSON.stringify({ ext: report.extension, daemon: report.daemon }),
  );
} finally {
  await ctx.close();
  pages.close();
}

const stopped = cli("daemon", "stop", "--port", port);
ok(
  "`booey daemon stop` stops it and takes its pid file",
  stopped.status === 0 &&
    !existsSync(`/tmp/booey-${free}.pid`) &&
    !(await fetch(`http://127.0.0.1:${free}/status`).then(
      () => true,
      () => false,
    )),
  stopped.stdout + stopped.stderr,
);

console.log(`\nPASS=${PASS} FAIL=${FAIL}`);
process.exit(FAIL ? 1 : 0);
