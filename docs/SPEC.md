# Booey SPEC (protocol 9)

This file is the contract: the HTTP surface, the language, what one line does,
the facts, the errors, and the wire between the daemon and the extension. It says
what is true now. The reasons are in `docs/design.md`.

```
caller (agent, CLI, clients/ts) ──HTTP──▶ daemon ──WS──▶ extension ──chrome.debugger──▶ tab
```

One daemon serves many browsers. Each browser runs the extension, which holds the
debugger sessions and the person's off switch. Every caller uses the same four
routes; there is no privileged consumer.

## Addressing

- **Port.** The daemon listens on `127.0.0.1:9225` (`DEFAULT_PORT`). `BOOEY_PORT`
  or the CLI's `--port` change it. The extension dials `DEFAULT_PORT`, or the
  port in `booey.json` inside its directory (`booey ext prepare --port N`).
- **Browser.** A persistent random id per Chrome profile (minted in
  `chrome.storage.local` on first run) and a label the person sets in the popup.
  A `/run` names one with `browser` (id or label). With one browser connected it
  may be left out; with several it is 400 `AMBIGUOUS_BROWSER`. A run whose
  browser is not connected yet, or not connected now, waits for its hello up to
  `BOOEY_BROWSER_WAIT_MS` (`RECONNECT_MAX_MS` + 1s: one redial of the
  extension), then fails 503 `NO_BROWSER` or 404 `UNKNOWN_BROWSER`. A daemon a
  caller just started is not refused in the gap before the browser redials.
- **Tab.** A handle `t<n>` from one daemon-wide counter: unique across browsers,
  alive as long as the tab and the daemon. A handle names its browser, so a run
  with `tab` needs no `browser`. The counter continues across daemons on one port
  (`/tmp/booey-<port>.handles`): a handle from an earlier daemon is 404
  `UNKNOWN_TAB`, never another tab.
- **Ref.** `e<n>` names an element a `snap` or `find` showed; `f<k>e<n>` one in
  frame `f<k>` (an out-of-process frame). A ref is a backendNodeId pinned to the
  document that showed it: it works until that frame navigates (409 `STALE_REF`)
  or its node goes. A ref never shown is 404 `UNKNOWN_REF`.
- **Cursor.** `<boot>.<seq>`: a position in one browser's fact log. `boot` is a
  random id of the daemon process. A cursor from another process is not ours:
  `/log` reads it as `reset`, `/run` refuses it with 409 `DAEMON_RESTARTED`.
- **Lease.** An id the daemon gives for `lease: true`; see Leases.

## HTTP surface

| route | what |
|---|---|
| `POST /run` | compile a script, then run it line by line; the transcript and each line's value |
| `GET /log?browser=&since=&wait=&limit=` | the facts after a cursor, long-polled |
| `GET /status` | the browsers, their link, their agent tabs |
| `POST /shutdown` | drain, then end (see Lifetime) |
| `GET /ext` (WebSocket) | the extension's link |

Every failure is non-2xx with `{error, code, retriable}`. `error` is a sentence;
branch on `code`. A run that fails on a line answers with that line's status and
still carries the whole run.

### POST /run

Request:

```jsonc
{
  "script": "open https://example.com\nclick --find \"More\"\nexpect navigated",
  "args": { "q": "shoes" },          // $name at the top level, bound as values
  "lib": [{ "name": "site.booey", "text": "def ...\n" }], // defs and fns only
  "tab": "t3",                       // the starting tab (else the script opens or picks one)
  "browser": "work",                 // id or label, when no tab is given
  "since": "4f1c2a9e.812",           // a previous reply's mark
  "lease": true,                     // or a lease id
  "leaseMs": 30000,                  // the lease's TTL
  "release": false                   // end the lease after this run
}
```

- `script` is required. It compiles as a whole before anything is sent; a
  problem is 400 `BAD_SCRIPT` listing every one with line and column. A script
  with no lines is allowed only with `lease`.
- `args` values never enter the script text: each becomes a typed literal bound
  to `$name`. A JSON string, number, boolean, array, object or null is itself;
  three object shapes name the types JSON lacks: `{"ref": "e12"}`,
  `{"tab": "t3"}`, `{"re": "a.c", "flags": "i"}`. A name is a letter, then
  letters, digits or `_`.
