# CLAUDE.md

Guidance for AI coding agents in this repo. Keep it correct. Update it in the
same change that makes it wrong. The prose is Simplified Technical English (short
active sentences, one idea each); keep it that way.

## What this is

Booey lets agents drive the person's own, already-logged-in browsers. One local
daemon serves many browsers. A browser extension bridges `chrome.debugger`, so
there is no `--remote-debugging-port` and no lost session. The browser stays the
person's: booey works in an agent window, never takes the focus, and the popup
can stop or pause it with or without the daemon.

Segments: `caller (agent, CLI, clients/ts) ──HTTP──▶ daemon ──WS──▶ extension ──chrome.debugger──▶ tab`.

A caller sends a script in a small language to `POST /run`. The daemon compiles
the whole script, then runs it one line at a time, one envelope per line. There
is no privileged consumer: an agent, the CLI, the typed client, and the popup use
the same routes.

`docs/SPEC.md` is the contract: the HTTP surface, the language, what one line
does, the facts, the errors, and the wire. `docs/design.md` (Chinese) is the
reasoning, with the measured numbers. Read both before you change the daemon,
the language, or the extension. This file is orientation.

Nobody else uses booey. Breaking changes are fine anywhere; bump the protocol
with them.

## Commands

Node comes from the flake's devShell (`flake.nix`, pinned by `flake.lock`).
direnv loads it when you `cd` into the repo (`.envrc`: `use flake`); nothing is
installed globally. Without direnv: `nix develop`, or put `.node/bin` on PATH.
Agents in other repos call `booey` through a link to `bin/booey` (`ln -s
~/repos/booey/bin/booey ~/.local/bin/booey`): it runs this working tree with the
flake's node, so an edit here is live for every caller at once.

```sh
npm install
npx playwright-core install chromium   # once per playwright-core bump: the Chromium the tests run
npm run check                          # THE gate: version:check, gen:check, typecheck, lint, unit, e2e, pack
npm run test:unit                      # no browser: core, lang, sdk, daemon, capture, refs, port, wire-gen
npm run test:e2e                       # real headless Chromium + this extension + its own daemon on a free port
npm run test:pack                      # packs the tarball, installs it, drives it from node_modules in Chromium
npm run gen / npm run gen:check        # write / verify wire.gen.js, SPEC's generated blocks, sigs.gen.ts
npm run version:check                  # package, manifest, protocol numbers agree; manifest icons exist
npm run icons                          # extension/icons/icon.svg → the PNGs the manifest names
npm run typecheck / lint / format      # tsc (strict) + background.js against wire.ts; biome
npm run build                          # dist/ — publish only, never needed to develop

node daemon/server.ts [port]           # the daemon (default 9225)
node cli/booey.ts run [-t t7] [-b label] [--arg k=v] [--json] '<script>'   # `run --help` lists the language
node cli/booey.ts <line>               # one line: same as `run '<line>'`
node cli/booey.ts daemon start|stop|status · ext path|prepare|zip · doctor
node test/record-capture.mjs           # re-record test/fixtures/capture from real Chromium
node test/measure-log.mjs [url...]     # by hand: the log's bytes per fact kind
node scripts/ax-diff.mjs t4            # a real tab: refs whose derived name differs from Chrome's
node scripts/measure-focus.mjs         # headful, by hand (macOS): what takes focus; numbers in design.md §2
```

Development needs no build step. Node 22.18 or later runs the `.ts` files
directly. A build is only for publishing: Node does not strip types under
`node_modules`, so the tarball carries `.js` and `.d.ts` (see Distribution).

## Layout

