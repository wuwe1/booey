import assert from "node:assert/strict";
import test from "node:test";
import { REST_COMMANDS } from "../daemon/run/ast.ts";
import { COMMAND_SPECS } from "../daemon/run/commands.ts";
import { checkTabs, formatStep, helpText, parseScript, parseSteps } from "../daemon/run/parse.ts";

function steps(src: string) {
  const r = parseScript(src);
  if ("errors" in r) assert.fail(`${src}: ${JSON.stringify(r.errors)}`);
  return r;
}

function errors(src: string) {
  const r = parseScript(src);
  if (!("errors" in r)) assert.fail(`${src} parsed: ${JSON.stringify(r.steps)}`);
  return r.errors;
}

test("every command's examples round-trip: script → steps → script, and steps → JSON → steps", () => {
  for (const [cmd, spec] of Object.entries(COMMAND_SPECS)) {
    assert.ok(spec.examples.length > 0, `${cmd} has an example`);
    for (const line of spec.examples) {
      const [step] = steps(line).steps;
      assert.equal(step!.cmd, cmd, line);
      assert.equal(formatStep(step!), line, `${cmd}: text round trip`);
      const viaJson = parseSteps([JSON.parse(JSON.stringify(step))]);
      assert.ok(!("errors" in viaJson), `${line}: ${JSON.stringify(viaJson)}`);
      assert.deepEqual(viaJson.steps, [step], `${cmd}: JSON round trip`);
    }
  }
});

