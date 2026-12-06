// POST /run: check the request, parse the script (or check the steps), run
// them, and write the transcript. A parse problem is a 400 BAD_SCRIPT and
// nothing runs. A failed step stops the run; the response then has that step's
// status and still carries the whole RunResult.

import { RUN_MAX_OUT, RUN_TIMEOUT_MS } from "../config.ts";
import { BooeyError, ERRORS, type ErrorBody } from "../errors.ts";
import { PAGE_EXPR } from "../page/settle.ts";
import { type Lease, releaseLease } from "../sched.ts";
import type { Registry, Tab } from "../state.ts";
import type { ParseError, RunRequest, RunResult, Step, StepOutcome, TabSummary } from "./ast.ts";
import { type Ctx, type Done, EXEC, errorBody, summary } from "./exec.ts";
import {
  checkTabs,
  formatStep,
  type Parsed,
  parseScript,
  parseSteps,
  stepRefsIn,
} from "./parse.ts";

let nextLease = 1;

function badScript(errors: ParseError[]): BooeyError {
  const first = errors[0]!;
  const more = errors.length > 1 ? ` (and ${errors.length - 1} more)` : "";
  const err = new BooeyError(
    "BAD_SCRIPT",
    `line ${first.line} col ${first.col}: ${first.message}${more}; nothing ran`,
  );
  err.errors = errors;
  return err;
}

const positive = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0;

/** The request body, checked: exactly one of script and steps. */
function checkRequest(body: unknown): RunRequest {
  if (!body || typeof body !== "object")
    throw new BooeyError("BAD_REQUEST", "body must be an object");
  const r = body as RunRequest;
  if ((r.script === undefined) === (r.steps === undefined))
    throw new BooeyError("BAD_REQUEST", "give exactly one of script (text) and steps (array)");
  if (r.script !== undefined && typeof r.script !== "string")
    throw new BooeyError("BAD_REQUEST", "script must be a string");
  if (r.steps !== undefined && !Array.isArray(r.steps))
    throw new BooeyError("BAD_REQUEST", "steps must be an array");
  if (r.timeoutMs !== undefined && !positive(r.timeoutMs))
    throw new BooeyError("BAD_REQUEST", "timeoutMs must be a positive integer");
  if (r.maxOut !== undefined && !positive(r.maxOut))
    throw new BooeyError("BAD_REQUEST", "maxOut must be a positive integer");
  if (r.browser !== undefined && typeof r.browser !== "string")
    throw new BooeyError("BAD_REQUEST", "browser must be a string");
  return r;
}

/** What the transcript echoes for a step: its script line, one line, not too long. */
function echo(step: Step): string {
  const line = formatStep(step);
  const first = line.split("\n")[0]!;
  return first.length > 120 || first !== line ? `${first.slice(0, 119)}…` : line;
}

const indent = (text: string) =>
  text
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n");

/** The trailer's tab: url and title read from the page when it is attached and not blocked. */
async function trailerTab(tab: Tab | null, lease: Lease): Promise<TabSummary | null> {
  if (!tab?.browser.tabs.has(tab.id)) return null;
  const s = summary(tab);
  const att = tab.attachment;
  if (!att || att.watch.dialog || !tab.browser.connected) return s;
  try {
    const r = (await tab.cdp(
      "Runtime.evaluate",
      { expression: PAGE_EXPR.where, returnByValue: true },
      { lease, order: "shared", timeoutMs: 1000 },
    )) as { result?: { value?: unknown } };
    const v = r?.result?.value;
    if (Array.isArray(v)) return { ...s, url: String(v[0]), title: String(v[1]) };
  } catch {
    /* the tab's last known url and title */
  }
  return s;
}

