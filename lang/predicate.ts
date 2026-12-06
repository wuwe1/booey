// The predicates of `expect` (docs/design.md §8). Three kinds, fixed statically:
//   value   a step's result: checked once            $2 = "Saved"   $2 ~ /\d+/   $2 count 1
//   state   the page now: re-checked on each change  text "1 item"  url /cart/  $1 checked
//   event   the log since the previous action's mark response /api/  navigated  dialog
// `not` negates a state; `no` an event ("never since the mark": checked once).

import type { Val } from "./ir.ts";
import type { Tok } from "./syntax.ts";

export type Matcher = { re: string; flags: string } | { sub: string };

export const EL_STATES = [
  "visible",
  "hidden",
  "checked",
  "unchecked",
  "enabled",
  "disabled",
  "focused",
] as const;
export type ElState = (typeof EL_STATES)[number];

export const EVENTS = ["response", "request", "navigated", "dialog", "opened"] as const;
export type EventKind = (typeof EVENTS)[number];

export type Pred =
  | { kind: "value"; of: Val; op: "="; want: unknown }
  | { kind: "value"; of: Val; op: "~"; want: Matcher }
  | { kind: "value"; of: Val; op: "count"; want: number }
  | { kind: "state"; not: boolean; what: "text"; text: string }
  | { kind: "state"; not: boolean; what: "url" | "title"; match: Matcher }
  | { kind: "state"; not: boolean; what: "el"; el: Val; is: ElState }
  | { kind: "state"; not: boolean; what: "value"; el: Val; want: string }
  | { kind: "event"; no: boolean; what: EventKind; match?: Matcher; status?: string };

export class PredErr extends Error {
  readonly col: number;
  constructor(col: number, message: string) {
    super(message);
    this.col = col;
  }
}

export interface PredCtx {
  /** A `$N` / `$name` / ref token as a value. Throws PredErr. */
  val: (t: Tok) => Val;
  /** Column after the last token, for "needs more" errors. */
  end: number;
}

function matcher(t: Tok | undefined, ctx: PredCtx, what: string): Matcher {
  if (!t) throw new PredErr(ctx.end, `${what} needs a /regex/ or a text`);
  if (t.kind === "re") {
    const [re, flags = ""] = t.text.split("\u0000");
    try {
      new RegExp(re!, flags);
    } catch (e) {
      throw new PredErr(t.col, `bad regex: ${(e as Error).message}`);
    }
    return { re: re!, flags };
  }
  if (t.kind === "str" || t.kind === "word" || t.kind === "num") return { sub: t.text };
  throw new PredErr(t.col, `${what}: want a /regex/ or a text, got ${t.text}`);
}

function literal(t: Tok | undefined, ctx: PredCtx): unknown {
  if (!t) throw new PredErr(ctx.end, "= needs a value");
  if (t.kind === "num") return Number(t.text);
  if (t.kind === "json") return JSON.parse(t.text);
  if (t.kind === "word" && (t.text === "true" || t.text === "false")) return t.text === "true";
  if (t.kind === "word" && t.text === "null") return null;
  if (t.kind === "str" || t.kind === "word") return t.text;
  throw new PredErr(t.col, `= wants a literal, got ${t.text}`);
}

const done = (toks: Tok[], i: number) => {
  const t = toks[i];
  if (t) throw new PredErr(t.col, `unexpected ${t.text}`);
};

/** The predicate of one `expect` line (its flags already taken out). */
export function parsePred(toks: Tok[], ctx: PredCtx): Pred {
  const [a, b, c] = toks;
  if (!a) throw new PredErr(ctx.end, "expect needs a predicate");
  if (a.kind === "word" && a.text === "not") {
    const p = parsePred(toks.slice(1), ctx);
    if (p.kind !== "state")
      throw new PredErr(a.col, "not goes with a state (text, url, title, an element's state)");
    return { ...p, not: !p.not };
  }
  if (a.kind === "word" && a.text === "no") {
    const p = parsePred(toks.slice(1), ctx);
    if (p.kind !== "event")
      throw new PredErr(
        a.col,
        "no goes with an event (response, request, navigated, dialog, opened)",
      );
    return { ...p, no: true };
  }
  if (a.kind === "word" && a.text === "text") {
    if (!b || (b.kind !== "str" && b.kind !== "word" && b.kind !== "num"))
      throw new PredErr(b?.col ?? ctx.end, "text needs the text to look for");
    done(toks, 2);
    return { kind: "state", not: false, what: "text", text: b.text };
  }
  if (a.kind === "word" && (a.text === "url" || a.text === "title")) {
    const match = matcher(b, ctx, a.text);
    done(toks, 2);
    return { kind: "state", not: false, what: a.text, match };
  }
  if (a.kind === "word" && (EVENTS as readonly string[]).includes(a.text)) {
    const what = a.text as EventKind;
    const out: Pred = { kind: "event", no: false, what };
    let i = 1;
    if (toks[i] && toks[i]!.kind !== "word") out.match = matcher(toks[i++], ctx, what);
    else if (toks[i]?.kind === "word" && toks[i]!.text !== "status")
      out.match = matcher(toks[i++], ctx, what);
    if (toks[i]?.kind === "word" && toks[i]!.text === "status") {
      if (what !== "response") throw new PredErr(toks[i]!.col, "status goes with response");
      const s = toks[i + 1];
      if (!s || !/^(?:[1-5]xx|[1-5]\d\d)$/.test(s.text))
        throw new PredErr(s?.col ?? ctx.end, "status is 2xx, 404, ...");
      out.status = s.text;
      i += 2;
    }
    done(toks, i);
    return out;
  }
  if (a.kind === "step" || a.kind === "param" || a.kind === "ref") {
    const of = ctx.val(a);
    if (!b) throw new PredErr(ctx.end, `${a.text} needs = ~ count, or an element state`);
    if (b.text === "=") {
      const want = literal(c, ctx);
      done(toks, 3);
      return { kind: "value", of, op: "=", want };
    }
    if (b.text === "~") {
      const want = matcher(c, ctx, "~");
      done(toks, 3);
      return { kind: "value", of, op: "~", want };
    }
    if (b.text === "count") {
      if (!c || c.kind !== "num") throw new PredErr(c?.col ?? ctx.end, "count needs a number");
      done(toks, 3);
      return { kind: "value", of, op: "count", want: Number(c.text) };
    }
    if (b.text === "value") {
      if (!c) throw new PredErr(ctx.end, "value needs the expected value");
      done(toks, 3);
      return { kind: "state", not: false, what: "value", el: of, want: c.text };
    }
    if ((EL_STATES as readonly string[]).includes(b.text)) {
      done(toks, 2);
      return { kind: "state", not: false, what: "el", el: of, is: b.text as ElState };
    }
    throw new PredErr(b.col, `want = ~ count value or ${EL_STATES.join("|")}, got ${b.text}`);
  }
  throw new PredErr(
    a.col,
    `want text, url, title, ${EVENTS.join(", ")}, not, no, or $N / a ref; got ${a.text}`,
  );
}
