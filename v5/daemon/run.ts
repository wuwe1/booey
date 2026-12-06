// POST /run: compile the whole script (v5/lang: every line checked before
// anything runs), then run each line's ops inside one envelope
// (docs/design.md §5): resolve the element, arm the guard, mark, dispatch
// racing a dialog, disarm, the Page.enable barrier, settle, the receipt, and the
// invariant: whatever a line changed in what the person sees, and did not ask
// for, is put back, and the receipt says so.

import { ACTIONABLE_MS, READ_MAX, WAIT_TIMEOUT_MS } from "../../daemon/config.ts";
import { BooeyError, ERRORS, type ErrorCode } from "../../daemon/errors.ts";
import type { CdpCall } from "../../daemon/page/capture.ts";
import * as input from "../../daemon/page/input.ts";
import type { ResolvedRef } from "../../daemon/page/refs.ts";
import type { TabId } from "../core/facts.ts";
import type { Stamp } from "../core/log.ts";
import { repairs } from "../core/queries.ts";
import type { Op, Program, Unit, Val } from "../lang/ir.ts";
import { compileScript } from "../lang/prelude.ts";
import type { Browser } from "./browser.ts";
import { expect } from "./expect.ts";
import * as ops from "./ops.ts";

export interface Daemon {
  browsers: Map<string, Browser>;
  handleOf(b: Browser, tab: TabId): string;
  byHandle(h: string): { browser: Browser; tab: TabId } | undefined;
  nextRun(): number;
}

export interface RunBody {
  script?: string;
  tab?: string;
  browser?: string;
}

export interface Line {
  line: number;
  step: string;
  ok: boolean;
  result?: string;
  error?: { code: string; message: string };
  repaired?: string[];
}

export interface RunReply {
  ok: boolean;
  steps: Line[];
  tab: string | null;
  text: string;
}

/** How long an input may take to be answered before a dialog it opened counts as its end. */
const ACT_MS = 60_000;

function pickBrowser(d: Daemon, sel: string | undefined): Browser {
  const all = [...d.browsers.values()];
  if (sel !== undefined) {
    const hit = all.filter((b) => b.id === sel || b.label === sel);
    if (hit.length === 1 && hit[0]) return hit[0];
    throw new BooeyError(
      hit.length ? "AMBIGUOUS_BROWSER" : "UNKNOWN_BROWSER",
      `browser ${sel}: ${hit.length} match`,
    );
  }
  if (all.length === 1 && all[0]) return all[0];
  if (all.length === 0)
    throw new BooeyError(
      "NO_BROWSER",
      "no browser is connected: load v5/extension (booey ext path)",
    );
  throw new BooeyError(
    "AMBIGUOUS_BROWSER",
    `${all.length} browsers are connected: pass -b <id|label>`,
  );
}

export async function run(d: Daemon, body: RunBody): Promise<{ status: number; reply: RunReply }> {
  if (typeof body.script !== "string")
    throw new BooeyError("BAD_SCRIPT", 'send the script as {script: "..."}');
  const compiled = compileScript(body.script, { tab: body.tab !== undefined });
  if ("errors" in compiled)
    throw new BooeyError(
      "BAD_SCRIPT",
      compiled.errors.map((e) => `line ${e.line}:${e.col}: ${e.message}`).join("\n"),
    );
  let browser: Browser;
  let start: TabId | null = null;
  if (body.tab !== undefined) {
    const h = d.byHandle(body.tab);
    if (!h) throw new BooeyError("UNKNOWN_TAB", `${body.tab}: no such tab`);
    browser = h.browser;
    start = h.tab;
  } else browser = pickBrowser(d, body.browser);
  return new Run(d, browser, compiled.program, start).go();
}

/** What one line's envelope gathers while its ops run. */
interface Envelope {
  unit: Unit;
  /** The mark before the line's first dispatch, and the tab it acted on. */
  marked: Stamp | null;
  actTab: TabId | null;
  navigates: boolean;
  capMs?: number;
  dialog: boolean;
  /** Refs a `--find` on this line chose: named in the receipt. */
  named: string[];
  notes: string[];
  skipped: string[];
  notRun: string[];
}

class Run {
  private readonly values = new Map<number, unknown>();
  private readonly found = new Map<number, ops.Found>();
  /** Op id → the seq its line began at: `--since $N`. */
  private readonly lineMark = new Map<number, number>();
  private readonly held = new Map<TabId, () => void>();
  private readonly begun: number;
  private readonly id: number;
  /** The previous action's mark: an event expect's window starts here. */
  private actMark: number;
  private current: TabId | null;

