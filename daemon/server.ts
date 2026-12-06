// The daemon: one process, many browsers (docs/design.md §1).
// Three routes, the same for every caller (agent, CLI, client, the popup):
//   POST /run                         a script (args, lib, since, lease); the transcript and values
//   GET  /log?browser=&since=&wait=   the facts themselves, long-polled; cursors are boot.seq
//   GET  /status                      a projection: browsers, their link, their tabs
// plus POST /shutdown, and the extension's WS at /ext.
//
//   node daemon/server.ts [port]

import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type WebSocket, WebSocketServer } from "ws";
import type { TabId } from "../core/facts.ts";
import { Browser } from "./browser.ts";
import { HEARTBEAT_MS } from "./config.ts";
import { BooeyError, ERRORS } from "./errors.ts";
import { type Daemon, type Lease, type RunBody, run } from "./run.ts";
import { DEFAULT_PORT, type ExtMsg, type Hello, PROTOCOL_VERSION } from "./wire.ts";

export function createDaemon(): {
  daemon: Daemon;
  http: ReturnType<typeof createServer>;
  /** Drop every browser's link and stop listening: as a process that ends. */
  close(): Promise<void>;
} {
  const browsers = new Map<string, Browser>();
  const handles = new Map<string, { browser: Browser; tab: TabId }>();
  const byTab = new Map<Browser, Map<TabId, string>>();
  let handleN = 0;
  let runN = 0;
  const hellos = new Set<() => void>();
  const boot = randomUUID().slice(0, 8);
  const daemon: Daemon = {
    boot,
    browsers,
    leases: new Map<string, Lease>(),
    handleOf(b, tab) {
      let m = byTab.get(b);
      if (!m) {
        m = new Map();
        byTab.set(b, m);
      }
      let h = m.get(tab);
      if (!h) {
        h = `t${++handleN}`;
        m.set(tab, h);
        handles.set(h, { browser: b, tab });
      }
      return h;
    },
    byHandle: (h) => handles.get(h),
    nextRun: () => ++runN,
    nextHello: (signal) =>
      new Promise((done) => {
        if (signal.aborted) return done(false);
        const end = (v: boolean) => () => {
          hellos.delete(arrived);
          signal.removeEventListener("abort", gone);
          done(v);
        };
        const arrived = end(true);
        const gone = end(false);
        hellos.add(arrived);
        signal.addEventListener("abort", gone, { once: true });
      }),
  };

  const http = createServer((req, res) => {
    route(req, res).catch((e) => {
      const be =
        e instanceof BooeyError
          ? e
          : new BooeyError("INTERNAL", e instanceof Error ? e.message : String(e));
      json(res, ERRORS[be.code].http, {
        error: be.message,
        code: be.code,
        retriable: ERRORS[be.code].retriable,
      });
    });
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/run") {
      // The caller going away stops the run at its next line boundary.
      const gone = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) gone.abort();
      });
      const { status, reply } = await run(daemon, (await bodyOf(req)) as RunBody, gone.signal);
      return json(res, status, reply);
    }
    if (req.method === "GET" && url.pathname === "/log") {
      const sel = url.searchParams.get("browser");
      const b = [...browsers.values()].find((x) => sel === null || x.id === sel || x.label === sel);
      if (!b) throw new BooeyError("NO_BROWSER", "no such browser");
      // A cursor is boot.seq; one from another process reads from the start, reset.
      const cur = /^([\w-]+)\.(\d+)$/.exec(url.searchParams.get("since") ?? "");
      const reset = !!cur && cur[1] !== boot;
      const since = cur && !reset ? Number(cur[2]) : 0;
      const wait = Math.min(Number(url.searchParams.get("wait") ?? 0), 30_000);
      const limit = Number(url.searchParams.get("limit") ?? 500);
      const r = await b.log.read(since, reset ? 0 : wait, limit);
      return json(res, 200, { ...r, head: `${boot}.${r.head}`, reset });
    }
    if (req.method === "GET" && url.pathname === "/status") {
      return json(res, 200, {
        version: PROTOCOL_VERSION,
        browsers: [...browsers.values()].map((b) => ({
          id: b.id,
          label: b.label,
          up: b.up,
          paused: b.paused,
          head: `${boot}.${b.log.mark()}`,
          agentWindow: b.world.agentWindow,
          tabs: [...b.world.tabs.values()]
            .filter((t) => t.owned)
            .map((t) => ({
              handle: daemon.handleOf(b, t.tab),
              url: t.page.url || t.url,
              title: t.title,
            })),
        })),
      });
    }
    if (req.method === "POST" && url.pathname === "/shutdown") {
      json(res, 200, { ok: true });
      setTimeout(() => process.kill(process.pid, "SIGTERM"), 50);
      return;
    }
    throw new BooeyError("NOT_FOUND", `${req.method} ${url.pathname}`);
  }

  const wss = new WebSocketServer({ server: http, path: "/ext" });
  wss.on("connection", (ws: WebSocket) => {
    let browser: Browser | null = null;
    const ping = setInterval(() => ws.send(JSON.stringify({ type: "ping" })), HEARTBEAT_MS);
    ws.on("message", (raw) => {
      let m: ExtMsg;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      if ("type" in m && m.type === "hello") return hello(ws, m);
      browser?.receive(m);
    });
    ws.on("close", () => {
      clearInterval(ping);
      browser?.disconnect(ws);
    });
    function hello(ws: WebSocket, h: Hello): void {
      if (h.version !== PROTOCOL_VERSION || !h.browser) {
        ws.close(4000, `protocol ${h.version} is not ${PROTOCOL_VERSION}`);
        return;
      }
      let b = browsers.get(h.browser);
      if (!b) {
        b = new Browser(h.browser, h);
        browsers.set(h.browser, b);
      }
      browser = b;
      b.connect(ws, h);
      for (const wake of [...hellos]) wake();
    }
  });
  const close = () =>
    new Promise<void>((done) => {
      for (const c of wss.clients) c.terminate();
      http.close(() => done());
    });
  return { daemon, http, close };
}

function bodyOf(req: IncomingMessage): Promise<unknown> {
  return new Promise((ok, no) => {
    let s = "";
    req.on("data", (c) => {
      s += c;
    });
    req.on("end", () => {
      try {
        ok(s ? JSON.parse(s) : {});
      } catch {
        no(new BooeyError("BAD_REQUEST", "the body is not JSON"));
      }
    });
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

if (import.meta.main) {
  const port = Number(process.argv[2] ?? process.env.BOOEY_PORT ?? DEFAULT_PORT);
  const pidFile = `/tmp/booey-${port}.pid`;
  const { http } = createDaemon();
  // The pid file is written only once the port is ours: a start that lost the
  // race to bind claims nothing.
  http.on("error", (e) => {
    console.error(`booey daemon: ${e.message}`);
    process.exitCode = 1;
  });
  http.listen(port, "127.0.0.1", () => {
    writeFileSync(pidFile, `${process.pid}\n`);
    console.log(`booey daemon on :${port} (pid ${process.pid})`);
  });
  const stop = () => {
    rmSync(pidFile, { force: true });
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
