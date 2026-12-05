/**
 * booey client.
 *
 *   caller ──HTTP──▶ daemon ──WS──▶ extension ──chrome.debugger──▶ tab
 *
 * One verb does the work: `run` sends a script (or the same commands as `Step`
 * objects) to `POST /run`. Everything else here is a typed shortcut over it.
 * The daemon binds 127.0.0.1 and has no auth (same-host trust). When nothing
 * answers on the port, the first call starts the daemon (detached; pid and log
 * in /tmp/booey-<port>.{pid,log}).
 *
 *   const b = booey();
 *   const r = await b.run("tabs");              // step failures come back as data
 *   const tab = await b.open("https://shop.example/");
 *   const title = await tab.eval(() => document.title);
 *   await tab.do({ cmd: "click", ref: "e52" });  // throws BooeyError on failure
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ERRORS, type ErrorBody, type ErrorCode } from "../../daemon/errors.ts";
import type { CdpEvent, EventPage, NetRecord } from "../../daemon/events.ts";
import type { Fingerprint } from "../../daemon/page/refs.ts";
import type {
  ActReceipt,
  ResponseBody,
  ResultOf,
  RunResult,
  Status,
  Step,
  StepOutcome,
  StepResults,
  TabHandle,
  TabSummary,
  Target,
} from "../../daemon/run/ast.ts";
import { DEFAULT_PORT } from "../../daemon/wire.ts";

export type {
  ActReceipt,
  CdpEvent,
  EventPage,
  Fingerprint,
  NetRecord,
  ResponseBody,
  ResultOf,
  RunResult,
  Status,
  Step,
  StepOutcome,
  StepResults,
  TabHandle,
  TabSummary,
  Target,
};

// ---- errors ----

/**
 * A failure, with the daemon's machine-readable code. Branch on `code`, never on
 * the message. `UNREACHABLE` is the client's own: nothing answered on the port
 * and the daemon could not be started (or `autoStart` is off).
 */
export class BooeyError extends Error {
  readonly code: ErrorCode | "UNREACHABLE";
  readonly retriable: boolean;
  /** The HTTP status the daemon answered with; absent when it never answered. */
  readonly status?: number;
  /** BAD_SCRIPT: every problem, with its line and column. */
  readonly errors?: ErrorBody["errors"];
  /** A failed step: the whole run it failed in (later steps skipped). */
  run?: RunResult;

  constructor(body: Pick<ErrorBody, "error" | "code" | "retriable" | "errors">, status?: number);
  constructor(body: { error: string; code: "UNREACHABLE"; retriable: boolean });
  constructor(
    body: { error: string; code: ErrorCode | "UNREACHABLE"; retriable: boolean; errors?: unknown },
    status?: number,
  ) {
    super(body.error);
    this.name = "BooeyError";
    this.code = body.code;
    this.retriable = body.retriable;
    if (status !== undefined) this.status = status;
    if (Array.isArray(body.errors)) this.errors = body.errors as ErrorBody["errors"];
  }
}

/** A failed run's failed step as a BooeyError (the run answered with that step's status). */
function stepError(run: RunResult): BooeyError {
  const bad = run.steps.find((s) => "error" in s);
  const e =
    bad && "error" in bad
      ? new BooeyError(bad.error, ERRORS[bad.error.code]?.http)
      : new BooeyError({ error: run.text, code: "INTERNAL", retriable: false }, 500);
  e.run = run;
  return e;
}

// ---- the daemon process ----

const HERE = dirname(fileURLToPath(import.meta.url));
/** The repo runs the .ts; the package ships dist/ with the same layout in .js. */
const DAEMON_SCRIPT = [
  resolve(HERE, "..", "..", "daemon", "server.ts"),
  resolve(HERE, "..", "..", "daemon", "server.js"),
].find((p) => existsSync(p));

/** Where the daemon on `port` keeps its pid (written by the daemon once it listens) and its log. */
export function daemonFiles(port: number): { pid: string; log: string } {
  return { pid: `/tmp/booey-${port}.pid`, log: `/tmp/booey-${port}.log` };
}

