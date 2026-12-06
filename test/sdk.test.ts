// The SDK's lines against the real compiler, no browser: every verb in
// sigs.gen.ts, called with sample values, sends one line that compiles, with
// every value an argument (none in the text).
import assert from "node:assert/strict";
import { test } from "node:test";
import { booey, byText, Ref, Tab } from "../clients/ts/index.ts";
import { SIGS } from "../clients/ts/sigs.gen.ts";
import { argVals } from "../lang/args.ts";
import { compileScript } from "../lang/prelude.ts";

const NASTY = 'a "b"\n# c --find x';
const SAMPLE: Record<string, unknown> = {
  ref: new Ref("e1"),
  string: NASTY,
  rest: "1 + 2",
  num: 3,
  bool: true,
  json: { x: 1 },
};

/** fetch, answered by compiling what was sent. */
function fakeDaemon(sent: { script: string; args?: Record<string, unknown> }[]) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}");
    sent.push(body);
    const a = argVals(body.args ?? {});
    if ("errors" in a) throw new Error(a.errors[0]?.message);
    const r = compileScript(body.script, { tab: true, params: a.params });
    if ("errors" in r)
      return new Response(
        JSON.stringify({ error: r.errors.map((e) => e.message).join("; "), code: "BAD_SCRIPT" }),
        { status: 400 },
      );
    const steps = r.program.units.map((u) => ({ line: u.line, step: u.src, ok: true }));
    const reply = { ok: true, steps, tab: "t1", text: "", boot: "b", mark: "b.1" };
    return new Response(JSON.stringify(reply));
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

test("every verb's line compiles, and no value is in its text", async () => {
  const sent: { script: string; args?: Record<string, unknown> }[] = [];
  const restore = fakeDaemon(sent);
  try {
    const t = new Tab(booey({ port: 1, autoStart: false }), "t1") as unknown as Record<
      string,
      (...a: unknown[]) => Promise<unknown>
    >;
    for (const [name, sig] of Object.entries(SIGS)) {
      const a = sig.params.map((p) =>
        Array.isArray(p.type) ? p.type[0] : SAMPLE[p.type as string],
      );
      await t[name]!(...a).catch((e) => assert.fail(`${name}: ${e.message}`));
    }
    await t.find!("Add", { role: "button", chars: 200 });
    await t.snap!({ all: true, chars: 500 });
    await t.pointer!(new Ref("f1e2"), "click", { button: "right", count: 2 });
    await t.click!(byText(NASTY, "button"));
  } finally {
    restore();
  }
  for (const b of sent) {
    assert.ok(!b.script.includes("\n"), `one line: ${b.script}`);
    assert.ok(!b.script.includes('"'), `no value in the text: ${b.script}`);
  }
  assert.deepEqual(sent.at(-1), {
    tab: "t1",
    since: "b.1",
    script: "click --find $a0 --role $a1",
    args: { a0: NASTY, a1: "button" },
  });
});

test("a verb refuses what its signature does not take, before anything is sent", async () => {
  const t = new Tab(booey({ port: 1, autoStart: false }), "t1") as unknown as Record<
    string,
    (...a: unknown[]) => Promise<unknown>
  >;
  await assert.rejects(t.pointer!(new Ref("e1"), "tap"), /action is one of click down move up/);
  await assert.rejects(t.snap!({ bogus: true }), /no flag --bogus/);
  await assert.rejects(t.click!(), /el is required/);
});