- `lib` files hold `def` and `fn` lines only. A def there cannot reuse a
  shipped name or another file's; an error names the file.
- `since` sets where an event `expect` before the run's first action looks
  from. Without it, that window starts at the run.

Reply (200, or the failed line's status):

```jsonc
{
  "ok": true,
  "steps": [
    { "line": 1, "step": "find \"More\"", "ok": true, "result": "1 match\ne12 link \"More\"",
      "value": ["e12"], "type": "refs" },
    { "line": 2, "step": "click $1", "ok": false,
      "error": { "code": "STALE_REF", "message": "..." }, "repaired": ["..."] },
    { "line": 3, "step": "expect navigated", "ok": false }   // not run
  ],
  "tab": "t3",                // the current tab at the end
  "text": "✓ find ...\n✗ click $1: STALE_REF ...\n- expect navigated\n-- t3 work https://... \"Title\"",
  "boot": "4f1c2a9e",
  "mark": "4f1c2a9e.840",     // the last action's mark: the next call's since
  "lease": { "id": "…", "ttlMs": 30000 }   // while a lease is held
}
```

- `value` is the line's result as data, `type` its type in the language
  (`refs`, `ref`, `tab` as a handle, `string`, `num`, `bool`, `json`).
- The run stops at the first failed line. The lines after it are listed with
  `ok: false` and no error.
- If the caller closes the request, the run stops before its next line with 409
  `CANCELLED`. A line already dispatched is never cut short.

### The transcript

One line per script line, then a trailer:

```
✓ <line>[ → <result>]       a result with newlines follows on its own lines
✗ <line>: <CODE> <message>
- <line>                     not run
  ↺ <repair>                 a change booey undid after that line
-- <handle> <browser label> <url> "<title>"
```

### GET /log

`since` is a cursor (empty: from the start), `wait` the most milliseconds to park
when nothing is newer (at most 30000), `limit` the most facts (default 500).
Answer: `{facts, head, truncated, reset}`. `head` is the cursor to pass next.
`truncated: true` means facts after `since` fell off the ring; `reset: true`
means the cursor was another process's and the read started over. Neither is
ever dropped: lost facts and silence must not look the same. A long-poll wakes
on the next fact; it never polls.

### GET /status

`{version, code: {id, time}, browsers: [{id, label, up, paused, head, agentWindow, tabs: [{handle, url, title}]}]}`.
`version` is the protocol. `code` identifies the code the daemon runs: a hash
of `core/`, `lang/` and `daemon/`, and their newest mtime. `tabs` lists the tabs
booey opened. `head` is the browser's log head as a cursor.

### Lifetime

- A caller starts the daemon when nothing listens on the port (the client and
  the CLI do it themselves).
- It ends after `BOOEY_IDLE_EXIT_MS` (30 min) with no request in flight and no
  lease. A connected browser alone does not keep it; the extension redials the
  next one.
- `POST /shutdown` and the idle end both **drain**: the daemon stops listening at
  once (a new daemon can bind), answers the requests it has, with
  `Connection: close`, and then ends. Leases end with it.
- **Handoff.** Before its first request, a client reads `/status`. If the
  daemon's `code.id` differs from its own and its `code.time` is older (or it
  has no `code`), the client asks it to drain and starts its own. A daemon with
  newer code is used as it is, so two installs on one port never take turns.

## The language

A script is lines. Blank lines and `# comments` are skipped. A line is a head
word and tokens split on spaces:

| token | form |
|---|---|
| string | `word` or `"double quoted"` (`\"` and `\\` escape) |
| number | `12`, `1.5` |
| regex | `/re/flags` |
| JSON | `{…}` or `[…]`, balanced |
| ref | `e12`, `f1e3` |
| step | `$3` (line 3's value), `$_` (the previous line's) |
| parameter | `$name`: an argument, or a def's parameter |
| flag | `--name` or `--name value` |

`def name p:type ...` starts a definition; its body is the indented lines after
it. `fn name "<js>"` names a page function `call` can run. Types: `ref`,
`string`, `num`, `bool`, `json`, `regex`, `tab`, `rest` (the rest of the line, as
written), or an enum `a|b|c`.