async function answers(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/status`)).ok;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Start the daemon on `port`, detached, logging to /tmp/booey-<port>.log, and
 * resolve once it answers. Two callers racing to start it is fine: the loser
 * cannot bind, exits, and both see the winner answer.
 */
export async function startDaemon(port: number): Promise<{ port: number; log: string }> {
  const { log } = daemonFiles(port);
  if (!DAEMON_SCRIPT)
    throw new BooeyError({
      error: `no daemon script next to the client (${HERE})`,
      code: "UNREACHABLE",
      retriable: false,
    });
  const fd = openSync(log, "a");
  const child = spawn(process.execPath, [DAEMON_SCRIPT, String(port)], {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, BOOEY_PORT: String(port) },
  });
  child.unref();
  closeSync(fd);
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  // A process that is still binding has no event to wait on; 50ms steps, 5s at most.
  for (let i = 0; i < 100; i++) {
    if (await answers(port)) return { port, log };
    if (exited) break;
    await sleep(50);
  }
  if (await answers(port)) return { port, log };
  throw new BooeyError({
    error: `started the daemon on :${port} but it does not answer; see ${log}`,
    code: "UNREACHABLE",
    retriable: true,
  });
}

/** fetch() could not connect at all: nothing listens on the port. */
function refused(e: unknown): boolean {
  const cause = (e as { cause?: { code?: string } })?.cause;
  return cause?.code === "ECONNREFUSED";
}

class Http {
  readonly port: number;
  private readonly autoStart: boolean;
  private starting: Promise<unknown> | null = null;

  constructor(port: number, autoStart: boolean) {
    this.port = port;
    this.autoStart = autoStart;
  }

  private call(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal) {
    return fetch(`http://127.0.0.1:${this.port}${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    });
  }

  /** One request; the daemon started first when nothing listens and autoStart is on. */
  async send<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; json: T }> {
    let res: Response;
    try {
      res = await this.call(method, path, body, signal);
    } catch (e) {
      if (signal?.aborted || !this.autoStart || !refused(e)) throw this.unreachable(e);
      this.starting ??= startDaemon(this.port).finally(() => {
        this.starting = null;
      });
      await this.starting;
      try {
        res = await this.call(method, path, body, signal);
      } catch (e2) {
        throw this.unreachable(e2);
      }
    }
    const text = await res.text();
    try {
      return { status: res.status, json: JSON.parse(text) as T };
    } catch {
      throw new BooeyError(
        {
          error: `daemon ${res.status}: ${text.slice(0, 200)}`,
          code: "INTERNAL",
          retriable: false,
        },
        res.status,
      );
    }
  }

  private unreachable(e: unknown): Error {
    if ((e as Error)?.name === "AbortError") return e as Error;
    return new BooeyError({
      error: `daemon unreachable on :${this.port} (${(e as Error)?.message}); start it with \`booey daemon start\``,
      code: "UNREACHABLE",
      retriable: true,
    });
  }
}

// ---- the client ----

export interface BooeyOptions {
  /** Default: $BOOEY_PORT, else 9224. */
  port?: number;
  /** Start the daemon when nothing answers on the port. Default true. */
  autoStart?: boolean;
  /** Default browser (id or label) for `open`, `tabs`, and `tab(/re/)`. */
  browser?: string;
}

export interface RunOptions {
  /** The run's starting current tab. */
  tab?: string;
  /** Default browser for open, tabs, and tab /re/ (overrides the client's). */
  browser?: string;
  /** The whole run's budget (daemon default 60000). */
  timeoutMs?: number;
  /** The transcript's character budget (daemon default 30000). */
  maxOut?: number;
}

export interface Booey {
  /**
   * Run a script (one command per line) or Step objects. A failed step comes back
   * as data (`ok: false`, later steps skipped); this throws only when nothing ran
   * (BAD_SCRIPT, an unknown starting tab) or the daemon is unreachable.
   */
  run(script: string | Step[], opts?: RunOptions): Promise<RunResult>;
  /** A tab by handle (`t7`), or the one tab whose URL matches (opening `open` when none does). */
  tab(target: string | RegExp, opts?: { browser?: string; open?: string }): Promise<BooeyTab>;
  /** A new background tab, loaded. */
  open(url: string, opts?: { browser?: string }): Promise<BooeyTab>;
  tabs(opts?: { browser?: string }): Promise<TabSummary[]>;
  status(): Promise<Status>;
}