test("steps carry the shapes the executor reads", () => {
  const r = steps(
    [
      "tab /shop\\.example/ --open https://shop.example/",
      "click e5 --no-settle",
      "fill f1e9 x --settle 900",
      "get attr e5 href",
      "dialog dismiss",
      "scroll down",
      "wait --idle",
      "wait e5 --timeout 300",
      "wait --response api/cart --chars 50",
      "events +console -dom",
      'cdp Page.navigate {"url": "https://a.example/#x"}',
    ].join("\n"),
  );
  assert.deepEqual(r.steps, [
    { cmd: "tab", url: "shop\\.example", open: "https://shop.example/" },
    { cmd: "click", ref: "e5", settle: false },
    { cmd: "fill", ref: "f1e9", text: "x", settle: 900 },
    { cmd: "get", what: "attr", ref: "e5", name: "href" },
    { cmd: "dialog", accept: false },
    { cmd: "scroll", dir: "down" },
    { cmd: "wait", cond: { idle: true } },
    { cmd: "wait", cond: { ref: "e5" }, timeout: 300 },
    { cmd: "wait", cond: { response: "api/cart" }, chars: 50 },
    { cmd: "events", add: ["console"], remove: ["dom"] },
    { cmd: "cdp", method: "Page.navigate", params: { url: "https://a.example/#x" } },
  ]);
  assert.deepEqual(r.lines, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test('quotes group, escape \\" and \\\\, and format back the same', () => {
  const src = 'fill e40 "say \\"hi\\" \\\\ ok"';
  const [step] = steps(src).steps;
  assert.deepEqual(step, { cmd: "fill", ref: "e40", text: 'say "hi" \\ ok' });
  assert.equal(formatStep(step!), src);
  assert.deepEqual(steps('fill e1 "--submit"').steps[0], {
    cmd: "fill",
    ref: "e1",
    text: "--submit",
  });
  assert.equal(formatStep({ cmd: "fill", ref: "e1", text: "--x" }), 'fill e1 "--x"');
  assert.equal(formatStep({ cmd: "find", text: "" }), 'find ""');
});

test("comments and blank lines are skipped; a # inside a token or in eval stays", () => {
  const r = steps(
    [
      "# open the cart",
      "",
      "goto https://shop.example/#cart   # trailing comment",
      '  eval location.hash === "#cart" # not a comment',
    ].join("\n"),
  );
  assert.deepEqual(r.steps, [
    { cmd: "goto", url: "https://shop.example/#cart" },
    { cmd: "eval", js: 'location.hash === "#cart" # not a comment' },
  ]);
  assert.deepEqual(r.lines, [3, 4]);
});

test("flags may come before eval's JS; -i is --interactive", () => {
  assert.deepEqual(steps("eval --chars 10 a --chars b").steps[0], {
    cmd: "eval",
    js: "a --chars b",
    chars: 10,
  });
  assert.deepEqual(steps("snap -i").steps[0], { cmd: "snap", interactive: true });
});

test("parse errors carry line and column, every one of them, and nothing else is returned", () => {
  const errs = errors(
    [
      "# header",
      "frobnicate e5",
      "click e5 --dubble",
      "click 5",
      'fill e1 "open',
      "get attr e5",
      "click",
      "wait --text Added --url x",
      "press Hyper+X",
      "snap",
    ].join("\n"),
  );
  const at = errs.map((e) => `${e.line}:${e.col}`);
  assert.deepEqual(at, ["2:1", "3:10", "4:7", "5:9", "6:5", "7:6", "8:19", "9:7"]);
  assert.match(errs[0]!.message, /unknown command "frobnicate"; commands: browsers/);
  assert.match(
    errs[1]!.message,
    /click has no flag --dubble; flags: --find --role --double --right --settle/,
  );
  assert.match(errs[2]!.message, /want a ref like e52/);
  assert.match(errs[3]!.message, /unterminated quote/);
  assert.match(errs[4]!.message, /get attr needs <ref> <name>/);
  assert.match(errs[5]!.message, /click needs <ref>/);
  assert.match(errs[6]!.message, /wait takes one condition, got text and url/);
  assert.match(errs[7]!.message, /unknown modifier "Hyper"/);
});

test("more problems: too many args, a flag without its value, both settle flags", () => {
  const errs = errors("click e1 e2\nsnap --chars\nclick e1 --settle 5 --no-settle\nopen");
  assert.deepEqual(
    errs.map((e) => [e.line, e.col]),
    [
      [1, 10],
      [2, 6],
      [3, 1],
      [4, 5],
    ],
  );
  assert.match(errors("")[0]!.message, /no commands/);
});

test("JSON steps are checked by the same table", () => {
  const r = parseSteps([
    { cmd: "click", ref: "e1", dubble: true },
    { cmd: "click", ref: 5 },
    { cmd: "nope" },
    { cmd: "get", what: "attr", ref: "e1" },
    { cmd: "eval", js: "1\n+1" },
  ]);
  assert.ok("errors" in r);
  assert.deepEqual(
    r.errors.map((e) => e.line),
    [1, 2, 3, 4],
  );
  assert.match(r.errors[0]!.message, /step 1: click has no field "dubble"/);
  assert.match(r.errors[1]!.message, /ref: want a ref/);
  const ok = parseSteps([
    { cmd: "eval", js: "1\n+1" },
    { cmd: "snap", all: false },
  ]);
  assert.ok(!("errors" in ok));
  assert.deepEqual(ok.steps, [{ cmd: "eval", js: "1\n+1" }, { cmd: "snap" }]);
});

test("a tab-scoped step needs a current tab from -t, open, or tab", () => {
  const run = (src: string, startsWithTab = false) => {
    const r = steps(src);
    return checkTabs(r.steps, r.lines, startsWithTab).map((e) => `${e.line}:${e.message}`);
  };
  assert.deepEqual(run("tabs\nclick e1"), [
    "2:click needs a current tab: pass -t <handle>, or open / tab first",
  ]);
  assert.deepEqual(run("click e1", true), []);
  assert.deepEqual(run("open https://a.example/\nsnap\nclose\nsnap\nclose t3"), [
    "4:snap needs a current tab: pass -t <handle>, or open / tab first",
  ]);
  assert.deepEqual(run("tab t4\nsnap"), []);
});

test("help lists every command with its usage", () => {
  const help = helpText();
  for (const spec of Object.values(COMMAND_SPECS)) assert.ok(help.includes(spec.usage), spec.usage);
});

test("wait takes exactly one condition; regexes are checked; --chars goes with --response", () => {
  const errs = errors(
    [
      "wait",
      "wait --url (",
      "wait --idle --chars 5",
      "wait 5s",
      'wait --text ""',
      "wait e5 --gone x",
    ].join("\n"),
  );
  assert.deepEqual(
    errs.map((e) => e.line),
    [1, 2, 3, 4, 5, 6],
  );
  assert.match(errs[0]!.message, /wait needs <ms>, <ref>, --text/);
  assert.match(errs[1]!.message, /bad regex \(/);
  assert.match(errs[2]!.message, /--chars goes with --response/);
  assert.match(errs[3]!.message, /want a number of ms or a ref like e52, got 5s/);
  assert.match(errs[4]!.message, /wait --text needs a value/);
  assert.match(errs[5]!.message, /wait takes one condition, got target and gone/);
  const viaJson = parseSteps([
    { cmd: "wait", cond: {} },
    { cmd: "wait", cond: { text: "a", gone: "b" } },
    { cmd: "wait", cond: { selector: ".x" } },
    { cmd: "wait", cond: { url: "[" } },
  ]);
  assert.ok("errors" in viaJson);
  assert.deepEqual(
    viaJson.errors.map((e) => e.line),
    [1, 2, 3, 4],
  );
  assert.deepEqual(parseSteps([{ cmd: "wait", cond: { gone: "Loading" } }]), {
    steps: [{ cmd: "wait", cond: { gone: "Loading" } }],
    lines: [1],
  });
});

test("net lists or prints one body; its flags do not mix", () => {
  assert.deepEqual(steps("net --filter api --bodies\nnet body 12.3 --chars 9").steps, [
    { cmd: "net", filter: "api", bodies: true },
    { cmd: "net", body: "12.3", chars: 9 },
  ]);
  const errs = errors(
    ["net body", "net body 1 --bodies", "net --filter (", "net bodies"].join("\n"),
  );
  assert.deepEqual(
    errs.map((e) => e.line),
    [1, 2, 3, 4],
  );
  assert.match(errs[0]!.message, /net body needs <requestId>/);
  assert.match(errs[1]!.message, /--filter and --bodies go with net, not net body/);
  assert.match(errs[2]!.message, /bad regex/);
  assert.match(errs[3]!.message, /want body, got bodies/);
});

test("REST_COMMANDS (the CLI's one-line sugar reads it) is exactly the commands with a rest arg", () => {
  const rest = Object.entries(COMMAND_SPECS)
    .filter(([, spec]) => spec.args.some((a) => a.kind === "rest"))
    .map(([cmd]) => cmd)
    .sort();
  assert.deepEqual(rest, [...REST_COMMANDS].sort());
});

test("a renamed flag says its new name and why, in a script and in JSON", () => {
  const errs = errors('find "Add to cart" --max 5\nsnap --max 2000');
  assert.equal(errs.length, 2);
  for (const e of errs)
    assert.match(e.message, /--max is now --chars \(a character budget, not a count/);
  assert.equal(errs[0]!.col, 20);
  const json = parseSteps([{ cmd: "eval", js: "1", max: 10 }]);
  assert.ok("errors" in json);
  assert.match(json.errors[0]!.message, /--max is now --chars.*field "max" is "chars"/);
});

test("an action names its element by ref or by --find (with --role), never both", () => {
  assert.deepEqual(
    steps(
      [
        'click --find "Add to cart" --role button',
        "fill --find Email a@b.example --submit",
        'select --find "Sort by" "Price: high"',
        "check --find Remember",
      ].join("\n"),
    ).steps.slice(0, 2),
    [
      { cmd: "click", find: "Add to cart", role: "button" },
      { cmd: "fill", find: "Email", text: "a@b.example", submit: true },
    ],
  );
  const errs = errors(
    [
      "click e5 --find Save",
      "click --role button",
      "click",
      'fill "a@b" --find Email',
      'click --find ""',
    ].join("\n"),
  );
  assert.deepEqual(
    errs.map((e) => e.line),
    [1, 2, 3, 4, 5],
  );
  assert.match(errs[0]!.message, /give a ref or --find, not both/);
  assert.match(errs[1]!.message, /--role goes with --find/);
  assert.match(errs[2]!.message, /click needs <ref>; usage: click <ref>\|--find text/);
  assert.match(
    errs[3]!.message,
    /want a ref like e52.*\(or --find <text>, before the other arguments\)/,
  );
  assert.match(errs[4]!.message, /--find needs some text/);
  const json = parseSteps([
    { cmd: "click", find: "Save" },
    { cmd: "click", ref: "e1", find: "Save" },
    { cmd: "hover" },
  ]);
  assert.ok("errors" in json);
  assert.deepEqual(
    json.errors.map((e) => e.line),
    [2, 3],
  );
});

const msg = (src: string, line: number) => {
  const e = errors(src)[0]!;
  assert.equal(e.line, line, JSON.stringify(e));
  return e.message;
};

test("a step's result by number: $_ is the previous step, written as its number", () => {
  const s = steps(
    'find "Add to cart" --role button\nclick $_\nfind Load\nfill $3 hi\nclick $1',
  ).steps;
  assert.deepEqual(
    s.map((x) => ("ref" in x ? x.ref : undefined)),
    [undefined, "$1", undefined, "$3", "$1"],
  );
  assert.equal(formatStep(s[1]!), "click $1");
  const json = parseSteps([
    { cmd: "find", text: "Load" },
    { cmd: "click", ref: "$_" },
  ]);
  assert.ok(
    "steps" in json &&
      json.steps[1]!.cmd === "click" &&
      "ref" in json.steps[1]! &&
      json.steps[1]!.ref === "$1",
  );
});

test("a step reference names an earlier find, or nothing runs", () => {
  assert.match(msg("click $_", 1), /the first step has no earlier step/);
  assert.match(msg("find Load\nclick $2", 2), /refer to an earlier step, \$1 to \$1/);
  assert.match(msg("snap\nclick $1", 2), /\$1 is step 1, snap, which gives no ref; find gives one/);
  assert.match(
    msg("find x\nclick $y", 2),
    /want a ref like e52 or f1e33, or a step's result like \$2 or \$_/,
  );
  assert.deepEqual(
    steps('find x\nfill e3 "$1"').steps[1],
    { cmd: "fill", ref: "e3", text: "$1" },
    "text stays text",
  );
});