```
core/               no I/O, no browser
  facts.ts         the Fact union: what Chrome did, the link, booey itself
  log.ts           FactLog: a ring (20000) with mark / since / until / read; until is the one wait
  world.ts         the projection: one apply(fact) → tabs, windows, focus, pages, requests, dialogs, refs
  queries.ts       settled (the quiet window), repairs (the don't-disturb invariant)
lang/               the language (docs/design.md §6–§8)
  syntax.ts        tokens, def blocks, fn lines
  kernel.ts        every primitive: params, flags, result type, effect, tab need, summary
  prelude.booey    the verbs, written in the language; prelude.ts loads it (compileScript, helpText)
  expand.ts        hygienic macro expansion + every static check → the IR; args and libs bound here
  ir.ts            ANF: Val = lit | op | tmpl; a Unit is one source line
  predicate.ts     expect's three kinds (value, state, event)
  args.ts          the caller's `args` as typed literals: values never enter the text
daemon/
  server.ts        the four routes + the WS; boot id; pid file once it listens; idle end, drain
  run.ts           POST /run: compile, leases, cursors; class Run: one envelope per line, transcript
  ops.ts           the kernel's page and tab work: open, tab, close, activate, capture, snap, find,
                   resolve a ref, settle, receipt, query
  expect.ts        expect: a value once, a state by a page-side observer, an event from the log
  guard.ts         the new-tab guard: isolated-world click and submit listeners armed for one line
  browser.ts       Browser: one link, its FactLog and World, attach, cdp (the DIALOG_OPEN guard), leases
  wire.ts          protocol 9: the daemon ↔ extension union, PROTOCOL_VERSION, DEFAULT_PORT,
                   RECONNECT_MAX_MS, matchesFilter, classifyChromeError (copied into the extension)
  methods.ts       CDP_READS and ANSWERS_DURING_DIALOG: the two measured method tables
  config.ts        timeouts, SETTLE, BASE_EVENTS, compileFilter
  code.ts          codeId(): the hash and newest mtime of core/ lang/ daemon/ (the handoff)
  errors.ts        ERRORS (code → status, retriable, when) + BooeyError; the only status numbers
  page/            capture.ts (one captureSnapshot per renderer → PageModel), render.ts (agent text,
                   find), refs.ts (refs pinned to documents; fingerprints), input.ts (hit test,
                   pointer, keys, page-function calls, object groups)
extension/          MV3: background.js (identity, WS client, debugger bridge, chrome.* facts, stop and
                    pause; // @ts-check), wire.gen.js (GENERATED), port.js, popup.{html,js},
                    offscreen-heartbeat.{html,js}, manifest.json, icons/ (icon.svg is the source)
clients/ts/         the typed client: index.ts (booey(), Tab, batch, hold, log, startDaemon),
                    sigs.gen.ts (GENERATED from the kernel and the prelude)
cli/booey.ts        argv → one /run, plus daemon / ext / doctor; cli/exit.ts is its one way out
bin/booey           the linked launcher: this checkout's cli/booey.ts with the flake's node
lint/*.grit         biome GritQL rules; each message says the fix
scripts/            gen-wire, gen-spec, gen-sdk (each with `--check`), check-versions, gen-icons,
                    ax-diff, measure-focus
test/               daemon.test.ts (lifetime: idle, drain, handles, handoff), core.test.ts, lang.test.ts, sdk.test.ts (every verb's line against the real
                    compiler), sdk-types.ts (tsc only: @ts-expect-error on each wrong call),
                    capture.test.ts + refs.test.ts (on recorded Chromium output; snapshot-builder.ts
                    builds snapshots in Chrome's shape), port.test.ts, wire-gen.test.ts, e2e.mjs,
                    pack.mjs, record-capture.mjs, measure-log.mjs, fixtures/ (pages, aria.html, capture)
docs/SPEC.md        the contract (English); docs/design.md the reasons (Chinese)
.github/workflows/  ci (check on push, with Chromium) + release (tag → GH release + ext zip)
```

## Architecture notes

- **The fact log is the one truth** (`core/`). Each browser has one append-only
  log. Facts come from Chrome (subscribed CDP events, tab and window changes,
  debugger detaches), from the link, and from booey itself (`asked`, `owned`,
  `snap`, `step`, `repaired`). The World is a pure projection, updated on each
  append before any waiter wakes. Every "since when" question compares seqs. Do
  not add a second clock, a wall-clock comparison, or a per-feature counter.
- **Three primitives; nothing polls.** `mark()`, `send(cmd)` (its answer becomes
  facts), and `until(test, deadline)`, which re-checks on each append. A test may
  ask to be checked again after N ms (a quiet window). Never add a poll loop.
- **One envelope per line** (`daemon/run.ts`): resolve the element → arm the
  guard → mark → dispatch racing a dialog → disarm → `Page.enable` barrier →
  settle → receipt → invariant and repair. It is per line, not per kernel op: a
  def's ops share one settle and one receipt. The order of the stages is part of
  the correctness; keep it one fixed function.
