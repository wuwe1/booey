// booey daemon — embeddable factory. See ../docs/SPEC.md for the protocol.
//
// `createDaemon()` builds the whole daemon (HTTP router + /ext WS server +
// heartbeat) and returns a handle you can `close()`. It installs no signal
// handlers and never calls process.exit — that is the entry point's job
// (daemon/server.ts). A consumer that wants the daemon in-process (no separate
// node process) imports this directly:
//
//   import { createDaemon } from "@wuwe1/booey/daemon";
//   const d = await createDaemon({ port: 9224 });
//   // ... talk to 127.0.0.1:9224 over HTTP (e.g. booey({ port: 9224 })) ...
//   await d.close();
//
// The HTTP surface is four routes: POST /run (every command), GET /events (a
// tab's event log, long-polled), GET /status, POST /shutdown; plus POST /act
// until U8 moves the L3 heal into the client. A thrown BooeyError becomes its
// status and body (errors.ts); every failure is non-2xx. The debugger attaches
// on first use.

import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { type ActTab, act } from "./act.ts";
import { ACTIONABLE_MS, EVENTS_WAIT_MAX_MS, HEARTBEAT_MS, NO_DATA_TIMEOUT_MS } from "./config.ts";
import { BooeyError } from "./errors.ts";
import { parseCursor, readEvents } from "./events.ts";
import type { Status } from "./run/ast.ts";
import { runRequest } from "./run/run.ts";
import { Registry, type Tab } from "./state.ts";
import { DEFAULT_PORT, PROTOCOL_VERSION } from "./wire.ts";

export interface DaemonOptions {
  /** TCP port to bind. Default `DEFAULT_PORT` (9224). */
  port?: number;
  /** Interface to bind. Default `127.0.0.1` (same-host trust; do not widen). */
  host?: string;
  /** Where diagnostics go. Default a timestamped console.error logger. */
  log?: (...args: any[]) => void;
  /**
   * What `POST /shutdown` does. The standalone entry passes `() => process.exit(0)`;
   * omitted (the embedded case) ⇒ `/shutdown` closes the daemon without touching
   * the host process.
   */
  onShutdown?: () => void;
}

export interface Daemon {
  registry: Registry;
  httpServer: http.Server;
  wss: WebSocketServer;
  port: number;
  /** Stop the heartbeat, close every ext connection, and free the port. */
  close(): Promise<void>;
}

/** The package's version: package.json sits one level up in the repo, two in dist/. */
const PACKAGE_VERSION = (() => {
  const here = dirname(fileURLToPath(import.meta.url));
  const file = [
    resolve(here, "..", "package.json"),
    resolve(here, "..", "..", "package.json"),
  ].find(existsSync);
  try {
    return String(JSON.parse(readFileSync(file ?? "", "utf8")).version);
  } catch {
    return "unknown";
  }
})();

function defaultLog(...args: any[]): void {
  console.error(`[booey ${new Date().toISOString()}]`, ...args);
}

/**
 * Build and start the daemon. Resolves once it is listening; rejects if the port
 * is taken (`EADDRINUSE`) or the socket otherwise fails to bind.
 */
