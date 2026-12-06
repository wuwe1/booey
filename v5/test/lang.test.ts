import assert from "node:assert/strict";
import test from "node:test";
import { argVals } from "../lang/args.ts";
import type { Program } from "../lang/ir.ts";
import { compileScript, PRELUDE } from "../lang/prelude.ts";
import { readSource } from "../lang/syntax.ts";

function ok(script: string, tab = true): Program {
  const r = compileScript(script, { tab });
  if ("errors" in r) assert.fail(`${script}\n${JSON.stringify(r.errors, null, 1)}`);
  return r.program;
}

function bad(script: string, tab = true) {
  const r = compileScript(script, { tab });
  if (!("errors" in r)) assert.fail(`${script} compiled`);
  return r.errors;
}

/** "line:col message" of the first error. */
const err = (script: string, tab = true) => {
  const e = bad(script, tab)[0]!;
  return `${e.line}:${e.col} ${e.message}`;
};

const ops = (p: Program, unit = 0) => p.units[unit]!.ops.map((o) => o.op);

test("every shipped definition compiles when called", () => {
  const { source } = readSource(PRELUDE, "prelude");
  const sample: Record<string, string> = {
    ref: "e3",
    string: '"x"',
    rest: "document.title",
    num: "1",
    bool: "true",
    tab: "t1",
    json: "{}",
  };
  for (const def of source.defs) {
    const args = def.params.map((p) => sample[p.type] ?? "e3").join(" ");
    ok(`${def.name} ${args}`);
  }
});

test("a def call is one step to its caller, and one unit (one envelope)", () => {
  const p = ok('find "Add to cart" --role button\ncheck $_\ngettext $1');
  assert.equal(p.units.length, 3);
  assert.deepEqual(ops(p, 1), ["call", "pointer", "call", "expect"]);
  assert.deepEqual(ops(p, 2), ["call"]);
  const find = p.units[0]!.ops[0]!;
  const ptr = p.units[1]!.ops[1]!;
  assert.deepEqual(ptr.args.el, { k: "op", id: find.id, type: "refs" }, "$_ is the find");
  assert.deepEqual(p.units[2]!.ops[0]!.args.el, { k: "op", id: find.id, type: "refs" }, "$1 too");
  assert.equal(p.units[2]!.type, "string", "gettext's result is its last step's");
});

test("hygiene: a body's $1 is the body's own step; --unless skips one step", () => {
  const p = ok("snap\ncheck e4");
  const [isOn, click, again, expect] = p.units[1]!.ops;
  assert.deepEqual(click!.unless, { k: "op", id: isOn!.id, type: "bool" });
  assert.equal(expect!.pred?.kind, "value");
  assert.deepEqual((expect!.pred as { of: unknown }).of, { k: "op", id: again!.id, type: "bool" });
  assert.deepEqual(click!.loc, { line: 2, path: ["check:2"] }, "its location names the def line");
});

test("--find is a find step first, its refs in the ref parameter; the guard follows the kernel op", () => {
  const p = ok('click --find "Add to cart" --role button --settle 800');
  const [find, ptr] = p.units[0]!.ops;
  assert.deepEqual(ops(p), ["find", "pointer"]);
  assert.deepEqual(find!.flags, { role: "button" });
  assert.deepEqual(ptr!.args.el, { k: "op", id: find!.id, type: "refs" });
  assert.equal(ptr!.guard, true);
  assert.equal(p.units[0]!.settle, 800);
  assert.equal(ok("hover e2 --no-settle").units[0]!.settle, false);
});

test("JSON holes: a literal is filled now, a step's result at run time", () => {
  const lit = ok("goto https://a.example/x").units[0]!.ops[0]!;
  assert.deepEqual(lit.args.params, { k: "lit", type: "json", v: { url: "https://a.example/x" } });
  assert.equal(lit.navigates, true, "Page.navigate is in CDP_NAVIGATES");
  const later = ok("gettext e3\ngoto $1").units[1]!.ops[0]!;
  assert.equal((later.args.params as { k: string }).k, "tmpl");
});

test("the current tab is explicit in the IR: open makes it, a tab-scoped step needs one", () => {
  const p = ok("open https://a.example\nsnap", false);
  assert.deepEqual(p.units[1]!.ops[0]!.tab, { k: "op", id: p.units[0]!.ops[0]!.id, type: "tab" });
  assert.match(err("snap", false), /^1:1 no current tab/);
});