- **The language is a kernel plus defs.** A new verb is a `def` in
  `lang/prelude.booey`. A new primitive needs the argument of design.md §6.2 and
  an e2e check. Defs are hygienic macros, expanded and checked before anything
  is sent. A script that fails is `BAD_SCRIPT` with every problem and its line
  and column, and nothing runs. The current tab is script-local.
- **No control flow in the language.** A program branches and loops in its host
  language and calls booey once per straight-line transaction (design.md §13).
  Do not add `if` or loops.
- **Values are never spliced into script text.** `args` bind to `$name` as typed
  literals at compile time (`lang/args.ts`). The client and the CLI build every
  line this way. Do not build a script by concatenating values.
- **`expect` is the only wait and the only assertion.** Its kind is fixed at
  compile time: value (once), state (a page-side MutationObserver, re-armed on a
  commit: Chrome never answers the old call once its document is gone), or event
  (the log since the previous action's mark, or `since`). A failure says what,
  the window, and the closest thing seen.
- **A ref is a backendNodeId pinned to a document, and fails closed**
  (`page/refs.ts`). Never shown → 404 `UNKNOWN_REF`; its frame's loaderId changed
  → 409 `STALE_REF`. Pins come from the frame table as it stood before the
  capture. Input is node-addressed: quads, the OOPIF host offset, then a hit
  test that must land on the element or a descendant, else 409
  `NOT_INTERACTABLE` naming the cover. Never act on a position or a path. Never
  retry after dispatch.
- **Don't disturb the person.** Tabs open inactive in an agent window created
  unfocused. The guard opens a `target=_blank` link or GET form behind. After
  each line, focus changes and activations booey did not ask for are undone, in
  booey's own windows only. `activate` never takes OS focus. Stop and pause live in the
  extension, next to `chrome.debugger`, so they work when the daemon does not.
- **The extension decides nothing.** It forwards events through the daemon's
  compiled filter, executes commands, reports tab and window changes as facts,
  and holds stop and pause. Chrome's error text is read once, there
  (`classifyChromeError`); the daemon maps kinds and never reads the text.
- **The wire is one union, `daemon/wire.ts`.** The extension is checked against
  it through JSDoc (`tsconfig.extension.json`) and gets its constants and two
  pure functions from `wire.gen.js`. Change the wire there, then `npm run gen`.
  A function copied to the extension must stay self-contained.
- **Every attachment carries `BASE_EVENTS`** (`daemon/config.ts`): Page lifecycle
  and dialogs, the four Network request events, Target. Settle, refs, dialogs and
  the request record read them. `Runtime` stays off.
- **Every failure is non-2xx and goes through `ERRORS`.** Throw a
  `BooeyError(code, message)`. `error` stays a plain string; callers branch on
  `code`. A failed line answers with its status and still carries the whole run.
- **Leases.** A run holds each tab it acts on until it ends; others wait up to
  `BOOEY_LEASE_WAIT_MS`, then fail 409 `TAB_BUSY`. A lease (`lease: true`)
  outlives a run and ends on `release`, on its TTL, or on Stop. Do not add a
  global queue.
- **Cursors are `boot.seq`.** Another process's cursor is `reset` on `/log` and
  409 `DAEMON_RESTARTED` on `/run`. Never accept a bare seq.
- **A caller that closes the request stops the run before its next line**, never
  mid-dispatch.
- **The client is generated, not hand-kept.** `scripts/gen-sdk.mjs` writes each
  verb's signature from the kernel and the prelude into `sigs.gen.ts`; the
  methods' types derive from it. A Tab carries the previous call's `mark` as
  `since`. Its types never reach `ws` (`test:pack` walks the `.d.ts` closure).
- **The CLI carries the event window across calls.** Each call is a process, so
  it keeps each tab's last mark in `/tmp/booey-<port>.marks.json` and sends it as
  `since` with `-t`. A kept mark refused with `DAEMON_RESTARTED` is dropped and
  the call runs again: that refusal comes before any line runs. The daemon keeps
  no "previous call"; a run with no `since` looks from its own start.
- **The daemon's lifetime.** The client starts it when the port refuses the
  connection (`/tmp/booey-<port>.log`). It writes `/tmp/booey-<port>.pid` only
  once it listens, so a start that lost a race claims nothing. It ends after
  `BOOEY_IDLE_EXIT_MS` with no request in flight and no lease; a connected
  browser does not count. `/shutdown` and the idle end both drain: stop
  listening at once, answer what is in flight, then end. Before its first
  request a client compares `code` in `/status` with its own `codeId()` and
  replaces a daemon with older code (the working tree edited since it started);
  never one with newer code. Tab handles continue across daemons
  (`/tmp/booey-<port>.handles`), so an old handle never names another tab. A run waits for its
  browser's hello up to `BOOEY_BROWSER_WAIT_MS` (one redial: `RECONNECT_MAX_MS`
  + 1s), so the first run on a daemon just started is not `NO_BROWSER`.