  private readonly d: Daemon;
  private readonly b: Browser;
  private readonly program: Program;
  private readonly start: TabId | null;

  constructor(d: Daemon, b: Browser, program: Program, start: TabId | null) {
    this.d = d;
    this.b = b;
    this.program = program;
    this.start = start;
    this.begun = b.log.mark();
    this.actMark = this.begun;
    this.current = start;
    this.id = d.nextRun();
  }

  async go(): Promise<{ status: number; reply: RunReply }> {
    const b = this.b;
    const out: Line[] = [];
    let failed: ErrorCode | null = null;
    try {
      for (const unit of this.program.units) {
        const step = unit.src.trim();
        if (failed) {
          out.push({ line: unit.line, step, ok: false });
          continue;
        }
        const before = b.world.view();
        const mark = b.log.mark();
        b.log.append({
          k: "step",
          run: this.id,
          line: unit.line,
          text: step,
          phase: "start",
          ...(this.current !== null ? { tab: this.current } : {}),
        });
        let result: string | undefined;
        let error: Line["error"];
        try {
          result = await this.line(unit, mark);
        } catch (e) {
          const be = this.stopped()
            ? new BooeyError(
                "STOPPED",
                "the person stopped booey on this tab (popup) while the step ran",
              )
            : e instanceof BooeyError
              ? e
              : new BooeyError("INTERNAL", e instanceof Error ? e.message : String(e));
          error = { code: be.code, message: be.message };
          failed = be.code;
        }
        const repaired = await repair(b, before, mark);
        b.log.append({
          k: "step",
          run: this.id,
          line: unit.line,
          text: step,
          phase: "end",
          ok: !error,
          ...(error ? { note: error.code } : {}),
        });
        out.push({
          line: unit.line,
          step,
          ok: !error,
          ...(result !== undefined ? { result } : {}),
          ...(error ? { error } : {}),
          ...(repaired.length ? { repaired } : {}),
        });
      }
    } finally {
      for (const release of this.held.values()) release();
    }
    const handle = this.current === null ? null : this.handle(this.current);
    const reply: RunReply = {
      ok: failed === null,
      steps: out,
      tab: handle,
      text: transcript(out, b, this.current, handle),
    };
    return { status: failed ? ERRORS[failed].http : 200, reply };
  }

  /** The person stopped booey on a tab this run acts on (popup): the run ends there. */
  private stopped(): boolean {
    const tabs = [...this.held.keys(), ...(this.current === null ? [] : [this.current])];
    return tabs.some((t) => (this.b.world.tabs.get(t)?.stopped ?? 0) > this.begun);
  }

  private handle(tab: TabId): string {
    return this.d.handleOf(this.b, tab);
  }

  private async lease(tab: TabId): Promise<void> {
    if (!this.held.has(tab)) this.held.set(tab, await this.b.lease([tab]));
  }

  /** One line: its ops in order, then the settle and the receipt. */
  private async line(unit: Unit, mark: number): Promise<string> {
    const e: Envelope = {
      unit,
      marked: null,
      actTab: null,
      navigates: false,
      dialog: false,
      named: [],
      notes: [],
      skipped: [],
      notRun: [],
    };
    for (const op of unit.ops) {
      this.lineMark.set(op.id, mark);
      if (e.dialog) {
        e.notRun.push(op.op);
        continue;
      }
      if (op.unless && this.val(op.unless) === true) {
        e.skipped.push(op.op);
        continue;
      }
      if (this.stopped())
        throw new BooeyError("STOPPED", "the person stopped booey on this tab (popup)");
      try {
        this.values.set(op.id, await this.op(op, e));
      } catch (err) {
        throw located(op, err);
      }
    }
    return this.receipt(e);
  }

  private async receipt(e: Envelope): Promise<string> {
    const b = this.b;
    const parts: string[] = [];
    const r = e.unit.result;
    if (r !== null && this.values.has(r)) {
      const shown = this.show(r, e.unit.type);
      if (shown) parts.push(shown);
    }
    if (e.marked && e.actTab !== null && b.world.tabs.has(e.actTab)) {
      const tab = e.actTab;
      if (e.unit.settle === false) parts.push("dispatched");
      else {
        // The input's answer can beat the navigation request it caused; one round
        // trip on the tab's session brings it in first (Playwright's inputActionEpilogue).
        if (!b.world.tabs.get(tab)?.page.dialog) await b.cdp(tab, "Page.enable").catch(() => {});
        const capMs = typeof e.unit.settle === "number" ? e.unit.settle : e.capMs;
        const done = await ops.settle(b, tab, e.marked, {
          ...(e.navigates ? { expectNav: true } : {}),
          ...(capMs !== undefined ? { capMs } : {}),
        });
        parts.push(ops.receipt(done));
      }
    }
    parts.push(...e.notes);
    if (e.skipped.length) parts.push(`skipped ${e.skipped.join(", ")} (--unless)`);
    if (e.notRun.length) parts.push(`a dialog opened: not run ${e.notRun.join(", ")}`);
    const text = parts.join(", ");
    return e.named.length ? `${e.named.join(" ")} ${text}`.trim() : text;
  }

