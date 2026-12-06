// The daemon's lifetime, with no browser: it ends when idle, a request in
// flight keeps it, /shutdown drains, handles are never reused, and a client
// replaces a daemon that runs older code (and only older).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

process.env.BOOEY_BROWSER_WAIT_MS = "600";
const { createDaemon } = await import("../daemon/server.ts");
const { codeId } = await import("../daemon/code.ts");
const { booey } = await import("../clients/ts/index.ts");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Opts = NonNullable<Parameters<typeof createDaemon>[0]>;
const started: { close(): Promise<void> }[] = [];
after(() => Promise.all(started.map((d) => d.close())));
async function start(o: Opts) {
  const d = createDaemon(o);
  started.push(d);
  await new Promise<void>((r) => d.http.listen(0, "127.0.0.1", r));
  const port = (d.http.address() as { port: number }).port;
  return { ...d, port, url: `http://127.0.0.1:${port}` };
}

/** onExit as a promise, and whether it has fired yet. */
function exits() {
  let fire!: (why: string) => void;
  const e = {
    fired: false,
    p: new Promise<string>((r) => {
      fire = r;
    }),
    onExit: (why: string) => {
      e.fired = true;
      fire(why);
    },
  };
  return e;
}

const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, sleep(ms).then(() => assert.fail(`not within ${ms}ms`))]);

/** A run that waits for a browser that never comes: in flight for BOOEY_BROWSER_WAIT_MS. */
const slowRun = (url: string) =>
  fetch(`${url}/run`, {
    method: "POST",
    body: JSON.stringify({ script: "open http://x.invalid/" }),
  }).then(async (r) => ((await r.json()) as { code?: string }).code);

test("an idle daemon ends by itself", async () => {
  const e = exits();
  const d = await start({ idleMs: 100, onExit: e.onExit });
  assert.equal(await within(e.p, 2000), "idle");
  await assert.rejects(fetch(`${d.url}/status`), "it stopped listening");
});

test("a request in flight keeps an idle daemon until it is answered", async () => {
  const e = exits();
  const d = await start({ idleMs: 100, onExit: e.onExit });
  const run = slowRun(d.url);
  await sleep(400);
  assert.ok(!e.fired, "still there 4 idle periods into a run that waits 600ms");
  assert.equal((await fetch(`${d.url}/status`)).status, 200, "and still taking new requests");
  assert.equal(await run, "NO_BROWSER");
  assert.equal(await within(e.p, 2000), "idle");
});

test("/shutdown drains: no new connection, the run in flight is answered, then it ends", async () => {
  const e = exits();
  const d = await start({ onExit: e.onExit });
  const run = slowRun(d.url);
  await sleep(100);
  const asked = await fetch(`${d.url}/shutdown`, { method: "POST" });
  assert.equal(asked.status, 200);
  await assert.rejects(fetch(`${d.url}/status`), "a new request finds the port closed");
  await sleep(200);
  assert.ok(!e.fired, "still there while the run waits");
  assert.equal(await run, "NO_BROWSER", "the run in flight still got its answer");
  assert.equal(await within(e.p, 2000), "shutdown");
});

test("tab handles continue from the last daemon's", async () => {
  const seen: number[] = [];
  const d = await start({ lastHandle: 41, onHandle: (n) => seen.push(n) });
  // biome-ignore lint/suspicious/noExplicitAny: any key stands for a browser here
  assert.equal(d.daemon.handleOf({} as any, 7), "t42");
  assert.deepEqual(seen, [42]);
  await d.close();
});

// ---- the handoff, between processes ----

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise((r) => s.close(r));
  return port;
}

/** A copy of the daemon's code, one byte different, every file dated `when`. */
function copyTree(when: Date): string {
  const dir = mkdtempSync(join(tmpdir(), "booey-code-"));
  for (const d of ["core", "lang", "daemon"])
    cpSync(join(ROOT, d), join(dir, d), { recursive: true });
  cpSync(join(ROOT, "package.json"), join(dir, "package.json"));
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
  const f = join(dir, "daemon/code.ts");
  writeFileSync(f, `${readFileSync(f, "utf8")}// another version\n`);
  const walk = (p: string): void => {
    utimesSync(p, when, when);
    if (statSync(p).isDirectory()) for (const n of readdirSync(p)) walk(join(p, n));
  };
  for (const d of ["core", "lang", "daemon"]) walk(join(dir, d));
  return dir;
}

async function spawnDaemon(dir: string, port: number) {
  const p = spawn(process.execPath, [join(dir, "daemon/server.ts"), String(port)], {
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(`http://127.0.0.1:${port}/status`).then(
        () => true,
        () => false,
      )
    )
      return p;
    await sleep(50);
  }
  assert.fail("the copied daemon did not start");
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function cleanup(port: number, dir: string) {
  await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST" }).catch(() => {});
  await sleep(200);
  for (const x of ["pid", "log", "handles", "marks.json"])
    rmSync(`/tmp/booey-${port}.${x}`, { force: true });
  rmSync(dir, { recursive: true, force: true });
}

test("a client replaces a daemon that runs older code, and starts its own", async () => {
  const port = await freePort();
  const dir = copyTree(new Date("2020-01-01"));
  const old = await spawnDaemon(dir, port);
  try {
    const st = (await booey({ port }).status()) as { code: { id: string } };
    assert.equal(st.code.id, codeId().id, "the daemon now runs this client's code");
    for (let i = 0; i < 40 && alive(old.pid!); i++) await sleep(50);
    assert.ok(!alive(old.pid!), "the old daemon ended");
  } finally {
    old.kill();
    await cleanup(port, dir);
  }
});

test("a client leaves a daemon that runs newer code alone", async () => {
  const port = await freePort();
  const dir = copyTree(new Date(Date.now() + 86_400_000));
  const newer = await spawnDaemon(dir, port);
  try {
    const st = (await booey({ port }).status()) as { code: { id: string } };
    assert.equal(st.code.id, codeId(dir).id, "still the newer daemon");
    assert.ok(alive(newer.pid!));
  } finally {
    newer.kill();
    await cleanup(port, dir);
  }
});
