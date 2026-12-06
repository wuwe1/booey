// POST /run for v5: the v4 grammar (daemon/run/parse.ts) parses and checks the
// whole script first; then each step runs between a mark and the invariant
// (docs/booey-design.md §17.2): whatever a step changed in what the person sees,
// and did not ask for, is put back, and the receipt says so.

import { BooeyError, ERRORS, type ErrorCode } from "../../daemon/errors.ts";
import type { Step } from "../../daemon/run/ast.ts";
import { checkTabs, formatStep, parseScript, parseSteps } from "../../daemon/run/parse.ts";
import type { TabId } from "../core/facts.ts";
import { repairs } from "../core/queries.ts";
import type { Browser } from "./browser.ts";
import { type Ctx, onlyRef, STEPS } from "./steps.ts";

export interface Daemon {
  browsers: Map<string, Browser>;
  handleOf(b: Browser, tab: TabId): string;
  byHandle(h: string): { browser: Browser; tab: TabId } | undefined;
  nextRun(): number;
}

export interface RunBody {
  script?: string;
  steps?: unknown[];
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
  const parsed = body.steps ? parseSteps(body.steps) : parseScript(body.script ?? "");
  if ("errors" in parsed) throw badScript(parsed.errors);
  const { steps, lines } = parsed;
  const unsupported = steps.flatMap((s, i) =>
    s.cmd in STEPS ? [] : [{ line: lines[i] ?? 0, col: 1, message: `${s.cmd} is not in v5 yet` }],
  );
  const tabErrors = checkTabs(steps, lines, body.tab !== undefined);
  if (unsupported.length || tabErrors.length) throw badScript([...unsupported, ...tabErrors]);

  let browser: Browser;
  let tab: TabId | null = null;
  if (body.tab !== undefined) {
    const h = d.byHandle(body.tab);
    if (!h) throw new BooeyError("UNKNOWN_TAB", `${body.tab}: no such tab`);
    ({ browser, tab } = h);
  } else browser = pickBrowser(d, body.browser);

  const run = d.nextRun();
  const begun = browser.log.mark();
  const ctx: Ctx = { browser, tab, prevMark: begun, handle: (t) => d.handleOf(browser, t) };
  // The person stopped booey on a tab this run acts on: the run ends there, even
  // between steps (the next step would otherwise just attach again).
  const stopped = () =>
    [...held.keys(), ...(ctx.tab === null ? [] : [ctx.tab])].some(
      (t) => (browser.world.tabs.get(t)?.stopped ?? 0) > begun,
    );
  const held = new Map<TabId, () => void>();
  /** Step number → its result, for a later step's `$N` (only find gives one so far). */
  const values = new Map<number, string[]>();
  const out: Line[] = [];
  let failed: ErrorCode | null = null;
  try {
    for (const [i, step] of steps.entries()) {
      const line = lines[i] ?? 0;
      const text = formatStep(step);
      if (failed) {
        out.push({ line, step: text, ok: false });
        continue;
      }
      if (ctx.tab !== null && !held.has(ctx.tab)) held.set(ctx.tab, await browser.lease([ctx.tab]));
      const before = browser.world.view();
      const mark = browser.log.mark();
      browser.log.append({
        k: "step",
        run,
        line,
        text,
        phase: "start",
        ...(ctx.tab !== null ? { tab: ctx.tab } : {}),
      });
      let result: string | undefined;
      let error: Line["error"];
      try {
        if (stopped())
          throw new BooeyError("STOPPED", "the person stopped booey on this tab (popup)");
        const r = await exec(ctx, bind(step, values));
        if (typeof r !== "string") values.set(i + 1, r.refs);
        result = typeof r === "string" ? r : r.text;
        if (step.cmd === "open" && ctx.tab !== null) {
          held.set(ctx.tab, await browser.lease([ctx.tab]));
          result = `${d.handleOf(browser, ctx.tab)} ${result.replace(/^tab \d+ ?/, "")}`.trim();
        }
      } catch (e) {
        const be = stopped()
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
      const repaired = await repair(browser, before, mark);
      browser.log.append({
        k: "step",
        run,
        line,
        text,
        phase: "end",
        ok: !error,
        ...(error ? { note: error.code } : {}),
      });
      ctx.prevMark = mark;
      out.push({
        line,
        step: text,
        ok: !error,
        ...(result !== undefined ? { result } : {}),
        ...(error ? { error } : {}),
        ...(repaired.length ? { repaired } : {}),
      });
    }
  } finally {
    for (const release of held.values()) release();
  }
  const handle = ctx.tab === null ? null : d.handleOf(browser, ctx.tab);
  const reply: RunReply = {
    ok: failed === null,
    steps: out,
    tab: handle,
    text: transcript(out, browser, ctx.tab, handle),
  };
  return { status: failed ? ERRORS[failed].http : 200, reply };
}

/**
 * The step with its `$N` replaced by step N's one ref. The parser already
 * checked that N is an earlier find; here its result must hold exactly one.
 */
function bind(step: Step, values: Map<number, string[]>): Step {
  if (!("ref" in step) || typeof step.ref !== "string" || !step.ref.startsWith("$")) return step;
  const n = Number(step.ref.slice(1));
  const ref = onlyRef(values.get(n) ?? [], `step ${n}'s find`);
  return { ...step, ref } as Step;
}

function exec(ctx: Ctx, step: Step): Promise<string | { text: string; refs: string[] }> {
  switch (step.cmd) {
    case "open":
      return STEPS.open(ctx, step);
    case "snap":
      return STEPS.snap(ctx, step);
    case "find":
      return STEPS.find(ctx, step);
    case "click":
      return STEPS.click(ctx, step);
    case "wait":
      return STEPS.wait(ctx, step);
    default:
      throw new BooeyError("BAD_SCRIPT", `${step.cmd} is not in v5 yet`);
  }
}

/** The invariant, after every step: undo what landed on the person's windows unasked. */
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

function badScript(errors: { line: number; col: number; message: string }[]): BooeyError {
  return new BooeyError(
    "BAD_SCRIPT",
    errors.map((e) => `line ${e.line}:${e.col}: ${e.message}`).join("\n"),
  );
}