  private show(id: number, type: string): string {
    const v = this.values.get(id);
    if (type === "void" || v === undefined) return "";
    if (type === "refs") return this.found.get(id)?.text ?? (v as string[]).join(" ");
    if (type === "tab") return this.handle(v as TabId);
    const flat = typeof v === "string" ? v : JSON.stringify(v);
    const s = flat.length > 120 && typeof v === "object" ? JSON.stringify(v, null, 1) : flat;
    return s.length > READ_MAX
      ? `${s.slice(0, READ_MAX)}… (${s.length} chars; query or get less)`
      : s;
  }

  // ---- values ----

  private val(v: Val): unknown {
    if (v.k === "op") {
      if (!this.values.has(v.id)) throw new BooeyError("INTERNAL", `%${v.id} has no value`);
      return this.values.get(v.id);
    }
    if (v.k === "tmpl") return fill(v.text, (k) => this.val(v.holes[k]!));
    if (v.type === "tab") return this.tabLit(String(v.v));
    return v.v;
  }

  private tabLit(h: string): TabId {
    if (h === "start") {
      if (this.start === null) throw new BooeyError("INTERNAL", "no starting tab");
      return this.start;
    }
    const at = this.d.byHandle(h);
    if (!at) throw new BooeyError("UNKNOWN_TAB", `${h}: no such tab`);
    if (at.browser !== this.b) throw new BooeyError("UNKNOWN_TAB", `${h} is in another browser`);
    return at.tab;
  }

  private str(v: Val | Val[] | undefined): string {
    return v === undefined ? "" : String(this.val(v as Val));
  }

  /** A ref operand: a ref, or a find's refs narrowed to its one match. */
  private element(v: Val | Val[] | undefined, tab: TabId, e: Envelope) {
    if (v === undefined || Array.isArray(v)) throw new BooeyError("INTERNAL", "no element operand");
    const x = this.val(v);
    let ref: string;
    if (Array.isArray(x)) {
      const id = v.k === "op" ? v.id : -1;
      const f = this.found.get(id);
      ref = ops.onlyRef(f ?? { refs: x as string[], lines: [], what: "that find" });
      if (e.unit.ops.some((o) => o.id === id) && !e.named.includes(ref)) e.named.push(ref);
    } else ref = String(x);
    return { ref, at: ops.resolve(this.b, tab, ref) };
  }

  // ---- ops ----