## Distribution

The package is `@wuwe1/booey`, from `github.com/wuwe1/booey`. A consumer can
install the git tag; `prepare` builds it.

- **The package version and the protocol version are independent.**
  `PROTOCOL_VERSION` (`daemon/wire.ts`) moves only when the wire moves.
  `package.json` → `booey.protocolVersion` states which protocol a release
  speaks. `scripts/check-versions.mjs` checks it against `wire.ts` and
  `extension/wire.gen.js`, and the package version against the manifest's.
- **Node does not strip types under `node_modules`**
  (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). That is why `dist/` exists.
  `tsconfig.build.json` sets `rewriteRelativeImportExtensions`, so the source
  keeps honest `./config.ts` specifiers. Never rewrite imports to `.js`. The
  build copies `lang/prelude.booey` next to `dist/lang/prelude.js`.
- **A git-tag install builds on the consumer's machine.** pnpm blocks dependency
  build scripts by default; allow this package (`allowBuilds` in
  `pnpm-workspace.yaml`).
- **`test/pack.mjs` is the only test that sees the published shape.** It packs,
  installs into a `node_modules`, loads the packaged extension in Chromium, and
  drives the packaged daemon, CLI and client. It runs the CLI without blocking
  its own process: its page server lives there.
- **The extension cannot reach a browser through npm.** A person points "Load
  unpacked" at `booey ext path`. The tag's GH release carries a zip.
- **`extension/manifest.json` pins `key`**: the extension ID is
  `dnjdeckelhabngmngmmmhgjnkfhadabl`. Each browser's id and label live in
  `chrome.storage.local`, scoped to that ID. `version:check` fails if the key
  goes or changes. The private key is `extension-key.pem` at the repo root,
  gitignored; never commit or publish it.
- **`booey doctor`** catches the typical failure: the daemon updated, the
  extension not reloaded, the socket closed with `4000`, and the extension stops
  redialing. The toolbar button shows it too (grey; grey with a red "!" after a
  4000).
- To release: bump `package.json` and `extension/manifest.json` together, run
  `npm run check`, tag `v<version>`, and push. The npm publish is gated on the
  repo variable `NPM_PUBLISH`.

## Testing

`npm run check` runs everything below; all of it must be green before you say
done or commit. Expect `test:unit` with 69 pass, `test:e2e` `PASS=138`, and
`test:pack` `PASS=18`, each with no failure.

- **Unit, no browser.** `daemon.test.ts` checks the lifetime: an idle daemon
  ends, a request in flight keeps it and it keeps listening, `/shutdown` drains,
  handles continue, and a client replaces a daemon with older code but not one
  with newer (copies of the tree in other processes). `core.test.ts` feeds facts and checks the projection,
  settle and the invariant. `lang.test.ts` checks expansion, hygiene, `--find`,
  the static errors with line and column, `args` (a value stays a value), and
  libs and their no-shadowing. `sdk.test.ts` sends every verb in `sigs.gen.ts`
  through the real compiler and checks that no value is in the text.
  `sdk-types.ts` is checked by tsc only. `capture.test.ts` and `refs.test.ts`
  run on Chromium output recorded in `test/fixtures/capture`.
