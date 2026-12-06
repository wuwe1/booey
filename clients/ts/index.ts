// The typed client (docs/design.md §13). Control flow stays in the host
// language; each call is one /run of straight-line booey. A method is one line
// (`tab.click(ref)` → `click $a0`), a `batch` is several in one run, and a
// tagged template is a script whose `${}` values are bound as arguments, never
// spliced into the text. The page verbs are typed from sigs.gen.ts (the kernel
// table and the prelude), so a new def is a new typed method after `npm run gen`.

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Fact } from "../../core/facts.ts";
import { type CodeId, codeId } from "../../daemon/code.ts";
import { ERRORS, type ErrorCode } from "../../daemon/errors.ts";
import { DEFAULT_PORT } from "../../daemon/wire.ts";
import { SIGS } from "./sigs.gen.ts";

// ---- values that cross the wire ----

/** An element a snapshot or a find showed: valid in that document only (else 409 STALE_REF). */
export class Ref {
  readonly id: string;
  constructor(id: string) {
    this.id = id;
  }
  toJSON() {
    return { ref: this.id };
  }
  toString() {
    return this.id;
  }
}

/** An element named by its text instead of a ref: `--find` (one match, else 400 AMBIGUOUS_MATCH). */
export class Find {
  readonly text: string;
  readonly role: string | undefined;
  constructor(text: string, role?: string) {
    this.text = text;
    this.role = role;
  }
}

/** `tab.click(byText("Add to cart", "button"))`. */
export const byText = (text: string, role?: string) => new Find(text, role);

/** A line of a batch not run yet: its value, once it runs, is the batch's to hand back. */
export class Pending<T> {
  readonly line: number;
  /** Only for the type: a Pending<string> is not a Pending<Ref[]>. */
  declare readonly _t: T;
  constructor(line: number) {
    this.line = line;
  }
}

export type ClientCode = ErrorCode | "UNREACHABLE";

/** Every failure: the daemon's code, its HTTP status, and the run as far as it went. */
export class BooeyError extends Error {
  readonly code: ClientCode;
  readonly status: number;
  readonly retriable: boolean;
  readonly run: RunResult | undefined;
  constructor(code: ClientCode, message: string, status: number, run?: RunResult) {
    super(message);
    this.name = "BooeyError";
    this.code = code;
    this.status = status;
    this.retriable = code === "UNREACHABLE" || (ERRORS[code as ErrorCode]?.retriable ?? false);
    this.run = run;
  }
}

export interface Step {
  line: number;
  step: string;
  ok: boolean;
  result?: string;
  value?: unknown;
  error?: { code: string; message: string };
  repaired?: string[];
}

export interface RunResult {
  ok: boolean;
  steps: Step[];
  /** Each line's value, read by its type: refs as Ref[], a tab as a Tab. */
  values: unknown[];
  text: string;
  tab: Tab | null;
  /** The last action's mark: pass it as `since` and an event expect looks back to it. */
  mark: string;
}

// ---- the method types, from the signature table ----

type Sigs = typeof SIGS;
type ParamT<T> = T extends "ref"
  ? Ref | Find
  : T extends "string" | "rest"
    ? string
    : T extends "num"
      ? number
      : T extends "bool"
        ? boolean
        : T extends readonly (infer U)[]
          ? U
          : unknown;
type FlagT<T> = T extends "bool"
  ? boolean
  : T extends "num"
    ? number
    : T extends readonly (infer U)[]
      ? U
      : string;
type ResultT<R> = R extends "void"
  ? undefined
  : R extends "string"
    ? string
    : R extends "refs"
      ? Ref[]
      : R extends "num"
        ? number
        : R extends "bool"
          ? boolean
          : unknown;
/** A batch takes an earlier line's Pending wherever it takes a value. */
type Arg<T, B> = B extends true
  ? T | Pending<T> | (T extends Ref | Find ? Pending<Ref[]> : never)
  : T;
type Params<P, B> = P extends readonly [infer H, ...infer R]
  ? H extends { optional: true; type: infer T }
    ? [Arg<ParamT<T>, B>?, ...Params<R, B>]
    : H extends { type: infer T }
      ? [Arg<ParamT<T>, B>, ...Params<R, B>]
      : never
  : [];