  private async op(op: Op, e: Envelope): Promise<unknown> {
    const b = this.b;
    const tab = op.tab ? (this.val(op.tab) as TabId) : null;
    if (tab !== null && op.op !== "close") {
      await this.lease(tab);
      this.current = tab;
      // Attached before any ref resolves: a detach forgets the documents, and
      // the attach reads them again (a ref of a document still loaded works).
      if (op.op !== "activate" && op.op !== "query") await b.attach(tab);
    }
    const a = op.args;
    const f = op.flags;
    const need = (): TabId => {
      if (tab === null) throw new BooeyError("INTERNAL", `${op.op}: no tab`);
      return tab;
    };
    switch (op.op) {
      case "open": {
        const { tab: t, marked } = await ops.open(b, this.str(a.url));
        await this.lease(t);
        this.current = t;
        e.marked ??= marked;
        e.actTab = t;
        e.navigates = true;
        e.capMs = WAIT_TIMEOUT_MS;
        this.actMark = e.marked.seq;
        return t;
      }
      case "tab": {
        const w = this.val(a.which as Val);
        const which =
          typeof w === "object" && w !== null && "re" in w
            ? new RegExp(
                (w as { re: string; flags: string }).re,
                (w as { re: string; flags: string }).flags,
              )
            : (w as TabId | string);
        const t = ops.pickTab(b, which);
        await this.lease(t);
        this.current = t;
        return t;
      }
      case "close":
        await ops.close(b, need());
        if (this.current === tab) this.current = null;
        return undefined;
      case "activate":
        await ops.activate(b, need());
        return undefined;
      case "snap":
        return ops.snap(b, need(), f as Parameters<typeof ops.snap>[2]);
      case "find": {
        const found = await ops.find(b, need(), this.str(a.text), f as { role?: string });
        this.found.set(op.id, found);
        return found.refs;
      }
      case "pointer": {
        const el = this.element(a.el, need(), e);
        const action = this.str(a.action) as "click" | "down" | "move" | "up";
        return this.act(op, need(), e, el, (cdp) =>
          input.pointer(cdp, el.at, action, {
            waitMs: ACTIONABLE_MS,
            ...(f.button ? { button: f.button as "left" } : {}),
            ...(f.count !== undefined ? { count: f.count as number } : {}),
          }),
        );
      }
      case "key": {
        const chord = this.str(a.chord);
        return this.act(op, need(), e, null, (cdp) => input.press(cdp, null, chord));
      }
      case "keys": {
        const text = this.str(a.text);
        return this.act(op, need(), e, null, (cdp) => input.typeKeys(cdp, text));
      }
      case "text": {
        const text = this.str(a.text);
        return this.act(op, need(), e, null, (cdp) =>
          text ? cdp("Input.insertText", { text }) : input.press(cdp, null, "Delete"),
        );
      }
      case "call":
        return this.call(op, need(), e);
      case "cdp": {
        const method = this.str(a.method);
        const params = (a.params ? this.val(a.params as Val) : {}) as object;
        const session = f.frame ? ops.frameSession(b, need(), String(f.frame)) : undefined;
        if (op.effect !== "act") return b.cdp(need(), method, params, session);
        if (op.navigates) {
          e.navigates = true;
          e.capMs = WAIT_TIMEOUT_MS;
        }
        const answer = await this.act(op, need(), e, null, (cdp) => cdp(method, params, session));
        const failed = (answer as { errorText?: string } | undefined)?.errorText;
        if (op.navigates && failed) throw new BooeyError("NAV_FAILED", `${method}: ${failed}`);
        return answer;
      }
      case "query": {
        const arg = a.arg ? this.val(a.arg as Val) : undefined;
        return ops.query(b, need(), this.str(a.what), arg as ops.Matcher, f, (t) => this.handle(t));
      }
      case "expect": {
        const p = op.pred!;
        const since =
          op.since && op.since.k === "op"
            ? (this.lineMark.get(op.since.id) ?? this.begun)
            : this.actMark;
        const note = await expect({
          b,
          tab,
          pred: p,
          since,
          ...(op.within !== undefined ? { within: op.within } : {}),
          ...(p.kind === "value" ? { value: this.val(p.of) } : {}),
          ...(p.kind === "state" && (p.what === "el" || p.what === "value")
            ? { el: this.element(p.el, need(), e) }
            : {}),
        });
        if (!op.loc.path.length) e.notes.push(note);
        return undefined;
      }
    }
  }