test("expect: three kinds, and what each may take", () => {
  const p = ok(
    'click e2\nexpect text "1 item"\nexpect response /api\\/cart/ status 2xx --within 3000\nexpect no request /track/',
  );
  assert.equal(p.units[1]!.ops[0]!.pred?.kind, "state");
  const r = p.units[2]!.ops[0]!;
  assert.deepEqual(r.pred, {
    kind: "event",
    no: false,
    what: "response",
    match: { re: "api\\/cart", flags: "" },
    status: "2xx",
  });
  assert.equal(r.within, 3000);
  assert.equal(p.units[3]!.ops[0]!.pred?.kind, "event");
  assert.match(err("gettext e3\nexpect $1 = hi --within 10"), /^2:\d+ a value cannot change/);
  assert.match(err("expect no response /x/ --within 10"), /checked once: no --within/);
  assert.match(err("expect not response /x/"), /not goes with a state/);
  assert.match(err("expect url /(/"), /bad regex/);
  assert.match(err("snap\nexpect $1 checked"), /an element state wants a ref, got string/);
  assert.match(err("gettext e3\nexpect $1 count 2"), /count wants a find's refs/);
});

test("static errors carry line and column, and nothing compiles", () => {
  assert.match(
    err("snap\nfrobnicate e3"),
    /^2:1 unknown command frobnicate; commands: open .* click /,
  );
  assert.match(err("snap\nclick $3"), /^2:7 \$3: refer to an earlier step, \$1 to \$1/);
  assert.match(err("click $_"), /^1:7 the first step has no earlier step/);
  assert.match(err("snap\nfill $1 hi"), /^2:6 el: want ref, got string/);
  assert.match(err("click e3 e4"), /^1:10 click takes no more arguments; usage: click <el:ref>/);
  assert.match(err("pointer e3 poke"), /^1:12 action: want click\|down\|move\|up/);
  assert.match(err("snap --bogus"), /^1:6 snap has no flag --bogus/);
  assert.match(err("click --role button e3"), /--role goes with --find/);
  assert.match(err("gettext e3\nclick e4 --unless $1"), /--unless wants a bool, got string/);
  assert.match(err("call e3 isChecked\nclick e4 --unless $1"), /--unless wants a bool, got json/);
  assert.match(err("snap\nclick e4 --unless $1"), /wants a bool/);
  assert.match(err("check e3\ngettext $1"), /step 1 gives no value/);
  const many = bad("frob\nclick $9\nsnap --x");
  assert.deepEqual(
    many.map((e) => e.line),
    [1, 2, 3],
    "every line's problem, not just the first",
  );
});

test("a predicated step's result may not exist, so nothing may use it", () => {
  assert.match(
    err("call e1 isChecked --as bool\ngettext e2 --unless $1\nexpect $2 = x"),
    /^3:\d+ \$2: step 2 has --unless/,
  );
});

test("definitions: typed parameters, earlier defs only, no shadowing, hygiene at the call site", () => {
  const p = ok("def twice el:ref\n  click $el\n  click $el\nfind Go\ntwice $_\nsnap");
  assert.deepEqual(ops(p, 1), ["pointer", "pointer"]);
  assert.equal(p.units.length, 3);
  assert.match(
    err("def click el:ref\n  pointer $el down\nsnap"),
    /^1:5 click is a shipped definition/,
  );
  assert.match(err("def pointer x:ref\n  snap\nsnap"), /pointer is a primitive/);
  assert.match(
    err("def a x:ref\n  b $x\ndef b x:ref\n  click $x\na e1"),
    /in a .*b is defined after a/,
  );
  assert.match(
    err("def a x:ref\n  click $_\na e1"),
    /\$_ on a def's first line would take the caller's value/,
  );
  assert.match(err("def a x:ref\n  click $y\na e1"), /a has no parameter \$y/);
  assert.match(err("def a x:float\n  snap\nsnap"), /x: no type float/);
  assert.match(err("  click e1"), /an indented line belongs to a def/);
  assert.match(err("def a x:ref\nsnap"), /def a has no body/);
  assert.match(err("click $el"), /no such argument/);
});

test("call: the element is optional, typed by its value; --read makes it a read; --as types the result", () => {
  const [a] = ok("call document.title").units[0]!.ops;
  assert.equal(a!.args.el, undefined);
  assert.deepEqual(a!.args.fn, { k: "lit", type: "string", v: "document.title" });
  assert.equal(a!.effect, "act");
  const [b] = ok("call e3 isChecked --read --as bool").units[0]!.ops;
  assert.deepEqual(b!.args.el, { k: "lit", type: "ref", v: "e3" });
  assert.equal(b!.effect, "read");
  assert.equal(b!.type, "bool");
  assert.equal(ok("cdp DOM.getDocument").units[0]!.ops[0]!.effect, "read", "CDP_READS");
  assert.equal(ok("eval 1 + 2").units[0]!.ops[0]!.args.fn !== undefined, true);
  assert.deepEqual(ok("eval 1 + 2").units[0]!.ops[0]!.args.fn, {
    k: "lit",
    type: "string",
    v: "1 + 2",
  });
});

const withArgs = (
  script: string,
  args: Record<string, unknown>,
  lib?: { name: string; text: string }[],
) => {
  const a = argVals(args);
  if ("errors" in a) return a;
  return compileScript(script, { tab: true, params: a.params, ...(lib ? { lib } : {}) });
};

test("args: typed by their JSON, three object shapes for ref, tab and regex", () => {
  const a = argVals({
    s: "x",
    n: 2,
    b: true,
    j: [1],
    r: { ref: "f1e3" },
    t: { tab: "t2" },
    re: { re: "a.c", flags: "i" },
  });
  assert.ok("params" in a);
  assert.deepEqual(
    [...a.params].map(([k, v]) => `${k}:${v.type}`),
    ["s:string", "n:num", "b:bool", "j:json", "r:ref", "t:tab", "re:regex"],
  );
  const bad = argVals({ "1x": 1, r: { ref: "nope" }, re: { re: "(" } });
  assert.ok("errors" in bad);
  assert.deepEqual(
    bad.errors.map((e) => e.message.split(":")[0]),
    ["args.1x", "args.r", "args.re"],
  );
});

test("an argument is a value, never text: a newline or a quote in it adds no line", () => {
  const r = withArgs("fill e3 $text", { text: 'a"\nclick e1' });
  assert.ok("program" in r);
  assert.equal(r.program.units.length, 1);
  assert.deepEqual(r.program.units[0]!.ops[1]!.args.text, {
    k: "lit",
    type: "string",
    v: 'a"\nclick e1',
  });
});

test("an argument bound to a literal works as a flag's value and in a predicate", () => {
  const r = withArgs("click --find $name --role $role\nexpect text $want\nexpect url $re", {
    name: "Add to cart",
    role: "button",
    want: "1 item",
    re: { re: "cart$", flags: "" },
  });
  assert.ok("program" in r);
  const [find] = r.program.units[0]!.ops;
  assert.deepEqual(find!.args.text, { k: "lit", type: "string", v: "Add to cart" });
  assert.deepEqual(find!.flags, { role: "button" });
  assert.deepEqual(r.program.units[1]!.ops[0]!.pred, {
    kind: "state",
    not: false,
    what: "text",
    text: "1 item",
  });
  assert.deepEqual(r.program.units[2]!.ops[0]!.pred, {
    kind: "state",
    not: false,
    what: "url",
    match: { re: "cart$", flags: "" },
  });
  const missing = withArgs("click --find $nope", {});
  assert.ok(
    "errors" in missing &&
      /\$nope: no such argument; pass it in args/.test(missing.errors[0]!.message),
  );
});

test("a rest parameter given one $name takes its value, not its text", () => {
  const r = withArgs("eval $js", { js: "1 + 2" });
  assert.ok("program" in r);
  assert.deepEqual(r.program.units[0]!.ops[0]!.args.fn, { k: "lit", type: "string", v: "1 + 2" });
});

test("a lib's defs are callable, cannot shadow, and errors name the file", () => {
  const lib = [{ name: "site.booey", text: 'def addb\n  click --find "Add B"\n' }];
  const r = withArgs("addb", {}, lib);
  assert.ok("program" in r);
  assert.deepEqual(
    r.program.units[0]!.ops.map((o) => o.op),
    ["find", "pointer"],
  );
  const shadow = withArgs("snap", {}, [{ name: "site.booey", text: "def click el:ref\n  snap\n" }]);
  assert.ok(
    "errors" in shadow &&
      /site\.booey: click is a shipped definition/.test(shadow.errors[0]!.message),
  );
  const again = withArgs("def addb\n  snap\naddb", {}, lib);
  assert.ok(
    "errors" in again && /addb is already defined in site\.booey/.test(again.errors[0]!.message),
  );
  const line = withArgs("snap", {}, [{ name: "x.booey", text: "snap\n" }]);
  assert.ok(
    "errors" in line &&
      /x\.booey: a library holds def and fn lines only/.test(line.errors[0]!.message),
  );
});