- **`test/e2e.mjs`, real Chromium.** The browser is the pinned `playwright-core`
  build (`BOOEY_CHROME` overrides), so it moves only when package-lock moves;
  each dependabot bump is a Chrome upgrade checked against what the code holds as
  measured. The suite starts its own daemon on a free port and loads a copy of
  `extension/` that dials it. It covers: open in the agent window, leaving the
  person's window alone; snap, find, `--find`, `$_`, `AMBIGUOUS_MATCH`,
  `NO_MATCH`; click receipts (quiet, `+N req`, `navigated →` for anchor, form GET
  and POST, `location.href`); every expect kind and its failure text; the
  new-tab guard (a `target=_blank` click and Enter on a focused link open behind,
  with no focus and no activation; a link the page handles is left alone; a GET
  form with target `_blank`, by its button or by Enter in a field, opens its URL
  behind; a form the page handles is left alone); a file
  input opens no dialog; `STALE_REF`, `UNKNOWN_REF`, an inserted twin, below the
  fold, a covered element; a ref after a detach; a session attached behind the
  worker's back; a service-worker restart that keeps the attachment and its
  refs; `PAGE_ERROR` vs raw `cdp`; a dialog ending a click, and `accept`; request
  bodies; a cross-site frame (`cdp --frame`, a frame-ref click); derived names
  equal to Chrome's AX names; the dialog probe (what Chrome answers while an
  alert is open must equal `ANSWERS_DURING_DIALOG`; the failure prints the set);
  the toolbar's looks; the popup (state, Stop → 409 `STOPPED`, pause → 423
  `PAUSED`, resume); the `/run` program interface (args, values, libs, `since`,
  `DAEMON_RESTARTED`, `/log` reset, leases and `TAB_BUSY`, the TTL, a caller that
  went away); a run the moment a new daemon listens (it waits for the
  browser's redial); the typed client on the same daemon; and the CLI as separate
  processes (an expect in the next call sees the previous call's request; a kept
  mark from an earlier daemon is dropped).
- **Assertions have teeth, checked by mutation.** A guard that never arms fails
  four checks (the page's tab comes to the front, the agent window takes focus).
  A lease released at each run's end fails the `TAB_BUSY` check. No line-boundary
  cancel fails the cancel check. A client that sends no `since` fails "an expect
  in the next call still sees the click's response". A CLI that keeps no mark
  fails the CLI's next-call check; no retry after `DAEMON_RESTARTED` fails the
  kept-mark check. No wait for the browser's hello fails the new-daemon check. No
  submit listener in the guard fails the three form checks and "no window took
  focus". In `daemon.test.ts`: no idle timer, a timer a request does not clear, a
  drain that does not wait, no handoff, and a handoff that ignores which code is
  newer each fail their test.
  The `Page.enable` barrier has no check with teeth on real Chrome yet (issue
  #12). Keep them that way. An assertion that passes under the bug it names is
  worse than none.
- The e2e sets `BOOEY_LEASE_WAIT_MS=1500` so `TAB_BUSY` is reachable. Waits in
  tests use `setTimeout` polling or the log, never shell `sleep`.
- There is no mock browser: a mock agrees only with its own assumptions. A
  replay layer (recorded facts answering the primitives) is issue #12.

## Conventions

- **TypeScript in `core/`, `lang/`, `daemon/`, `clients/`, `cli/`; plain JS in
  `extension/`.** Use only erasable syntax: no `enum`, `namespace`, decorators,
  or parameter properties; import with real `.ts` extensions. The one runtime
  dependency is `ws`.
- **A protocol change** bumps `PROTOCOL_VERSION` in `daemon/wire.ts`, then runs
  `npm run gen`, then bumps `booey.protocolVersion` in `package.json`, then
  updates `docs/SPEC.md`.
- **Never edit a generated file by hand**: `extension/wire.gen.js`,
  `clients/ts/sigs.gen.ts`, SPEC's generated blocks. `npm run gen:check` fails
  when one is stale. biome skips `sigs.gen.ts` so the check sees what was written.
- **Keep `docs/SPEC.md` in sync** with the routes, the language, the errors, and
  the wire. Drift is a defect.
- **Two docs, two jobs.** SPEC is normative and present-tense, in English.
  design.md is the reasoning with measured numbers and sources, in Chinese.
  Neither keeps a history; superseded reasoning lives in git.
- **Every measured Chrome behaviour has three things**: one owner in the code (a
  table or a function), a check on real Chromium in `test:e2e`, and an escape
  hatch for the caller (`cdp`, `call`, a flag).
- Match the style of the code around you (small functions, early returns, the
  same comment density).

## Gotchas

- **A tab attaches on first use, with the base events.** Requests are recorded
  from the attach on: a request already in flight when Network turns on is
  unseen until it ends. `open` attaches while the tab is still blank, so it sees
  every request of the page.
- **A ref works only after a snapshot or a find showed it, in that document.**
  After a detach and a new attach it works again while its document is still
  loaded (backendNodeIds outlive a session; measured). Never store refs; store a
  fingerprint (`snap --fp`).
- **An open JS dialog blocks the page.** Chrome answers only the methods in
  `ANSWERS_DURING_DIALOG`; `Browser.cdp` refuses the rest at once with 409
  `DIALOG_OPEN`. A second CDP client (DevTools, Playwright) may answer the dialog
  first; then Chrome says "No dialog is showing". Playwright dismisses every
  dialog nobody listens for, so the e2e adds an empty listener.
- **A navigation drops the old document's response bodies**, and a detach drops
  the whole buffer.
- **The input's answer can beat the `Page.frameRequestedNavigation` it caused.**
  That is why the envelope sends a `Page.enable` barrier before it settles
  (Playwright's `inputActionEpilogue`). Chrome reports a `pushState` as a load
  start too, so a commit, not a start, makes a new document.
- **`hello` must carry a non-empty `browser` and the current `version`.** Else the
  daemon closes with `4000` and the extension stops redialing for good. Keep the
  `type`/`version` names.
- **"Another debugger is already attached" after a worker restart means our own
  session.** Chrome keeps the extension's sessions across a worker restart; the
  worker's memory does not. The extension probes (`ownsSession`) on start and on
  that attach error, and adopts its own session. `getTargets()` marks a tab
  attached whoever holds it; only the probe tells ours.
- **`Target` has no `enable`** (`-32601`); its events come from `setAutoAttach`.
- **`DOM.getNodeForLocation` takes document coordinates; `DOM.getContentQuads`
  answers viewport ones.** Add the frame's scroll offset before a hit test. In an
  OOPIF, the tab's session hits the host iframe; the frame's own session finds
  the element.
- **Cross-origin is not cross-site.** A subdomain iframe stays in-process and
  never becomes an OOPIF. Test OOPIF handling with another site.
- **captureSnapshot bounds are document coordinates.** A child document's bounds
  start at its own origin; the daemon shifts them by the host's box.
- **`Runtime.evaluate` through `chrome.debugger` bypasses page CSP.** That is the
  reason for this design. Do not switch to `executeScript`.
- **chrome.debugger shows a yellow "an extension is debugging this browser"
  banner** while attached. It is an accepted cost.
- **The MV3 service worker dies after about 30s idle.** Keep all three defences:
  the offscreen-document heartbeat (prevention), the daemon's 25s ping, and
  `chrome.alarms` (30s floor; resurrection only).
- **`windows.create({state: "minimized"})` takes focus** (measured). The agent
  window is created with `focused: false` instead.
- The daemon's files are per port: `/tmp/booey-<port>.{pid,log,marks.json,handles}`.
  `booey daemon stop` removes the pid file and the marks; `handles` stays, so no
  handle is reused.

## Git

One developer. Commit to `main` directly (no branch, no PR). The commit subject is
`type: description`. Do not add a `Co-Authored-By` trailer. Push only when the
user asks.

Tags are releases: `v<version>`, matching `package.json`. Tag only when the user
asks. A pushed tag triggers `.github/workflows/release.yml`.

## Working with the user

- **Verify before you say done and before you commit.** `npm run check` must be
  green. An edit can mis-apply without a message on a large file, so re-read the
  region after you edit it.
- **Observation is not inference.** Confirm command output by reading the files.
- **Explain before you edit.** For non-trivial work, state what and why, then stop
  for the user's go-ahead before you implement.
- **Ask in plain text.** Do not use structured question UIs.
- **Look at open-source precedents before you design.** Dispatch a background
  subagent to research, with sources. The `browserbase/stagehand` and
  `browser-use` checkouts live in `~/Developer/browser_agent/`.