  /** `call`: a named fn or JavaScript; with an element it is `this`. Typed at the page boundary (--as). */
  private async call(op: Op, tab: TabId, e: Envelope): Promise<unknown> {
    const name = this.str(op.args.fn);
    const src = this.program.fns[name] ?? name;
    const args = ((op.args.args as Val[] | undefined) ?? []).map((v) => this.val(v));
    // A function source is a value like any other expression: evaluated, and
    // if what it gives is a function, called with the arguments (and the element
    // as this). An expression or an IIFE gives its value.
    const expr = /^(?:async\s+)?function\b/.test(src) ? `(${src})` : src;
    const el = op.args.el ? this.element(op.args.el, tab, e) : null;
    const perform = async (cdp: CdpCall) => {
      if (el)
        return input.callOn(
          cdp,
          el.at,
          `function(...a){const v=(${expr});return typeof v==="function"?v.apply(this,a):v}`,
          args,
          { awaitPromise: true },
        );
      const ev = async (expression: string) => {
        const r = await cdp("Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        if (r?.exceptionDetails) throw input.pageError(r.exceptionDetails);
        return r?.result;
      };
      const r = await ev(expr);
      if (r?.type === "function")
        return (await ev(`(${expr})(${args.map((x) => JSON.stringify(x)).join(",")})`))?.value;
      if (args.length)
        throw new BooeyError("BAD_REQUEST", `call: arguments go to a function; ${name} is not one`);
      return r?.value;
    };
    const v =
      op.effect === "act"
        ? await this.act(op, tab, e, el, perform)
        : await input.withGroup(this.b.cdpOf(tab), perform);
    if (e.dialog) return v;
    const as = (op.flags.as as string | undefined) ?? "json";
    if (as === "json") return v ?? null;
    if (typeof v === (as === "num" ? "number" : as === "bool" ? "boolean" : "string")) return v;
    throw new BooeyError(
      "PAGE_ERROR",
      `${name.length > 40 ? "the page function" : name} returned ${JSON.stringify(v) ?? "undefined"}, not a ${as} (--as ${as})`,
    );
  }

  /**
   * An action: arm the guard (the op can click), mark, dispatch racing a dialog
   * (Chrome answers the input only once a dialog it opened closes), disarm, and
   * open behind what the page would have opened in front.
   */
  private async act<T>(
    op: Op,
    tab: TabId,
    e: Envelope,
    el: { ref: string; at: ResolvedRef } | null,
    perform: (cdp: CdpCall) => Promise<T>,
  ): Promise<T | undefined> {
    const b = this.b;
    await b.attach(tab);
    const t = b.world.tabs.get(tab);
    const frameId = el ? t?.refs.get(el.ref)?.frameId : t?.page.main;
    const session = el?.at.session ?? null;
    const guard =
      op.guard && frameId !== undefined && !t?.page.dialog
        ? await ops.arm(b, tab, frameId, session)
        : null;
    const marked = ops.stamp(b);
    if (!e.marked) {
      e.marked = marked;
      e.actTab = tab;
    }
    this.actMark = e.marked.seq;
    const stop = new AbortController();
    const dispatch = input.withGroup(b.cdpOf(tab), perform).then((v) => ({ v }));
    dispatch.catch(() => {});
    const dialog = b.log
      .until(
        () => {
          const d = b.world.tabs.get(tab)?.page.dialog;
          return d && d.seq > marked.seq ? true : undefined;
        },
        ACT_MS,
        stop.signal,
      )
      .catch(() => false);
    let value: T | undefined;
    let opened: string | null = null;
    try {
      const r = await Promise.race([dispatch, dialog]);
      if (r === true) e.dialog = true;
      else value = (r === false ? await dispatch : r).v;
    } finally {
      stop.abort();
      if (guard !== null && !b.world.tabs.get(tab)?.page.dialog)
        opened = await ops.disarm(b, tab, guard, session);
    }
    if (opened !== null)
      e.notes.push(`opened ${opened} behind, in ${this.handle(await ops.openBehind(b, opened))}`);
    return value;
  }
}

/** An error inside a definition names where: `(check:4) …`. */
function located(op: Op, err: unknown): unknown {
  if (!(err instanceof BooeyError) || !op.loc.path.length) return err;
  return new BooeyError(err.code, `(${op.loc.path.join(" > ")}) ${err.message}`);
}

/** A JSON template's holes (`$0`, outside strings) filled with each value's JSON. */
function fill(text: string, hole: (k: string) => unknown): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) if (text[j] === "\\") j++;
      out += text.slice(i, j + 1);
      i = j;
      continue;
    }
    const m = c === "$" ? /^\$(\d+)/.exec(text.slice(i)) : null;
    if (m) {
      out += JSON.stringify(hole(m[1]!) ?? null);
      i += m[0].length - 1;
      continue;
    }
    out += c;
  }
  return JSON.parse(out);
}

/** The invariant, after every line: undo what landed on the person's windows unasked. */
async function repair(
  b: Browser,
  before: ReturnType<Browser["world"]["view"]>,
  mark: number,
): Promise<string[]> {
  const notes: string[] = [];
  for (const r of repairs(b.world, before, b.log.since(mark).facts)) {
    try {
      if (r.activate !== undefined) await b.chrome({ api: "tabs.activate", tab: r.activate });
      if (r.focus !== undefined) await b.chrome({ api: "windows.focus", window: r.focus });
      notes.push(r.note);
    } catch (e) {
      notes.push(`${r.note} (failed: ${e instanceof Error ? e.message : String(e)})`);
    }
    b.log.append({ k: "repaired", what: r.note });
  }
  return notes;
}

function transcript(lines: Line[], b: Browser, tab: TabId | null, handle: string | null): string {
  const out: string[] = [];
  for (const l of lines) {
    if (l.ok) {
      const multi = l.result?.includes("\n");
      out.push(`✓ ${l.step}${l.result && !multi ? ` → ${l.result}` : ""}`);
      if (multi && l.result) out.push(l.result);
    } else if (l.error) out.push(`✗ ${l.step}: ${l.error.code} ${l.error.message}`);
    else out.push(`- ${l.step}`);
    for (const r of l.repaired ?? []) out.push(`  ↺ ${r}`);
  }
  const t = tab === null ? undefined : b.world.tabs.get(tab);
  if (t && handle)
    out.push(
      `-- ${handle} ${b.label || b.id.slice(0, 8)} ${t.page.url || t.url} ${JSON.stringify(t.title)}`,
    );
  return out.join("\n");
}