type Flags<F> = { -readonly [K in keyof F]?: FlagT<F[K]> };

export interface CallOpts {
  signal?: AbortSignal;
}

export type Methods = {
  [K in keyof Sigs]: (
    ...a: [...Params<Sigs[K]["params"], false>, (Flags<Sigs[K]["flags"]> & CallOpts)?]
  ) => Promise<ResultT<Sigs[K]["result"]>>;
};
export type BatchMethods = {
  [K in keyof Sigs]: (
    ...a: [...Params<Sigs[K]["params"], true>, Flags<Sigs[K]["flags"]>?]
  ) => Pending<ResultT<Sigs[K]["result"]>>;
};
type Resolved<T> =
  T extends Pending<infer R>
    ? R
    : T extends readonly unknown[]
      ? { [I in keyof T]: Resolved<T[I]> }
      : T extends object
        ? { [K in keyof T]: Resolved<T[K]> }
        : T;

// ---- building a line: every value an argument, never text ----

const WORD = /^[A-Za-z][\w-]*$/;

/** One script under construction: its lines and the arguments they name. */
class Script {
  readonly lines: string[] = [];
  readonly args: Record<string, unknown> = {};
  private n = 0;

  /** A value as a token: an earlier line ($N), or a fresh argument ($aN). */
  val(v: unknown): string {
    if (v instanceof Pending) return `$${v.line}`;
    const name = `a${this.n++}`;
    this.args[name] = wire(v);
    return `$${name}`;
  }

  /** `name params... flags...` from the signature table. */
  verb(name: keyof Sigs, a: unknown[]): string {
    const sig = SIGS[name];
    const params = sig.params as readonly { name: string; type: unknown; optional?: boolean }[];
    const toks: string[] = [name];
    const extra: string[] = [];
    params.forEach((p, i) => {
      const v = a[i];
      if (v === undefined) {
        if (!p.optional) throw new TypeError(`${name}: ${p.name} is required`);
        return;
      }
      if (v instanceof Find) {
        extra.push("--find", this.val(v.text));
        if (v.role !== undefined) extra.push("--role", this.val(v.role));
      } else if (Array.isArray(p.type)) {
        if (!p.type.includes(v))
          throw new TypeError(`${name}: ${p.name} is one of ${p.type.join(" ")}`);
        toks.push(String(v));
      } else toks.push(this.val(v));
    });
    const flags = (a[params.length] ?? {}) as Record<string, unknown>;
    const spec = sig.flags as Record<string, unknown>;
    for (const [k, v] of Object.entries(flags)) {
      if (k === "signal" || v === undefined || v === false) continue;
      if (!(k in spec) || !WORD.test(k)) throw new TypeError(`${name}: no flag --${k}`);
      const t = spec[k];
      if (t === "bool") toks.push(`--${k}`);
      else if (Array.isArray(t)) {
        if (!t.includes(v)) throw new TypeError(`${name}: --${k} is one of ${t.join(" ")}`);
        toks.push(`--${k}`, String(v));
      } else toks.push(`--${k}`, this.val(v));
    }
    return [...toks, ...extra].join(" ");
  }

  /** A tagged template: the literal parts are script, every `${}` is an argument. */
  template(parts: readonly string[], vals: unknown[]): string {
    return parts.reduce((s, p, i) => s + p + (i < vals.length ? ` ${this.val(vals[i])} ` : ""), "");
  }

  push(line: string): number {
    this.lines.push(...line.split("\n"));
    return this.lines.length;
  }
}

/** A JS value as an argument: the three object shapes for ref, tab and regex. */
function wire(v: unknown): unknown {
  if (v instanceof Ref || v instanceof Tab) return v.toJSON();
  if (v instanceof RegExp) return { re: v.source, flags: v.flags };
  if (v instanceof Find)
    throw new TypeError("byText() names an element where a ref goes, not a value");
  return v;
}

const isTemplate = (a: unknown): a is TemplateStringsArray =>
  Array.isArray(a) && Object.hasOwn(a, "raw");

// ---- the daemon process ----

const HERE = dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = ["ts", "js"]
  .map((x) => resolve(HERE, "..", "..", "daemon", `server.${x}`))
  .find((p) => existsSync(p));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The files of the daemon on `port`: its pid (written once it listens), its log,
 * and the CLI's last mark per tab (each CLI call is a process of its own).
 */