/** A tab on the client side: its handle, and the client to reach it. */
export interface BooeyTab {
  readonly handle: TabHandle;
  /** As the most recent result that named this tab reported it. */
  readonly info: TabSummary;
  run(script: string | Step[]): Promise<RunResult>;
  /** One step on this tab; resolves with its typed result, throws BooeyError when it fails. */
  do<S extends Step>(step: S): Promise<ResultOf<S>>;
  /** Select this tab in its window; `focus` also raises the window (takes OS focus). */
  activate(opts?: { focus?: boolean }): Promise<TabSummary>;
  snap(opts?: {
    ref?: string;
    /** Character budget for the text. */
    chars?: number;
    all?: boolean;
    interactive?: boolean;
    new?: boolean;
    /** Also every ref in scope with its fingerprint (`refs`), whatever the budget kept. */
    fp?: boolean;
  }): Promise<StepResults["snap"]>;
  /**
   * Run a function (shipped as source, so it must be self-contained: pass
   * everything through `args`, which are JSON-serialized) or an expression in
   * the page, and return its value. A page exception throws PAGE_ERROR.
   */
  eval<A extends readonly unknown[], R>(fn: (...args: A) => R, ...args: A): Promise<Awaited<R>>;
  eval<R = unknown>(expression: string): Promise<R>;
  /**
   * Run `during`, wait for the network to go idle (at most `idleCapMs`, then read
   * anyway), and return every finished response matching `urlRe` that started
   * after this call began, with its body. Network is recorded from attach on, so
   * there is nothing to subscribe first. Only `urlRe.source` crosses the wire.
   */
  capture(
    urlRe: RegExp,
    during: () => Promise<unknown>,
    opts?: { idleCapMs?: number },
  ): Promise<Array<NetRecord & ResponseBody>>;
  /**
   * The tab's events, long-polled. Lost events are never silent: a ring
   * overwrite or a link gap yields `{gap: "truncated"}`, a cursor from another
   * attachment or daemon boot yields `{gap: "reset"}`, before the events after it.
   */
  events(opts?: {
    filter?: RegExp;
    cursor?: string;
  }): AsyncIterable<CdpEvent | { gap: "truncated" | "reset" }>;
}

/** Big enough that a value or a response body is never cut (the step default is 4000 chars). */
const WHOLE = 50_000_000;
/** The longest one GET /events parks (the daemon's cap). */
const EVENTS_WAIT_MS = 30_000;

export function booey(opts: BooeyOptions = {}): Booey {
  return new Client(opts);
}

class Client implements Booey {
  readonly http: Http;
  private readonly browser: string | undefined;

  constructor(opts: BooeyOptions) {
    const port = opts.port ?? (Number(process.env.BOOEY_PORT) || DEFAULT_PORT);
    this.http = new Http(port, opts.autoStart ?? true);
    this.browser = opts.browser;
  }

  async run(script: string | Step[], opts: RunOptions = {}): Promise<RunResult> {
    const browser = opts.browser ?? this.browser;
    const { status, json } = await this.http.send<RunResult & Partial<ErrorBody>>("POST", "/run", {
      ...(typeof script === "string" ? { script } : { steps: script }),
      ...(opts.tab === undefined ? {} : { tab: opts.tab }),
      ...(browser === undefined ? {} : { browser }),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      ...(opts.maxOut === undefined ? {} : { maxOut: opts.maxOut }),
    });
    if (Array.isArray(json.steps)) return json;
    throw new BooeyError(json as ErrorBody, status);
  }

  /** One tab-less step; its result, or its failure thrown. */
  async one<S extends Step>(step: S, opts: RunOptions = {}): Promise<ResultOf<S>> {
    const r = await this.run([step], opts);
    const s = r.steps[0];
    if (s && "ok" in s && s.ok) return s.result as ResultOf<S>;
    throw stepError(r);
  }

  async tab(target: string | RegExp, opts: { browser?: string; open?: string } = {}) {
    const step: Step =
      typeof target === "string"
        ? { cmd: "tab", tab: target as TabHandle }
        : { cmd: "tab", url: target.source, ...(opts.open ? { open: opts.open } : {}) };
    const r = await this.one(step, opts.browser ? { browser: opts.browser } : {});
    return new Tab(this, r.tab);
  }