/** ✓ / ✗ / - lines, cut to maxOut with the cut said, then the trailer (never cut). */
function transcript(
  steps: Step[],
  outcomes: StepOutcome[],
  done: Map<number, Done>,
  tab: TabSummary | null,
  maxOut: number,
): string {
  const lines: string[] = [];
  outcomes.forEach((o, i) => {
    const cmd = echo(steps[i]!);
    if ("skipped" in o) lines.push(`- ${cmd}  skipped`);
    else if (!o.ok) lines.push(`✗ ${cmd}: ${o.error.code} ${o.error.error}`);
    else {
      const d = done.get(i);
      lines.push(`✓ ${cmd}${d?.note ? `  ${d.note}` : ""}`);
      if (d?.body) lines.push(indent(d.body));
    }
  });
  const trailer = tab
    ? `-- ${tab.tab} ${tab.browser} ${tab.url} ${JSON.stringify(tab.title)}`
    : "-- no current tab";
  let text = lines.join("\n");
  if (text.length > maxOut) {
    const kept = text.slice(0, maxOut);
    const cut = kept.lastIndexOf("\n") > 0 ? kept.slice(0, kept.lastIndexOf("\n")) : kept;
    text = `${cut}\n… ${text.length - cut.length} more chars cut (maxOut ${maxOut}; --max-out N)`;
  }
  return `${text}\n${trailer}`;
}

/** Run one request. Returns the HTTP status and body; throws only before anything ran. */
export async function runRequest(
  registry: Registry,
  body: unknown,
): Promise<{ http: number; body: RunResult | (RunResult & ErrorBody) }> {
  const req = checkRequest(body);
  const parsed: Parsed =
    req.script !== undefined ? parseScript(req.script) : parseSteps(req.steps!);
  if ("errors" in parsed) throw badScript(parsed.errors);
  const { steps, lines } = parsed;
  await registry.firstBrowser();
  const start = req.tab === undefined ? null : await registry.tab(req.browser, req.tab);
  const tabErrors = checkTabs(steps, lines, start !== null);
  const v5Only = steps.flatMap((s, i) =>
    stepRefsIn(s).map((r) => ({
      line: lines[i]!,
      col: 1,
      message: `${r}: step references need v5 (v5/daemon)`,
    })),
  );
  if (tabErrors.length || v5Only.length) throw badScript([...v5Only, ...tabErrors]);

  const lease: Lease = { id: nextLease++, alive: true };
  const abort = new AbortController();
  const timeoutMs = req.timeoutMs ?? RUN_TIMEOUT_MS;
  const ctx: Ctx = {
    registry,
    lease,
    browser: req.browser,
    current: start,
    touched: new Set(start ? [start] : []),
    signal: abort.signal,
    since: Date.now(),
  };
  const overtime = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => {
      abort.abort();
      reject(new BooeyError("TIMEOUT", `the run went over its ${timeoutMs}ms budget`));
    }, timeoutMs);
    abort.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  });
  overtime.catch(() => {});

  const outcomes: StepOutcome[] = [];
  const done = new Map<number, Done>();
  let failed: ErrorBody | null = null;
  let tab: TabSummary | null = null;
  let prevStart: number | null = null;
  try {
    for (const [i, step] of steps.entries()) {
      const at = { i, line: lines[i]!, cmd: step.cmd, step };
      if (failed) {
        outcomes.push({ ...at, skipped: true });
        continue;
      }
      const t0 = Date.now();
      ctx.since = prevStart ?? t0;
      prevStart = t0;
      try {
        const run = EXEC[step.cmd] as (c: Ctx, s: Step) => Promise<Done>;
        const d = await Promise.race([run(ctx, step), overtime]);
        done.set(i, d);
        outcomes.push({ ...at, ok: true, ms: Date.now() - t0, result: d.result });
      } catch (e) {
        failed = errorBody(e);
        outcomes.push({ ...at, ok: false, ms: Date.now() - t0, error: failed });
      }
    }
    tab = await trailerTab(ctx.current, lease);
  } finally {
    abort.abort();
    lease.alive = false;
    for (const t of ctx.touched) {
      releaseLease(t.lane, lease);
      t.browser.pump(t.lane);
    }
  }
  const result: RunResult = {
    ok: failed === null,
    steps: outcomes,
    tab,
    text: transcript(steps, outcomes, done, tab, req.maxOut ?? RUN_MAX_OUT),
  };
  if (!failed) return { http: 200, body: result };
  return { http: ERRORS[failed.code].http, body: { ...failed, ...result } };
}