The script compiles as a whole: every def is expanded (hygienically: a def's
names never capture the caller's), every argument's type is checked, every `$N`
must name an earlier line, and every tab-scoped line must have a current tab.
The current tab starts as `tab` (else none) and moves with `open` and `tab`. It
belongs to the script; the daemon keeps none between runs.

An action names its element by a ref, a `$N`, or `--find "text" [--role r]`:
the one visible interactive element whose name, text or value holds the text
(none: 404 `NO_MATCH`; several: 400 `AMBIGUOUS_MATCH` listing their refs).
`--unless $N` skips the line when line N's value is true. `--settle ms` sets the
line's settle cap; `--no-settle` skips settling.

### Primitives

<!-- BEGIN GENERATED: primitives (scripts/gen-spec.mjs; do not edit) -->
| primitive | effect | what it does |
|---|---|---|
| `open url:string` | act | a new tab in the agent window, attached, then navigated; it becomes the current tab |
| `tab which:regex` | read | make a tab current: a handle (t7) or a /regex/ over its URL and title |
| `close [tab:tab]` | act | close a tab booey opened (default: the current one) |
| `activate [tab:tab]` | act | make a tab the active one of the agent window (never takes the person's focus) |
| `snap [--chars num] [--all] [--interactive] [--ax] [--fp]` | read | the page as text, with refs for what it shows |
| `find text:string [--role string] [--chars num]` | read | every visible interactive element whose name, text or value holds the text |
| `pointer el:ref action:click\|down\|move\|up [--button left\|right\|middle] [--count num]` | act | trusted mouse input at the element's centre, after a hit test |
| `key chord:string` | act | press a key or chord: Enter, Escape, Control+A, Shift+Tab |
| `keys text:string` | act | type the text one key event per character (for pages that listen to keys) |
| `text text:string` | act | insert the text where the focus is (one input event; empty deletes the selection) |
| `call [el:ref] fn:string [args:json] [--read] [--as json\|bool\|string\|num]` | by its arguments | run a page function (a fn name or JavaScript) with the element as this; by value |
| `cdp method:string [params:json] [--frame string]` | by its arguments | a raw CDP command on the tab (or --frame f1's session); Input.* is unguarded |
| `query what:requests\|tabs\|body\|url\|title\|dialog [arg:regex] [--bodies] [--chars num]` | observe | read the log and the world now: requests [/re/], tabs, body <id>, url, title, dialog |
<!-- END GENERATED: primitives -->

`expect <predicate> [--within ms] [--since $N] [--unless $N]` is the one wait
and the one assertion. Its predicate is one of three kinds, fixed at compile
time:

| kind | predicate | how it holds |
|---|---|---|
| value | `$N = "x"`, `$N ~ /re/`, `$N count n` | checked once, now |
| state | `[not] text "x"`, `url /re/`, `title /re/`, `<ref> visible\|hidden\|checked\|unchecked\|enabled\|disabled\|focused` | now, or on the next change within `--within` (default 5000ms); a text wait re-arms in a new document |
| event | `[no] response\|request [/re/] [status n]`, `navigated`, `dialog`, `opened` | in the log since the previous action's mark (or `--since $N`'s line, or the request's `since`); `no` is checked once |

A pass reports `held at once` or `held after Nms`, an event pass what it saw. A
failure is 422 `EXPECT_FAILED` saying what was expected, the window, and the
closest thing seen.

### Verbs

The verbs are defs in `lang/prelude.booey`, written in the language itself.

<!-- BEGIN GENERATED: verbs (scripts/gen-spec.mjs; do not edit) -->
| verb | expands to |
|---|---|
| `click el:ref` | `pointer $el click` |
| `dblclick el:ref` | `pointer $el click --count 2` |
| `rightclick el:ref` | `pointer $el click --button right` |
| `hover el:ref` | `pointer $el move` |
| `fill el:ref text:string` | `call $el focusSelectAll`<br>`text $text` |
| `type el:ref text:string` | `call $el focusEnd`<br>`text $text` |
| `press chord:string` | `key $chord` |
| `select el:ref option:string` | `call $el selectOption $option --as bool`<br>`expect $1 = true` |
| `check el:ref` | `call $el isChecked --read --as bool`<br>`pointer $el click --unless $1`<br>`call $el isChecked --read --as bool`<br>`expect $3 = true` |
| `uncheck el:ref` | `call $el isUnchecked --read --as bool`<br>`pointer $el click --unless $1`<br>`call $el isUnchecked --read --as bool`<br>`expect $3 = true` |
| `gettext el:ref` | `call $el textOf --read --as string` |
| `getvalue el:ref` | `call $el valueOf --read --as string` |
| `gethtml el:ref` | `call $el htmlOf --read --as string` |
| `getattr el:ref name:string` | `call $el attrOf $name --read --as string` |
| `eval js:rest` | `call $js` |
| `scrollto el:ref` | `call $el scrollIntoView` |
| `scroll dir:string` | `call scrollPage $dir` |
| `goto url:string` | `cdp Page.navigate {"url": $url}`<br>`expect navigated` |
| `reload` | `cdp Page.reload`<br>`expect navigated` |
| `back` | `call historyBack`<br>`expect navigated` |
| `forward` | `call historyForward`<br>`expect navigated` |
| `accept` | `cdp Page.handleJavaScriptDialog {"accept": true}` |
| `dismiss` | `cdp Page.handleJavaScriptDialog {"accept": false}` |
| `answer text:string` | `cdp Page.handleJavaScriptDialog {"accept": true, "promptText": $text}` |
<!-- END GENERATED: verbs -->

## One line

Every line, a primitive or a def's call, runs in one envelope:

```
resolve its element → arm the new-tab guard → mark → dispatch (an open dialog ends it)
→ disarm → Page.enable barrier → settle → receipt → invariant and repair
```

- **Settle.** After the barrier, wait up to 150ms for a navigation to start only
  if the line navigates itself or the page requested one; then for its load;
  then 100ms with no request in flight that started after the mark; at most 5s.
  A line that does not act does not settle.
- **Receipt.** What happened since the mark: `navigated → <url>`, `+N req`,
  `dialog open (<type>: <message>)`, `file chooser opened`, `opened <url>
  behind, in <handle>`, `quiet`, `still busy at the cap`.
- **Dialog.** A JS dialog blocks the page. While one is open, a command Chrome
  would not answer (`ANSWERS_DURING_DIALOG` in `daemon/methods.ts`, measured) is
  409 `DIALOG_OPEN`; `accept`, `dismiss` or `answer` close it.
- **New-tab guard.** A line that can make a click or a key arms an
  isolated-world listener. A `target=_blank` link, or a GET form submitted with
  target `_blank` (the submitter's `formtarget`, `formmethod`, `formaction`
  first), that the page did not handle itself opens behind, in the agent window,
  instead of in front. A form's URL is its fields as `FormData(form, submitter)`,
  UTF-8 urlencoded into the action's query. A POST form is not stopped: the
  invariant repairs what it opens.
- **Invariant.** A focus change or a tab activation the line did not ask for is
  undone after it, in booey's own windows only, and reported as `↺`.
- Input is never retried after it was dispatched.

## Tabs and windows

`open` makes the agent window on first use (unfocused) and opens tabs there,
inactive. `close` and `activate` act only on tabs booey opened; `activate` never
takes the person's focus. `tab /re/` picks any tab of the browser by URL or title.
A tab is attached (the debugger, the base events, focus emulation) on first use.

## The person's controls

The popup belongs to the browser's owner and works without the daemon:

- **Stop** on a tab detaches it at once; a run on it ends with 409 `STOPPED`.
  A later run may use it again.
- **Pause** detaches every tab and refuses every command with 423 `PAUSED` until
  the person resumes. It survives a worker restart.

## Leases

A run holds each tab it acts on until it ends. Another caller's run waits for it
up to `BOOEY_LEASE_WAIT_MS` (10s), then fails 409 `TAB_BUSY`.

- `lease: true` takes a lease that outlives the run (on `tab` at once, else on
  each tab the run acts on). The reply carries `lease: {id, ttlMs}`.
- A run with `lease: <id>` runs inside it; one run at a time (409 `TAB_BUSY`).
- `release: true` ends it after the run. It also ends `leaseMs` (default 30000)
  after its last run, and on the person's Stop. After that its id is 404
  `UNKNOWN_LEASE`.

## Facts

Each browser has one append-only log; each fact has a `seq` and an `at`.

| kind | from |
|---|---|
| `cdp` | a subscribed CDP event (`tab`, `session`, `method`, `params`) |
| `tab.created`, `tab.removed`, `tab.activated`, `tab.updated`, `tab.moved` | chrome.tabs |
| `window.created`, `window.removed`, `window.focused` | chrome.windows |
| `debugger.detached` | chrome.debugger (`byPerson` for the popup's Stop) |
| `frames` | a frame tree booey read (`loaders`: frameId → loaderId) |
| `link.up`, `link.down` | the extension's link |
| `attached`, `asked`, `owned`, `snap`, `step`, `repaired` | booey itself |

The base subscription on every attachment and every out-of-process frame session
is `BASE_EVENTS` (`daemon/config.ts`): Page lifecycle and dialogs, the four
Network request events, Target.

## Errors

<!-- BEGIN GENERATED: errors (scripts/gen-spec.mjs; do not edit) -->
| code | HTTP | retriable | when |
|---|---|---|---|
| `BAD_REQUEST` | 400 |  | a malformed body: not JSON, a bad `since` cursor, a lease of another browser; `close` or `activate` of the person's tab; an unknown key or modifier; `call` arguments to a value that is not a function |
| `BAD_SCRIPT` | 400 |  | `/run`: the script, its `args` or its `lib` did not compile (every problem, with line and column); nothing ran |
| `AMBIGUOUS_BROWSER` | 400 |  | no `browser` given and more than one is connected, or the selector matched several |
| `AMBIGUOUS_TAB` | 400 |  | `tab /re/` matched several tabs |
| `AMBIGUOUS_MATCH` | 400 |  | an action's `--find`, or a `$N` that names a `find`, matched several elements; the message lists them with their refs (now usable) |
| `NOT_FOUND` | 404 |  | an unknown route; `cdp --frame` of a frame not in the tab now |
| `UNKNOWN_BROWSER` | 404 |  | the selector matched no browser within BOOEY_BROWSER_WAIT_MS |
| `UNKNOWN_TAB` | 404 |  | no tab with that handle, it closed, or it is in another browser; `tab /re/` matched none |
| `UNKNOWN_REF` | 404 |  | a malformed ref, or one no snapshot or find of this tab showed |
| `NO_MATCH` | 404 | ✓ | an action's `--find`, or a `$N` that names a `find`, matched no visible interactive element (it may not be rendered yet) |
| `TAB_DETACHED` | 409 | ✓ | the tab's debugger session ended mid-line (DevTools took it, or the tab closed) |
| `STALE_REF` | 409 |  | the ref's document is gone (its frame navigated), or its node is |
| `NOT_INTERACTABLE` | 409 | ✓ | the element has no box or something covers it (the message names the cover) after `ACTIONABLE_MS` |
| `TAB_BUSY` | 409 | ✓ | another run or lease held the tab past `BOOEY_LEASE_WAIT_MS`, or the lease is running another run |
| `DEBUGGER_BUSY` | 409 |  | Chrome refused the attach, and the session is not this extension's |
| `DIALOG_OPEN` | 409 | ✓ | a JS dialog blocks the page and the line needs the page; the message names the dialog; `accept`, `dismiss` or `answer` it |
| `CDP_ERROR` | 422 |  | Chrome refused the command; the message is Chrome's reason |
| `PAGE_ERROR` | 422 |  | a page function (`call`, `eval`, a read) threw, or returned another type than `--as` names; the message is the exception text |
| `UNKNOWN_LEASE` | 404 |  | the lease was released, ran out its TTL with no run, or belongs to an earlier daemon process |
| `DAEMON_RESTARTED` | 409 |  | a cursor (`since`) from an earlier daemon process; its tabs and leases are gone too |
| `CANCELLED` | 409 |  | the caller closed the request; the run stopped at a line boundary, never mid-dispatch |
| `EXPECT_FAILED` | 422 |  | `expect`: the predicate did not hold (a value at once, a state or an event within its window); the message says what was expected, the window, and the closest thing seen |
| `PAUSED` | 423 |  | the person paused booey in this browser (popup); nothing runs until they resume it |
| `STOPPED` | 409 |  | the person stopped booey on this tab (popup) while the step ran |
| `INTERNAL` | 500 |  | a daemon bug |
| `NAV_FAILED` | 502 | ✓ | a navigation (`open`, `goto`, a raw `Page.navigate`) answered `net::ERR_*` |
| `NO_BROWSER` | 503 | ✓ | no browser connected within BOOEY_BROWSER_WAIT_MS (the message says to load the extension) |
| `EXT_DISCONNECTED` | 503 | ✓ | the browser's link is down, mid-command or while it reconnects |
| `TIMEOUT` | 504 | ✓ | a command to the extension got no answer within `BOOEY_CMD_TIMEOUT_MS` |
<!-- END GENERATED: errors -->

## daemon ↔ extension

JSON over one WebSocket per browser at `ws://127.0.0.1:<port>/ext`. The types
are `daemon/wire.ts`; the extension reads them through JSDoc under
`// @ts-check` and gets its constants and two pure functions from the generated
`extension/wire.gen.js`.

**Hello** (the extension's first message):
`{type: "hello", version, browser, label, windows, tabs, attached, paused}`.
`attached` lists the tabs whose debugger session this extension holds (found
again by probing after a worker restart). A wrong `version` or an empty `browser`
is closed with **4000**, and the extension stops redialing until it is reloaded.
A hello with a known browser id replaces that browser's link: commands in flight
on the old one fail 503 `EXT_DISCONNECTED`. The daemon re-attaches every tab in
`attached`, which re-installs its filter.

**Daemon → extension.** Every command has a numeric `id`:

| command | does |
|---|---|
| `{type: "cdp", tab, method, params?, session?}` | `chrome.debugger.sendCommand` |
| `{type: "attach", tab, filter, setup}` | attach if not attached, install the event filter, run every `setup` call at once; answers one outcome per call |
| `{type: "detach", tab}` | `chrome.debugger.detach` |
| `{type: "chrome", call}` | one of `tabs.create`, `tabs.activate`, `tabs.remove`, `windows.create`, `windows.focus` |

plus `{type: "ping"}` every 25s.

**Extension → daemon:** `{id, ok: true, result}` or `{id, ok: false, err: {kind,
message, cdpCode?}}`; `{type: "event", tab, method, params, session?}` for an
event that passed the filter; `{type: "chrome", fact}` for a tab or window
change; `{type: "paused", paused}`; `{type: "pong"}`.

Chrome's error text is read once, in the extension (`classifyChromeError`):
`no_tab`, `not_attached`, `debugger_busy`, `no_session`, `cdp` (with Chrome's
code), `chrome`, `paused`. The daemon maps kinds to codes and never reads the
text. The extension redials with a backoff from 1s to `RECONNECT_MAX_MS` (5s,
in `wire.ts`).

## Clients

`clients/ts` (`@wuwe1/booey`) is a typed client over the same routes:
`booey({port, browser, lib, autoStart})` → `open(url)`, `tab(handle | RegExp)`,
`run(script | template)`, `status()`, `log({since})`. A `Tab` has one method per
primitive and verb, typed from `clients/ts/sigs.gen.ts` (generated from the
kernel table and the prelude); each call is one `/run` whose values are all
`args`, carrying the previous call's `mark` as `since`. `batch` runs several lines
in one run; `hold` takes a lease; every failure is one `BooeyError` with `code`,
`status` and the run. The client starts the daemon (detached, logging to
`/tmp/booey-<port>.log`) when nothing listens on the port, and hands off from a
daemon with older code (see Lifetime); the daemon writes `/tmp/booey-<port>.pid`
once it listens.

The CLI (`booey`) is the same: `booey run '<script>'` (or `-f file`, or `-`),
`booey <line>` for one line, `booey daemon start|stop|status`, `booey ext
path|prepare|zip`, `booey doctor`. It exits 1 on a failed line and 2 on a script
that did not compile. Each call is a process of its own, so the CLI keeps each
tab's last mark in `/tmp/booey-<port>.marks.json` and sends it as `since` with
`-t`: an event expect in one call sees the previous call's action, as with a
client's Tab. `--since` overrides it. A kept mark that the daemon refuses with
`DAEMON_RESTARTED` is dropped, and the call runs again without it (nothing ran
the first time).