export const daemonFiles = (port: number) => ({
  pid: `/tmp/booey-${port}.pid`,
  log: `/tmp/booey-${port}.log`,
  marks: `/tmp/booey-${port}.marks.json`,
});

const answers = (port: number) =>
  fetch(`http://127.0.0.1:${port}/status`).then(
    (r) => r.ok,
    () => false,
  );

/**
 * Start the daemon detached, logging to /tmp/booey-<port>.log, and resolve once
 * it answers. Two callers racing to start it is fine: the loser cannot bind,
 * exits, and both see the winner answer.
 */
export async function startDaemon(port: number): Promise<void> {
  const { log } = daemonFiles(port);
  if (!DAEMON_SCRIPT) throw new BooeyError("UNREACHABLE", `no daemon next to ${HERE}`, 0);
  const fd = openSync(log, "a");
  const child = spawn(process.execPath, [DAEMON_SCRIPT, String(port)], {
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  child.unref();
  closeSync(fd);
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  // A process that is still binding has no event to wait on; 50ms steps, 5s at most.
  for (let i = 0; i < 100 && !exited; i++) {
    if (await answers(port)) return;
    await sleep(50);
  }
  if (!(await answers(port)))
    throw new BooeyError("UNREACHABLE", `started the daemon but it does not answer; see ${log}`, 0);
}

/** fetch() could not connect at all: nothing was sent, so trying again is safe. */
function refused(e: unknown): boolean {
  return (e as { cause?: { code?: string } })?.cause?.code === "ECONNREFUSED";
}

interface Reply {
  ok: boolean;
  steps: (Step & { type?: string })[];
  tab: string | null;
  text: string;
  boot: string;
  mark: string;
  lease?: { id: string; ttlMs: number };
}

export interface BooeyOptions {
  port?: number;
  /** Start the daemon when nothing listens on the port (default true). */
  autoStart?: boolean;
  /** The browser by id or label, when more than one is connected. */
  browser?: string;
  /** Definition files sent with every run (defs and fns only). */
  lib?: { name: string; text: string }[];
}

export interface RunOpts extends CallOpts {
  args?: Record<string, unknown>;
  /** A mark from an earlier run (RunResult.mark): an event expect looks back to it. */
  since?: string;
}

export class Booey {
  readonly port: number;
  private readonly o: BooeyOptions;
  private starting: Promise<void> | null = null;
  private checked: Promise<void> | null = null;

  constructor(o: BooeyOptions = {}) {
    this.o = o;
    this.port = o.port ?? DEFAULT_PORT;
  }

  /** A script with no current tab (it opens or picks one). Plain text, or a tagged template. */
  run(script: string, opts?: RunOpts): Promise<RunResult>;
  run(parts: TemplateStringsArray, ...vals: unknown[]): Promise<RunResult>;
  run(a: string | TemplateStringsArray, ...rest: unknown[]): Promise<RunResult> {
    const s = new Script();
    if (isTemplate(a)) s.push(s.template(a, rest));
    else s.push(a);
    const opts = (isTemplate(a) ? {} : (rest[0] ?? {})) as RunOpts;
    const body = { args: opts.args, ...(opts.since ? { since: opts.since } : {}) };
    return this.send(s, body, opts.signal).then((r) => r.result);
  }

  /** A new tab in the agent window, loaded. */
  async open(url: string, opts?: CallOpts): Promise<Tab> {
    const s = new Script();
    s.push(`open ${s.val(url)}`);
    return (await this.send(s, {}, opts?.signal)).result.values[0] as Tab;
  }

  /** A tab by handle (t7), or the one whose URL or title matches. */
  async tab(which: string | RegExp, opts?: CallOpts): Promise<Tab> {
    if (typeof which === "string" && /^t\d+$/.test(which)) return new Tab(this, which);
    const s = new Script();
    s.push(`tab ${s.val(which instanceof RegExp ? which : new RegExp(which))}`);
    return (await this.send(s, {}, opts?.signal)).result.values[0] as Tab;
  }

  async status(): Promise<unknown> {
    return (await this.http("GET", "/status")).json;
  }

  /**
   * The browser's fact log, from `since` (a cursor) on, long-polled. A gap
   * (another daemon process's cursor, or facts the ring dropped) is yielded as
   * itself, never skipped: lost facts and silence must not look the same.
   */
  async *log(
    o: { since?: string; signal?: AbortSignal } = {},
  ): AsyncGenerator<Fact | { k: "gap"; reset: boolean; truncated: boolean }> {
    let since = o.since ?? "";
    const browser = this.o.browser ? `&browser=${encodeURIComponent(this.o.browser)}` : "";
    while (!o.signal?.aborted) {
      const q = `/log?since=${encodeURIComponent(since)}&wait=25000${browser}`;
      const { json } = await this.http("GET", q, undefined, o.signal);
      const r = json as { facts: Fact[]; head: string; reset: boolean; truncated: boolean };
      if (r.reset || r.truncated) yield { k: "gap", reset: r.reset, truncated: r.truncated };
      yield* r.facts;
      since = r.head;
    }
  }

  /** @internal One /run: the reply's values read by type, a failure thrown. */
  async send(
    s: Script,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ result: RunResult; reply: Reply }> {
    const args = { ...s.args, ...(body.args as object | undefined) };
    const { status, json } = await this.http(
      "POST",
      "/run",
      {
        ...body,
        script: s.lines.join("\n"),
        ...(Object.keys(args).length ? { args } : {}),
        ...(this.o.lib ? { lib: this.o.lib } : {}),
        ...(this.o.browser && body.tab === undefined ? { browser: this.o.browser } : {}),
      },
      signal,
    );
    const j = json as Reply & { error?: string; code?: ClientCode };
    if (!Array.isArray(j.steps))
      throw new BooeyError(j.code ?? "INTERNAL", j.error ?? `daemon ${status}`, status);
    const values = j.steps.map((st) => this.read(st.value, st.type));
    const result: RunResult = {
      ok: j.ok,
      steps: j.steps,
      values,
      text: j.text,
      tab: j.tab === null ? null : new Tab(this, j.tab),
      mark: j.mark,
    };
    const bad = j.steps.find((st) => st.error);
    if (!j.ok || bad)
      throw new BooeyError(
        (bad?.error?.code ?? "INTERNAL") as ClientCode,
        bad ? `line ${bad.line} (${bad.step}): ${bad.error?.message}` : j.text,
        status,
        result,
      );
    return { result, reply: j };
  }

  private read(v: unknown, type: string | undefined): unknown {
    if (type === "refs" && Array.isArray(v)) return v.map((id) => new Ref(String(id)));
    if (type === "ref" && typeof v === "string") return new Ref(v);
    if (type === "tab" && typeof v === "string") return new Tab(this, v);
    return v;
  }

  private async http(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; json: unknown }> {
    if (this.o.autoStart !== false) {
      this.checked ??= this.handoff();
      await this.checked;
    }
    const call = () =>
      fetch(`http://127.0.0.1:${this.port}${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        ...(signal ? { signal } : {}),
      });
    let res: Response;
    try {
      res = await call();
    } catch (e) {
      // Retried only when nothing was sent: a request that reached the daemon may have acted.
      if (signal?.aborted || this.o.autoStart === false || !refused(e)) throw this.unreachable(e);
      this.starting ??= this.start().finally(() => {
        this.starting = null;
      });
      await this.starting;
      res = await call().catch((e2) => {
        throw this.unreachable(e2);
      });
    }
    const text = await res.text();
    try {
      return { status: res.status, json: JSON.parse(text) };
    } catch {
      throw new BooeyError("INTERNAL", `daemon ${res.status}: ${text.slice(0, 200)}`, res.status);
    }
  }

  private unreachable(e: unknown): Error {
    if ((e as Error)?.name === "AbortError") return e as Error;
    return new BooeyError(
      "UNREACHABLE",
      `daemon unreachable on :${this.port} (${(e as Error)?.message})`,
      0,
    );
  }

  private start(): Promise<void> {
    return startDaemon(this.port);
  }

  /**
   * Once per client, before its first request: a daemon that runs older code
   * than this client (the working tree edited since it started, or an older
   * install) is asked to drain and end. It stops listening at once, so the
   * request that follows finds the port free and starts this code. A daemon
   * with newer code is used as it is.
   */
  private async handoff(): Promise<void> {
    const base = `http://127.0.0.1:${this.port}`;
    const st = (await fetch(`${base}/status`).then(
      (r) => r.json(),
      () => null,
    )) as { code?: CodeId } | null;
    if (!st) return;
    const mine = codeId();
    if (st.code && (st.code.id === mine.id || st.code.time >= mine.time)) return;
    await fetch(`${base}/shutdown`, { method: "POST" }).catch(() => {});
    for (let i = 0; i < 100 && (await answers(this.port)); i++) await sleep(50);
  }
}

// ---- a tab ----

/**
 * One tab, by its handle. Each call is one run on it; the window an event
 * expect looks at carries from call to call (the previous call's mark is the
 * next one's `since`), as if the calls were lines of one script.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: the constructor defines every verb in SIGS
export class Tab {
  readonly handle: string;
  private readonly c: Booey;
  /** The last run's mark on this tab: the next run's `since`. */
  private mark: string | undefined;
  /** Set on the tab a hold() hands out. */
  private lease: string | undefined;

  constructor(c: Booey, handle: string, lease?: string) {
    this.c = c;
    this.handle = handle;
    this.lease = lease;
    for (const name of Object.keys(SIGS) as (keyof Sigs)[]) {
      Object.defineProperty(this, name, {
        value: async (...a: unknown[]) => {
          const s = new Script();
          s.push(s.verb(name, a));
          const o = a[SIGS[name].params.length] as CallOpts | undefined;
          return this.send(s, o?.signal).then((r) => r.values[0]);
        },
      });
    }
  }

  toJSON() {
    return { tab: this.handle };
  }

  toString() {
    return this.handle;
  }

  /** A script on this tab. Plain text with `args`, or a tagged template. */
  run(script: string, opts?: RunOpts): Promise<RunResult>;
  run(parts: TemplateStringsArray, ...vals: unknown[]): Promise<RunResult>;
  run(a: string | TemplateStringsArray, ...rest: unknown[]): Promise<RunResult> {
    const s = new Script();
    if (isTemplate(a)) s.push(s.template(a, rest));
    else s.push(a);
    const opts = (isTemplate(a) ? {} : (rest[0] ?? {})) as RunOpts;
    if (opts.since) this.mark = opts.since;
    return this.send(s, opts.signal, opts.args);
  }

  /** `await tab.expect\`text ${want}\``: the one way to wait and to assert. Says how it held. */
  async expect(parts: TemplateStringsArray | string, ...vals: unknown[]): Promise<string> {
    const s = new Script();
    s.push(`expect ${isTemplate(parts) ? s.template(parts, vals) : parts}`);
    return (await this.send(s)).steps[0]?.result ?? "";
  }

  /** A page function (JavaScript, or a fn name) with `on` as `this`; its value comes back. */
  async call(
    fn: string,
    o: {
      on?: Ref | Find;
      args?: unknown[];
      read?: boolean;
      as?: "json" | "bool" | "string" | "num";
    } & CallOpts = {},
  ): Promise<unknown> {
    const s = new Script();
    const toks = ["call"];
    const extra: string[] = [];
    if (o.on instanceof Find) extra.push("--find", s.val(o.on.text));
    else if (o.on) toks.push(s.val(o.on));
    toks.push(s.val(fn), ...(o.args ?? []).map((v) => s.val(v)));
    if (o.read) toks.push("--read");
    if (o.as) toks.push("--as", o.as);
    s.push([...toks, ...extra].join(" "));
    return (await this.send(s, o.signal)).values[0];
  }

  /** The log and the world now: requests [/re/], tabs, body <id>, url, title, dialog. */
  async query(
    what: "requests" | "tabs" | "body" | "url" | "title" | "dialog",
    arg?: RegExp | string,
    o: { bodies?: boolean; chars?: number } & CallOpts = {},
  ): Promise<unknown> {
    const s = new Script();
    const toks = ["query", what];
    if (arg !== undefined) toks.push(s.val(arg));
    if (o.bodies) toks.push("--bodies");
    if (o.chars !== undefined) toks.push("--chars", s.val(o.chars));
    s.push(toks.join(" "));
    return (await this.send(s, o.signal)).values[0];
  }

  async close(o?: CallOpts): Promise<void> {
    const s = new Script();
    s.push("close");
    await this.send(s, o?.signal);
  }

  /** The agent window's active tab (never the person's focus). */
  async activate(o?: CallOpts): Promise<void> {
    const s = new Script();
    s.push("activate");
    await this.send(s, o?.signal);
  }

  /**
   * Several lines in one run: one lease, one window, no round trip between
   * them. Each builder call is a line; a Pending it returns stands for that
   * line's value in later lines, and whatever the function returns comes back
   * with every Pending in it resolved.
   */
  async batch<T>(
    fn: (b: BatchMethods & { expect: Batch["expect"] }) => T,
    o?: CallOpts,
  ): Promise<Resolved<T>> {
    const s = new Script();
    const b = new Batch(s) as unknown as BatchMethods & { expect: Batch["expect"] };
    const shape = fn(b);
    const r = await this.send(s, o?.signal);
    const resolve = (v: unknown): unknown =>
      v instanceof Pending
        ? r.values[v.line - 1]
        : Array.isArray(v)
          ? v.map(resolve)
          : v && typeof v === "object" && !(v instanceof Ref) && !(v instanceof Tab)
            ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x)]))
            : v;
    return resolve(shape) as Resolved<T>;
  }

  /**
   * Hold this tab across calls: another caller's actions wait (then 409
   * TAB_BUSY) until release, or until `ttlMs` passes with no call. With a
   * function, it is released when the function ends, however it ends.
   */
  hold(o?: { ttlMs?: number }): Promise<Held>;
  hold<T>(fn: (t: Tab) => Promise<T>, o?: { ttlMs?: number }): Promise<T>;
  async hold<T>(
    a?: { ttlMs?: number } | ((t: Tab) => Promise<T>),
    b?: { ttlMs?: number },
  ): Promise<Held | T> {
    const o = typeof a === "function" ? b : a;
    const r = await this.c.send(new Script(), {
      tab: this.handle,
      lease: true,
      ...(o?.ttlMs !== undefined ? { leaseMs: o.ttlMs } : {}),
    });
    const id = r.reply.lease?.id;
    if (!id) throw new BooeyError("INTERNAL", "the daemon gave no lease", 200);
    const held = new Tab(this.c, this.handle, id) as Held;
    held.mark = this.mark;
    held.release = async () => {
      if (!held.lease) return;
      const lease = held.lease;
      held.lease = undefined;
      await this.c.send(new Script(), { lease, release: true }).catch((e) => {
        // A lease the TTL or a Stop already ended is released all the same.
        if (!(e instanceof BooeyError && e.code === "UNKNOWN_LEASE")) throw e;
      });
    };
    (held as unknown as Record<symbol, unknown>)[Symbol.asyncDispose] = held.release;
    if (typeof a !== "function") return held;
    try {
      return await a(held);
    } finally {
      await held.release();
    }
  }

  private async send(s: Script, signal?: AbortSignal, extra?: Record<string, unknown>) {
    const { result, reply } = await this.c
      .send(
        s,
        {
          tab: this.handle,
          ...(this.mark ? { since: this.mark } : {}),
          ...(this.lease ? { lease: this.lease } : {}),
          ...(extra ? { args: extra } : {}),
        },
        signal,
      )
      .catch((e) => {
        // A failed run still moved the window: the next call looks from its last action.
        const run = (e as BooeyError).run;
        if (run) this.mark = run.mark;
        throw e;
      });
    this.mark = reply.mark;
    return result;
  }
}

/** The verbs, typed from SIGS; the constructor defines each one. */
export interface Tab extends Methods {}

/** A tab under a lease: `await using t = await tab.hold()`, or release() it. */
export interface Held extends Tab {
  release(): Promise<void>;
}

/** The builder a batch hands out: the same verbs, each one line. */
class Batch {
  private readonly s: Script;
  constructor(s: Script) {
    this.s = s;
    for (const name of Object.keys(SIGS) as (keyof Sigs)[])
      Object.defineProperty(this, name, {
        value: (...a: unknown[]) => new Pending(s.push(s.verb(name, a))),
      });
  }
  expect(parts: TemplateStringsArray | string, ...vals: unknown[]): Pending<string> {
    const s = this.s;
    return new Pending(s.push(`expect ${isTemplate(parts) ? s.template(parts, vals) : parts}`));
  }
}

export const booey = (o?: BooeyOptions) => new Booey(o);