export function createDaemon(opts: DaemonOptions = {}): Promise<Daemon> {
  const port = opts.port ?? DEFAULT_PORT;
  const host = opts.host ?? "127.0.0.1";
  const log = opts.log ?? defaultLog;
  const registry = new Registry(log);
  let boundPort = port;

  // ---- http helpers ----

  function readBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const s = Buffer.concat(chunks).toString("utf8");
        if (!s) return resolve({});
        try {
          resolve(JSON.parse(s));
        } catch {
          reject(new BooeyError("BAD_REQUEST", "invalid json body"));
        }
      });
      req.on("error", reject);
    });
  }

  function sendJson(res: http.ServerResponse, code: number, body: any): void {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  /** One tab's view for L3 (daemon/act.ts): the few Tab operations it uses. */
  function actTab(tab: Tab): ActTab {
    return {
      ready: () => tab.ready(),
      cdp: tab.cdpCall(),
      refs: tab.refs,
      sessionOf: (targetId) => tab.sessionOf(targetId),
      capture: () => tab.capture(),
      actionableMs: ACTIONABLE_MS,
    };
  }

  function status(): Status {
    return {
      version: PACKAGE_VERSION,
      protocol: PROTOCOL_VERSION,
      port: boundPort,
      boot: registry.boot,
      browsers: [...registry.browsers.values()].map((b) => ({
        id: b.id,
        label: b.label,
        connected: b.connected,
        tabs: b.tabs.size,
        attached: [...b.tabs.values()].filter((t) => t.attachment).map((t) => t.handle),
        stats: b.stats && {
          matchedEvents: b.stats.matched,
          filteredEvents: b.stats.filtered,
          droppedEvents: b.stats.shed,
        },
      })),
    };
  }

  // ---- routing ----

  async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://localhost:${port}`);
    const method = (req.method ?? "GET").toUpperCase();
    const path = url.pathname;

    if (method === "GET" && path === "/status") return sendJson(res, 200, status());
    if (method === "POST" && path === "/shutdown") {
      sendJson(res, 200, { ok: true });
      // Let the response flush first. The standalone entry exits the process; the
      // embedded default just frees the port.
      setTimeout(() => (opts.onShutdown ?? (() => void close()))(), 50);
      return;
    }
    if (method === "POST" && path === "/run") {
      const r = await runRequest(registry, await readBody(req));
      return sendJson(res, r.http, r.body);
    }
    if (method === "GET" && path === "/events") {
      const q = url.searchParams;
      const tab = await registry.tab(q.get("browser"), q.get("tab"));
      const filter = q.get("filter");
      const raw = q.get("cursor");
      const cursor = raw ? parseCursor(raw) : null;
      let re: RegExp | undefined;
      if (filter) {
        try {
          re = new RegExp(filter);
        } catch (e) {
          throw new BooeyError("BAD_REQUEST", `invalid filter regex: ${(e as Error).message}`);
        }
      }
      const waitRaw = q.get("wait");
      if (waitRaw !== null && !/^\d+$/.test(waitRaw))
        throw new BooeyError("BAD_REQUEST", "wait must be a whole number of ms");
      const waitMs = Math.min(Number(waitRaw ?? 0), EVENTS_WAIT_MAX_MS);
      // A caller that hangs up stops the wait: nobody is left to answer.
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      const att = await tab.ensureAttached();
      const page = await readEvents(att.log, registry.boot, cursor, {
        ...(re ? { filter: re } : {}),
        waitMs,
        signal: gone.signal,
      });
      return sendJson(res, 200, page);
    }
    // L3 until U8 moves the heal into clients/ts/heal.ts.
    if (method === "POST" && path === "/act") {
      const body = await readBody(req);
      if (!Array.isArray(body.actions))
        throw new BooeyError("BAD_REQUEST", "actions must be an array");
      const tab = actTab(await registry.tab(body.browser, body.tab));
      return sendJson(res, 200, { ok: true, result: { results: await act(tab, body.actions) } });
    }

    throw new BooeyError("NOT_FOUND", `no route ${method} ${path}`);
  }

  // ---- bootstrap ----

  const httpServer = http.createServer((req, res) => {
    handleHttp(req, res).catch((e) => {
      const err =
        e instanceof BooeyError
          ? e
          : new BooeyError("INTERNAL", (e as Error)?.message || String(e));
      if (err.code === "INTERNAL") log("unhandled http error:", e);
      try {
        sendJson(res, err.http, err.body());
      } catch {
        /* response already sent */
      }
    });
  });

  const wss = new WebSocketServer({ server: httpServer, path: "/ext" });

  wss.on("connection", (ws, req) => {
    const addr = req.socket.remoteAddress;
    if (addr !== "127.0.0.1" && addr !== "::1" && addr !== "::ffff:127.0.0.1") {
      log(`rejecting non-local ws from ${addr}`);
      ws.close(4001, "local only");
      return;
    }
    registry.accept(ws);
    log("ext connected (awaiting hello)");
  });

  // Heartbeat / liveness across all connections. unref so it never, on its own,
  // keeps an embedding host process alive.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const link of registry.links) {
      if (now - link.lastSeen > NO_DATA_TIMEOUT_MS) {
        log(`[${link.name}] silent > ${NO_DATA_TIMEOUT_MS / 1000}s, closing`);
        link.close(4003, "silent");
        continue;
      }
      try {
        link.send({ type: "ping" });
      } catch {
        /* will be cleaned up on close */
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  async function close(): Promise<void> {
    clearInterval(heartbeat);
    registry.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    const closed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
    // server.close() only stops accepting and then waits for existing sockets to
    // end on their own — an idle HTTP keep-alive (e.g. a fetch client's pooled
    // connection) would hold it open indefinitely. Force them shut so close()
    // reliably frees the port.
    httpServer.closeAllConnections?.();
    await closed;
  }

  return new Promise<Daemon>((resolve, reject) => {
    // Until it is listening, a bind failure (EADDRINUSE) is the caller's to
    // handle. The `ws` server re-emits the http server's bind error on the wss
    // instance too, so both sources must be covered or an unhandled 'error' event
    // crashes the process; `settled` dedupes the double-fire.
    let settled = false;
    const onEarlyError = (e: Error) => {
      if (settled) return;
      settled = true;
      clearInterval(heartbeat);
      try {
        wss.close();
      } catch {
        /* nothing bound yet */
      }
      reject(e);
    };
    httpServer.once("error", onEarlyError);
    wss.once("error", onEarlyError);
    httpServer.listen(port, host, () => {
      if (settled) return;
      settled = true;
      httpServer.removeListener("error", onEarlyError);
      wss.removeListener("error", onEarlyError);
      httpServer.on("error", (e) => log("http server error:", e));
      wss.on("error", (e) => log("ws server error:", e));
      // Report the actual bound port — matters when the caller passed 0 (pick any
      // free port), which an embedder reasonably might.
      const addr = httpServer.address();
      boundPort = addr && typeof addr === "object" ? addr.port : port;
      log(`daemon up :${boundPort} (ws path /ext), protocol v${PROTOCOL_VERSION}`);
      resolve({ registry, httpServer, wss, port: boundPort, close });
    });
  });
}
