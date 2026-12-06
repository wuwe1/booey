// The v5 daemon: one process, many browsers (docs/booey-design.md §17.2).
// Three routes, the same for every caller (agent, CLI, client, the popup):
//   POST /run                         a script; the transcript
//   GET  /log?browser=&since=&wait=   the facts themselves, long-polled
//   GET  /status                      a projection: browsers, their link, their tabs
// plus POST /shutdown, and the extension's WS at /ext.
//
//   node v5/daemon/server.ts [port]

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type WebSocket, WebSocketServer } from "ws";
import { HEARTBEAT_MS } from "../../daemon/config.ts";
import { BooeyError, ERRORS } from "../../daemon/errors.ts";
import type { TabId } from "../core/facts.ts";
import { DEFAULT_PORT, type ExtMsg, type Hello, PROTOCOL_VERSION } from "../wire.ts";
import { Browser } from "./browser.ts";
import { type Daemon, type RunBody, run } from "./run.ts";

export function createDaemon(): { daemon: Daemon; http: ReturnType<typeof createServer> } {
  const browsers = new Map<string, Browser>();
  const handles = new Map<string, { browser: Browser; tab: TabId }>();
  const byTab = new Map<Browser, Map<TabId, string>>();
  let handleN = 0;
  let runN = 0;
  const daemon: Daemon = {
    browsers,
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
      const { status, reply } = await run(daemon, (await bodyOf(req)) as RunBody);
      return json(res, status, reply);
    }
    if (req.method === "GET" && url.pathname === "/log") {
      const sel = url.searchParams.get("browser");
      const b = [...browsers.values()].find((x) => sel === null || x.id === sel || x.label === sel);
      if (!b) throw new BooeyError("NO_BROWSER", "no such browser");
      const since = Number(url.searchParams.get("since") ?? 0);
      const wait = Math.min(Number(url.searchParams.get("wait") ?? 0), 30_000);
      const limit = Number(url.searchParams.get("limit") ?? 500);
      return json(res, 200, await b.log.read(since, wait, limit));
    }
    if (req.method === "GET" && url.pathname === "/status") {
      return json(res, 200, {
        version: PROTOCOL_VERSION,
        browsers: [...browsers.values()].map((b) => ({
          id: b.id,
          label: b.label,
          up: b.up,
          paused: b.paused,
          head: b.log.mark(),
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
      setTimeout(() => process.exit(0), 50);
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
    }
  });
  return { daemon, http };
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
  const port = Number(process.argv[2] ?? DEFAULT_PORT);
  const { http } = createDaemon();
  http.listen(port, "127.0.0.1", () => console.log(`booey v5 daemon on :${port}`));
}