  async open(url: string, opts: { browser?: string } = {}) {
    const r = await this.one({ cmd: "open", url }, opts.browser ? { browser: opts.browser } : {});
    return new Tab(this, r.tab);
  }

  async tabs(opts: { browser?: string } = {}) {
    return (await this.one({ cmd: "tabs" }, opts.browser ? { browser: opts.browser } : {})).tabs;
  }

  async status(): Promise<Status> {
    const { status, json } = await this.http.send<Status & Partial<ErrorBody>>("GET", "/status");
    if (status !== 200) throw new BooeyError(json as ErrorBody, status);
    return json;
  }
}

class Tab implements BooeyTab {
  readonly handle: TabHandle;
  readonly client: Client;
  private last: TabSummary;

  constructor(client: Client, info: TabSummary) {
    this.client = client;
    this.handle = info.tab;
    this.last = info;
  }

  get info(): TabSummary {
    return this.last;
  }

  async run(script: string | Step[]): Promise<RunResult> {
    const r = await this.client.run(script, { tab: this.handle });
    if (r.tab?.tab === this.handle) this.last = r.tab;
    return r;
  }

  async do<S extends Step>(step: S): Promise<ResultOf<S>> {
    const r = await this.run([step]);
    const s = r.steps[0];
    if (s && "ok" in s && s.ok) return s.result as ResultOf<S>;
    throw stepError(r);
  }

  async activate(opts: { focus?: boolean } = {}) {
    return (await this.do({ cmd: "activate", ...(opts.focus ? { focus: true } : {}) })).tab;
  }

  snap(opts: Parameters<BooeyTab["snap"]>[0] = {}) {
    return this.do({ cmd: "snap", ...opts } as Extract<Step, { cmd: "snap" }>);
  }

  async eval(code: string | ((...args: unknown[]) => unknown), ...args: unknown[]) {
    const js =
      typeof code === "string"
        ? code
        : `(${code.toString()})(${args.map((a) => JSON.stringify(a) ?? "undefined").join(",")})`;
    // biome-ignore lint/suspicious/noExplicitAny: the overloads type the value
    return (await this.do({ cmd: "eval", js, chars: WHOLE })).value as any;
  }

  async capture(urlRe: RegExp, during: () => Promise<unknown>, opts: { idleCapMs?: number } = {}) {
    const since = Date.now();
    await during();
    const net: Step = { cmd: "net", filter: urlRe.source, bodies: true, chars: WHOLE };
    let r = await this.run([
      { cmd: "wait", cond: { idle: true }, timeout: opts.idleCapMs ?? 15_000 },
      net,
    ]);
    const idle = r.steps[0];
    if (idle && "error" in idle && idle.error.code === "WAIT_TIMEOUT") r = await this.run([net]);
    if (!r.ok) throw stepError(r);
    const listed = r.steps.at(-1) as { result: Exclude<StepResults["net"], { requestId: string }> };
    // Both clocks are this host's: the daemon stamps a request when its first event lands.
    return listed.result.records.filter(
      (x): x is NetRecord & ResponseBody =>
        x.startedAt >= since && typeof x.body === "string" && !x.failed,
    );
  }

  async *events(opts: { filter?: RegExp; cursor?: string } = {}) {
    let cursor = opts.cursor;
    const stop = new AbortController();
    try {
      for (;;) {
        const q = new URLSearchParams({ tab: this.handle, wait: String(EVENTS_WAIT_MS) });
        if (cursor) q.set("cursor", cursor);
        if (opts.filter) q.set("filter", opts.filter.source);
        const { status, json } = await this.client.http.send<EventPage & Partial<ErrorBody>>(
          "GET",
          `/events?${q}`,
          undefined,
          stop.signal,
        );
        if (status !== 200) throw new BooeyError(json as ErrorBody, status);
        if (json.reset) yield { gap: "reset" as const };
        if (json.truncated) yield { gap: "truncated" as const };
        for (const e of json.events) yield e;
        cursor = json.cursor;
      }
    } finally {
      stop.abort();
    }
  }
}
