# Booey SPEC (protocol v7)

This is the contract between the three segments: daemon, extension, and CLI. It
covers only the contract — the message schema, the HTTP endpoints, the error
codes, and the addressing. The design rationale and the history live in the git
log. The prose is Simplified Technical English; keep it that way.

```
caller (CLI / agent) ──HTTP──▶ daemon ──WS──▶ ext ──chrome.debugger──▶ tab
```

| segment | protocol |
|---|---|
| CLI ↔ daemon | HTTP (synchronous) |
| daemon ↔ ext | WebSocket (JSON) |
| ext ↔ tab | chrome.debugger |

## Concurrency model

```
between browsers   parallel   separate ExtConns
between tabs       parallel   separate lanes
within one tab     mixed      ordered commands serialize,
                              listed reads overlap up to 8
```

A command is ordered by default. A command is unordered only when its method is
in `UNORDERED_CDP_METHODS` (`daemon/config.ts`). An ordered command holds its tab
alone: it waits until the lane is empty, and no command starts behind it until it
answers. This covers every command that can conflict in a tab: input dispatch,
navigation, focus, and dialogs. The unordered list holds pure reads
(`Accessibility.*`, `DOMSnapshot.captureSnapshot`, `DOM.get*`,
`Page.captureScreenshot`, and so on). A snapshot sends one capture per renderer at
once, and to serialize those reads would cost one full relay round-trip each.

`POST /send` accepts `"ordered": true|false` to override the class for one
command.

## Event subscriptions

To attach a tab subscribes it to a set of events. Nothing is retroactive: a
subscription covers only the traffic after it starts.

A **selector** is `Domain.method` or `Domain.*`. The list drives two things:

| | derived from | controls |
|---|---|---|
| **domains to enable** | the `Domain` part of every selector | what Chrome generates at all |
| **methods to forward** | the whole selector | what crosses the ext → daemon wire |

The extension filters events before it stringifies, sends, or stores them. An
event that nobody subscribed to costs one `Set.has` lookup and nothing more.

**Presets** (`EVENT_PRESETS` in `daemon/config.ts`):

| preset | selectors | enables |
|---|---|---|
| `nav` (**attach default**) | `Page.frameNavigated` `Page.loadEventFired` `Page.domContentEventFired` `Page.javascriptDialogOpening` | `Page` |
| `net` | `Network.requestWillBeSent` `Network.responseReceived` `Network.loadingFinished` `Network.loadingFailed` | `Network` |
| `console` | `Runtime.consoleAPICalled` `Runtime.exceptionThrown` | `Runtime` |
| `dom` | `DOM.documentUpdated` | `DOM` |
| `targets` | `Target.attachedToTarget` `Target.detachedFromTarget` `Target.targetInfoChanged` | — (see below) |

`net` leaves out `Network.dataReceived` on purpose. That event fires per data
chunk. It is the largest single source of event volume, and nothing here consumes
it. `Runtime` is off by default. It exists to deliver console events, and
`Runtime.evaluate` does not need the domain enabled.

**Ownership is per tab, last writer wins.** There is no refcounting. A tab
already has one owner for focus, navigation, and dialogs, and the daemon is the
only event subscriber. (The popup is a status panel, not a consumer.) Each
`events.set` replaces the tab's whole subscription.

**Validation.** A malformed selector or an unknown preset is a 400. Only the
browser can catch a well-formed selector that names a domain that does not exist
(`Netwrok.*`). So `Domain.enable` failures come back in `result.failed`. A typo'd
domain must not become a subscription that silently matches nothing.

## Page revision

Every tab carries a monotonic `revision`. Any event that means "what you knew
about this page's structure may be stale" bumps it:

```
DOM.documentUpdated · Page.frameNavigated · Page.loadEventFired
Page.domContentEventFired · Page.navigatedWithinDocument
```

```
GET /page?browser=<>&tabId=N
  → { tabId, attached, revision, lastDirty: {method, ts} | null, events, url }
```

Read it before an action and after it. A change means the page moved under you.
This separates "the click did nothing" from "the click opened a dialog and every
index you hold is now wrong". A URL comparison alone does not catch the second
case.

It is a **counter, not a dirty flag**. A flag needs someone to clear it, and once
two callers share a tab there is no owner to clear it. Each caller keeps its own
baseline, and no caller can clear another caller's baseline.

**The fidelity is bounded by the subscription.** The extension drops an
unsubscribed event, and the daemon never learns of it. Measured on a real page
reload: `nav` alone bumps twice; `nav,dom` bumps four times. Ask for `dom` if you
need document-level precision.

The counter resets on attach, detach, and `detached`. Those end the observation,
so a baseline from before the gap must not read as "unchanged" across it.

`clients/ts` builds `settled(tabId, {quietMs})` on this. It waits until no
dirtying event occurs for `quietMs`. It is a correct replacement for
`sleep(3000)` after a click. It watches CDP events on the browser-process side,
not page timers, so it keeps working in a background tab where in-page polling is
throttled almost to a stop.

## Multi-browser model

One daemon serves many browsers at once. Every browser runs the same extension
build. On first run, each profile mints a persistent random **`browserId`** in
`chrome.storage.local`, so per-profile storage makes the ids distinct on its own.
A browser may also carry a user-set **`label`**. Both travel in `hello`.

- **One WS connection per browser.** The daemon wraps each one in an independent
  `ExtConn` with its own command scheduler, attached-tab set, and event cache.
- **No shared queue across browsers.** Each `ExtConn` schedules on its own.
- **Addressing.** A caller selects a target with a `browser` value: its
  `browserId` or its `label`. If the caller omits it, the daemon auto-selects when
  exactly one browser is connected, and otherwise returns a 400.
- **Reconnect keeps identity.** A browser that drops and reconnects sends the same
  `browserId`. The daemon replaces the stale `ExtConn` (close `4002`) and keeps
  the same addressable identity. The id does not drift.

Two constraints hold throughout: the daemon binds `127.0.0.1` with no auth
(same-host trust), and only one debugger can attach to a tab.

## daemon ↔ ext (WS over JSON)

WS path: `ws://127.0.0.1:<port>/ext`. Every command carries a monotonic `id` (a
number, per connection), and its response quotes it. The shape of a message tells
it apart:

- has `id` → a **command** (daemon→ext) or a **response** (ext→daemon)
- has `type`, no `id` → a **push** (`hello` / `event` / `tabs-changed` / `detached` / `pong` / `ping`)

Ids make more than one command in flight possible. They also make it safe to give
up on a command: the daemon drops a response that quotes a **retired id**.

The extension does **not** serialize commands. It answers whatever the daemon
sends, in whatever order the answers come back. The daemon makes all ordering
decisions.

### Hello (first message after connect, required)

```js
{ type: "hello", version: 7, id: "<browserId>", label: "<string>", tabs: [{ tabId, url, title }, ...] }
```

Here `id` is the **browserId** (a string). It is not the numeric message id on
commands.

`version` must equal `7`, and `id` must be a non-empty string. If not, the daemon
closes with code `4000` (version/id mismatch), and the extension stops
reconnecting. `label` may be `""`. A second hello on the same connection is
allowed (for example, after the user edits the label) and updates the label in
place.

### Daemon → Ext

```js
{ id, type: "cdp",        tabId, method, params, sessionId? }  // forward any CDP command
{ id, type: "attach",     tabId, events: [selector] }
{ id, type: "events.set", tabId, events: [selector] }  // replace the subscription
{ id, type: "detach",     tabId }
{ id, type: "tabs.list" }                          // → { tabs: [{tabId, url, title}] }
{ id, type: "tabs.open",     url }                 // → { tab }
{ id, type: "tabs.close",    tabId }               // → {}
{ id, type: "tabs.activate", tabId, focus? }       // → { tab }
{ type: "ping" }                                   // push: no id, answered by `pong`
```

The `tabs.*` commands use `chrome.tabs`, not `chrome.debugger`. They need no
attachment, and they run on the browser's lane, not the tab's lane, even when
they name a tab. So a close does not wait behind a command that hangs in that
tab.

- `tabs.open` calls `chrome.tabs.create({url, active: false})`.
- `tabs.close` calls `chrome.tabs.remove`. If the tab is attached, Chrome also
  detaches the debugger, and the extension sends `detached` (`target_closed`).
  Chrome does not order that push against the response.
- `tabs.activate` calls `chrome.tabs.update(tabId, {active: true})`. This
  selects the tab in its window. Only `focus: true` also calls
  `chrome.windows.update(windowId, {focused: true})`, because that takes OS focus
  from the person who uses the browser.

An unknown `tabId` fails with Chrome's own message, `No tab with id: N.`

`params` may be omitted (treated as `{}`). The extension ignores a command
without an `id`. `attach` and `events.set` answer with
`{ enabled: [domain], failed: [{domain, message}] }`. The extension diffs the
wanted domain set against what is enabled now and emits only the difference, so to
re-push the same state is free and repairs drift after a reconnect.

### Ext → Daemon

```js
// command response — `id` is the id of the command it answers
{ id, ok: true,  result: {...} }
{ id, ok: false, error: { message } }          // chrome.debugger error, no code

// pushes (no corresponding request)
{ type: "hello", version: 7, id, label, tabs }
{ type: "event", tabId, method, params, sessionId? }   // sessionId ⇒ from an OOPIF/worker
{ type: "tabs-changed", tabs: [...] }
{ type: "detached", tabId, reason }
{ type: "pong", stats: { matchedEvents, filteredEvents, droppedEvents } }
```

`pong` carries the extension's event counters. The ratio of `matched` to
`filtered` is the whole reason the subscription filter exists. They surface on
`/status`.

### Heartbeat / liveness

Three mechanisms keep the MV3 service worker up. The last is the weakest:

1. **offscreen heartbeat** (ext-local). An offscreen document holds a runtime
   Port and posts on it every 1s. Port traffic resets the SW idle timer, so the
   countdown never starts. This is prevention.
2. **daemon → ext `ping` every 25s**, answered with `pong`. It has the same
   effect while a daemon is connected. It is also the daemon's liveness probe.
3. **`chrome.alarms`** — resurrection, not prevention. It wakes a SW that already
   died, so it can reconnect. Chrome clamps alarm periods to a **30s minimum**, so
   recovery can take up to about 30s whatever you request. That gap is why (1)
   exists.
- The daemon closes a connection that is silent for 60s (`4003`).
- Close codes: `4000` version/id mismatch (permanent stop) · `4001` non-local
  origin · `4002` replaced by same-id reconnect · `4003` silent.

## CLI ↔ daemon (HTTP)

Every browser-scoped endpoint takes an optional `browser` selector (`?browser=`
on GET, a `"browser"` field on POST). Omit it when only one browser is connected.

```
GET  /browsers                                   → { browsers: [{id, label, attached:[tabId], tabCount, inflight}] }
GET  /status                                     → { port, version, browserCount, browsers:[...] }
POST /shutdown                                   → { ok: true }

GET  /tabs?browser=<id|label>[&fresh=0]          → { tabs: [{tabId, url, title}] }
GET  /page?browser=<>&tabId=N                    → { tabId, attached, revision, lastDirty, events, url }
GET  /snapshot?browser=<>&tabId=N                → { tabId, snapshot, stale }
POST /snapshot       {browser?, tabId, scope?, max?, all?, interactive?}
                                                 → { ok: true, result: Snapshot }
POST /act            {browser?, tabId, actions:[{index?, method, args?, xpath?, elementHash?, fingerprint?}]}
                                                 → { ok: true, result:{ results:[ActionResult] } }
GET  /sessions?browser=<>&tabId=N                → { tabId, sessions: [{sessionId, targetId, type, url, openedAt}] }
POST /sessions/enable  {browser?, tabId}         → { ok: true, result:{ sessions } }
POST /tabs/open     {browser?, url}              → { ok: true, result:{tab} }
POST /tabs/close    {browser?, tabId}            → { ok: true }
POST /tabs/activate {browser?, tabId, focus?}    → { ok: true, result:{tab} }
POST /attach        {browser?, tabId, events?, sessions?}
                                                 → { ok: true, result:{events, enabled, failed, sessions?} }
POST /detach        {browser?, tabId}            → { ok: true }
POST /send          {browser?, tabId, method, params?, ordered?, timeoutMs?, sessionId?}
                                                 → { ok: true, result } | { ok: false, error:{message, code} }

POST /events/subscribe {browser?, tabId, events} → { ok: true, result:{events, enabled, failed} }
GET  /events/subscribe?browser=<>&tabId=N        → { tabId, events: [selector] }
GET  /events?browser=<>&tabId=N&since=<seq>&filter=<re>
                                                 → { events:[{seq, method, params, ts}],
                                                     nextSeq, dropped, truncated }
POST /events/clear  {browser?, tabId}            → { ok: true }
```

`fresh=0` on `/tabs` returns the snapshot the extension pushes on every tab
change, instead of a round-trip to it. This is one fewer hop, and up to one
debounce interval stale.

`/tabs/*` are the tab operations. They need no `/attach`.

- `/tabs/open` opens a background tab. CDP has no browser-level target creation
  that a per-tab attachment can reach. A tab that a page's `window.open` opens
  comes to the foreground, which interrupts the user.
- `/tabs/close` closes the tab. If the tab is attached, the daemon drops that
  tab's state when the close succeeds: the attachment, the subscription, the
  event cache, the revision, the sessions, and the snapshot. It does not wait for
  the `detached` push. A command in flight on that tab fails with
  `TAB_DETACHED`. The next `/send` to that tab gets `TAB_NOT_ATTACHED`.
- `/tabs/activate` selects the tab in its window. It does not raise the window
  unless `focus` is `true`.

An unknown `tabId` on `/tabs/close` or `/tabs/activate` is a 404
`TAB_NOT_FOUND`.

`timeoutMs` on `/send` overrides `CMD_TIMEOUT_MS` for one command.

## Sessions (out-of-process iframes)

A tab-scoped attachment cannot see inside an out-of-process iframe. This is
verified on a page at `127.0.0.1` that frames `example.com` (a different eTLD+1,
so Chrome puts it in its own process):

```
DOM.getDocument {depth:-1, pierce:true} on the tab session
  → sees the host page's elements
  → does NOT see anything inside the iframe
```

The way in is a flat auto-attach, then to address the session it produces:

```jsonc
POST /send {"tabId":N, "method":"Target.setAutoAttach",
            "params":{"autoAttach":true,"flatten":true,"waitForDebuggerOnStart":false}}

// subscribe to "Target.*" and read the event:
{ "method":"Target.attachedToTarget",
  "params":{ "sessionId":"14ECF1C2BE72…", "targetInfo":{"type":"iframe","url":"https://example.com/"} } }

POST /send {"tabId":N, "method":"DOM.getDocument", "sessionId":"14ECF1C2BE72…"}
  → the iframe's own document, and only that
```

`chrome.debugger.sendCommand` takes a `DebuggerSession` (Chrome 125+), so it
honours the `sessionId` and does not ignore it. A bogus one answers
`-32001 Session with given id not found.`

An event from such a session carries `sessionId` next to `tabId`.

### The session pool

`attach` with `sessions: true` does the whole job: it adds the `targets` preset,
sends `Target.setAutoAttach{flatten:true}`, and maintains a pool per tab from the
Target events. Nothing polls.

```
POST /attach   {tabId, events?, sessions: true}  → { ok, result:{ events, enabled, failed, sessions } }
GET  /sessions?browser=<>&tabId=N                → { tabId, sessions: [Session] }
POST /sessions/enable {browser?, tabId}          → { ok, result:{ sessions } }   // idempotent

Session = { sessionId, targetId, type, url, openedAt }
```

The pool is **keyed on `targetId`, not `sessionId`**. The debugger reissues a
sessionId on every reattach, but the targetId keeps naming the same live frame.
**Neither id survives a reload.** The frame is destroyed and a new one is created,
so both ids change (measured: `B359EA19D0` → `2B3BA7C45B` across one
`Page.reload`). Stable across a reattach is not stable across a navigation.
Neither id is a durable handle on "that iframe".

The pool is emptied on attach, detach, and `detached`, because those invalidate
every sessionId in it.

**`Target` has no `enable` method.** Its events come from `setAutoAttach`, so the
extension skips it when it reconciles domains, and it appears in neither `enabled`
nor `failed`. (`Target.enable` answers `-32601`. A permanent entry in `failed`
would teach callers to ignore a field whose whole job is to flag a typo'd domain.)

**Cross-origin is not enough; it must be cross-site.** Site isolation works on
scheme + eTLD+1, so `a.example.com` framed in `example.com` stays in the same
process and never appears in the pool. Its content is already in the tab's own DOM
tree. Of 13 real tabs surveyed, the three with "cross-origin" iframes were all
same-site subdomains; a genuine OOPIF needed a purpose-built page.

`waitForDebuggerOnStart` is off. To pause every new target until we release it
would stall page loads the caller never asked us to inspect.

**The lane granularity is still the tab.** An OOPIF's session shares the tab's
focus, dialogs, and navigation, so the daemon decides ordering per tab. A session
is an address, not a concurrency domain.

Note that `sessionId` changes across a detach/reattach, but `targetInfo.targetId`
does not. Key anything that must survive a reattach on the target.

`/events` is an **incremental pull**: pass the previous read's `nextSeq` as
`since` to get only what is new. `since=0` (or omitted) returns everything still
held. `filter` is a regex matched against `method`.

- `dropped` — how many events the ring has overwritten on this tab, ever.
- `truncated` — **the ring overwrote events this caller had not read yet.**
  Without it, lost events and silence look the same.

A tab's `seq` keeps counting across a reset of its cache (`attach`, `detach`,
`detached`, `events/clear`) for as long as the browser stays connected. So a
cursor from before a reset stays comparable. If it had read everything, it reads
on with no gap. If it had not, it gets `truncated: true`. A cursor larger than
`nextSeq` comes from another timeline (an earlier connection or an earlier
daemon). It gets `truncated: true` and everything still held. After a reconnect,
restart from `since=0`: a new connection numbers from 0 again, so an old cursor
that the new count has already passed cannot be told apart.

The event cache is per `(browserId, tabId)`, a ring buffer (cap 1000; override
with `BOOEY_EVENT_CACHE_CAP`). It is cleared on `attach`, `detach`, an ext
`detached` push, and `events/clear`. `events/clear` clears only the event cache.
The revision, the session pool, and the cached snapshot stay. An event for a tab
that is not attached (for example, one still on the wire after a detach) is
dropped. It does not recreate any per-tab state.

## Page model (snapshot)

A snapshot is one `DOMSnapshot.captureSnapshot` per renderer, merged and rendered
in the daemon. The extension has no snapshot command: the daemon sends the CDP
calls itself through `cdp`, all at once:

```
DOMSnapshot.captureSnapshot {computedStyles:["visibility","opacity","cursor"],
                             includeDOMRects:false, includePaintOrder:false}
Page.getLayoutMetrics                                   // viewport + scroll
DOM.getFrameOwner {frameId}                             // one per OOPIF in the pool
DOMSnapshot.captureSnapshot (same params), sessionId    // one per OOPIF in the pool
```

All four are unordered reads. One capture already flattens shadow DOM (open and
closed) and holds every in-process child document (same-origin and same-site
cross-origin iframes) through `contentDocumentIndex`. An out-of-process iframe is
a separate renderer: it is captured on its flat session (see Sessions) and spliced
under the host element that `DOM.getFrameOwner` names. At most 20 OOPIF frames are
captured per snapshot. Up to 20, all of them are captured in the same burst as the
main frame. Past 20, the daemon first reads every owner, then captures the 20 with
the largest visible host (a frame with no visible host is skipped) and says how
many it left out. A frame whose capture fails is left out and counted too.

Layout bounds are in each document's own coordinate space: a scrolled page does
not move them (measured on Chromium). A child document's bounds are shifted by its
host's content box into the main document's space. A node is in the viewport when
its box meets the `Page.getLayoutMetrics` layout viewport.

```
POST /snapshot {browser?, tabId, scope?, max?, all?, interactive?}
  → { ok: true, result: Snapshot }          // captures, renders, caches
GET  /snapshot?browser=<>&tabId=N
  → { tabId, snapshot: Snapshot, stale }    // reads the cache; no capture
```

```jsonc
{
  "revision": 3,
  "url": "https://shop.example/", "title": "Demo Shop",
  "viewport": { "w": 1280, "h": 720, "scrollX": 0, "scrollY": 0, "contentH": 2400 },
  "frames": [{ "ordinal": 0, "url": "https://shop.example/" }, { "ordinal": 1, "url": "https://pay.example/" }],
  "text": "[main e51]\n h1 \"Products\"\n e52 button \"Add to cart\"\n…",
  "cut": { "lines": 186, "hint": "all: true, or scope to e51" }   // null when nothing was cut
}
```

`text` is what an agent reads. One node per line, one space of indent per level:

```
[main e88]                          landmark; always has a ref (it can be a scope)
[navigation "Primary" e14]          named landmark
h2 "Products"                       heading, no ref
e52 button "Add to cart"            interactive element: ref, role, quoted name
e40 searchbox "Search" ="usb"       current value (a password shows •••)
e9 checkbox "Remember" [x]          checked; [ ] unchecked; [-] disabled
"Wireless Mouse" "$19.99"           the visible text runs of one block, folded
iframe "Help center"                in-process frame; its refs stay eNNN
f1: iframe "Feedback" (pay.example) out-of-process frame; its refs are f1eNNN
… 186 more lines outside the viewport (all: true, or scope to e51)
… 3 more frames not captured (over the frame cap)
```

A ref is `e<backendNodeId>` for the tab's own renderer (in-process frames
included: one renderer, one id space) and `f<n>e<backendNodeId>` inside the
out-of-process frame with ordinal `n`. Ordinals are per tab, assigned on first
sight, and not reused while the attachment lives. A line without a ref is context.

What is interactive: an element with an interactive role (`button`, `link`,
`textbox`, `searchbox`, `checkbox`, `radio`, `combobox`, `listbox`, `option`,
`menuitem*`, `tab`, `switch`, `slider`, `spinbutton`, `treeitem`), a `tabindex`
of 0 or more, a `contenteditable` host, or, when it holds no interactive
descendant and is not a `label`, a JS click listener (Chrome's `isClickable`) or
the element where `cursor: pointer` starts. A clickable container around real
controls is event delegation and gets no ref. Rows and cells are not interactive
unless one of those rules says so. A node is rendered when it has a laid-out box
with area, `visibility` is not `hidden`, and no ancestor (or itself) has
`opacity: 0` or `aria-hidden="true"`.

The role is the first token of an explicit `role`, else implicit from the tag and
`type`. The name is a simplified accname: `aria-labelledby` > `aria-label` >
`<label for>` or a wrapping label (controls) > the `value` of a button-type input
> `alt` (img) > `legend` (fieldset) > visible content (name-from-content roles and
any clickable element) > `title` > `placeholder` (controls). Whitespace collapses;
the cap is 100 characters. No Accessibility domain call is made. Against Chrome's
own AX names on the bench fixtures this matches every interactive node Chrome
names (548 of 548, whitespace-normalized); test/capture.test.ts holds the check.

Budget: `text` stays within 6000 characters by default, `max` sets another, and
`all: true` means 60000 (no budget goes above 60000). Within the budget, lines in
the viewport come first, then the rest of the structure and controls in document
order, then the rest of the text. With `all`, document order alone. Whatever is
left out is counted on a final `… N more lines` line, and in `cut`. Silence never
means "nothing there". `scope` (a ref) renders only that element's subtree; a
scope not on the page is a 404. `interactive: true` prints only interactive lines
and the landmarks and frames around them.

The refs live in `text` only; the response carries no separate list (it would
repeat a fifth of the bytes). A `Snapshot` is a picture of the page
at one `revision`. `POST /snapshot` stores it keyed to the revision read before
the capture starts, so a page that changes during the capture is stored stale.
`GET /snapshot` returns the cached one and sets `stale` when the revision has
since advanced. The cache is cleared on attach, detach, and `detached` (the same as
the event cache).

The cache also keeps, for each main-renderer ref the text showed, the element as
a `NodeRecord`, which `/act` resolves an `index` against (the `index` is the
number in `eNNN`):

```jsonc
{
  "id": "0-1847",              // frameOrdinal-backendNodeId
  "parent": "0-1840",          // parent element's id, null for the root element
  "tag": "button",
  "role": "button",            // as above, "" when none
  "name": "加入购物车",        // as above, "" when none
  "text": "Cart (1)",          // own direct text; present only when name is "" and text exists
  "attrs": { "id": "add-cart", "type": "submit" },  // whitelist
  "rect": [120, 480, 96, 36],  // [x,y,w,h], main-document CSS px; null without layout
  "vis": true,                 // rendered, as above
  "int": true,                 // interactive, as above
  "xp": "/html[1]/body[1]/button[1]",  // sibling-index XPath through the light DOM
  "elementHash": "9f3a…",      // sha256(tagPath|sortedAttrs|name) first 16 hex
  "parentBranchHash": "7c2b…"  // sha256(tagPath) first 16 hex
}
```

`elementHash` is the stable identity (design doc §5.3c). It is
`sha256(parentBranchPath|attributes|name)` cut to the first 16 hex characters.
The `class` attribute is first filtered through the 20 dynamic-state substrings
(`hover`/`focus`/`loading`/…), so page-state churn does not change the identity.
`parentBranchHash` is the same hash over just the tag path. Both follow
browser-use's `compute_stable_hash` / `parent_branch_hash`. A node inside a shadow
tree or a child document gets an `xp` that `document.evaluate` cannot resolve
(`…/#shadow-root/…`, `…/iframe[1]/html[1]/…`), so an action on it falls to the heal
and then to `needsInference`. An out-of-process frame's refs have no `index`.

## Actions (L3)

> **L3 is the optional top layer.** To read data, use L1 (`send` / `evalFn`) and
> L2 (`snapshot`); L3 adds nothing there. L3 pays off for one pattern only: **the
> same action task, run repeatedly, that must survive a site redesign.** Its value
> is the four-level heal and the cache migration below, not the action vocabulary
> (an agent can click through L1 `Input.dispatchMouseEvent`). A read-only or
> one-shot consumer never needs to call `/act`.

`POST /act` runs a batch of actions against the refs the tab's cached snapshot
showed. An action is either `{index, method, args}` (`index` is the number in a
main-renderer ref `eNNN`; the daemon resolves it to
`xpath`/`elementHash`/`fingerprint`) or a full
`{method, xpath, elementHash, args, fingerprint?}`. The method vocabulary is
closed: `click / fill / type / press / scrollTo / selectOption / hover /
doubleClick`. A batch that names any other method is a 400 `BAD_REQUEST`, and the
daemon runs none of its actions.

`fingerprint` carries the element's fuzzy-matchable identity:
`{tag, role, name, attrs, tagPath, parentBranchHash}`. It enables the fuzzy
relocation level below. The daemon fills it when it resolves by `index`. A caller
that replays a cached action includes the fingerprint it stored (from the
snapshot, or from a prior result's `relocated`) to get fuzzy healing. To omit it
is valid; that action just skips the fuzzy level.

Four-level fallback (design doc §6.2). Levels 2 and 2.5 cost no LLM round-trip:

```
1.   xpath locates the element, identity checks out → execute           zero cost
2.   xpath stale → re-capture, find by elementHash → new xpath           ★ zero LLM
2.5  elementHash gone → fuzzy-match fingerprint (similarity) → new xpath  ★ zero LLM
3.   fuzzy below threshold                → needsInference    one LLM (caller re-infers)
```

Level 1 checks identity in the page, because a sibling-index XPath names a
neighbour once a same-tag sibling is inserted before the target. It compares the
identity attributes the action recorded in `fingerprint.attrs` (`id`, `name`,
`type`, `role`, `data-testid`, `data-test`, `data-cy`, `data-selenium`,
`aria-label`, `placeholder`, `alt`, `for`), and, for a role whose name comes from
its content (`button`, `link`, `tab`, `option`, and so on), the element's text
against the recorded name (case- and whitespace-insensitive, either contains the
other). State attributes such as `class` or `aria-pressed` are not compared. A
mismatch counts as "not found", so the heal runs. Without a `fingerprint`, level 1
checks nothing beyond the XPath. Identical twins (same attributes, same text)
cannot be told apart here.

Level 2 accepts only a unique `elementHash` match. Identical twins share a hash,
so with more than one match the daemon goes on to level 2.5, whose margin guard
sends a tie to level 3.

Level 2.5 scores every visible or interactive node against the fingerprint
(Sørensen–Dice on name, attrs, and tag path, weighted toward the name and the
stable attrs). It uses the top match only when the match clears `0.72` **and**
leads the runner-up by `0.12`. This is stricter than a scraper, because to click
the wrong element is not reversible; an unclear match defers to the LLM instead of
a guess.

`result.results` holds exactly one entry per requested action, in request order.
An entry is
`{ok, method, target?, healed?, healMethod?, score?, relocated?, needsInference?, skipped?, interrupted?, error?}`.
`target` (on every action that ran) is the element it acted on,
`{xpath, elementHash, fingerprint?}`, after any heal: what a caller stores to
replay the action later.
`healed` marks a relocation (level 2 or 2.5). `healMethod` is `"exact"` or
`"fuzzy"`. `score` is the fuzzy confidence. On any heal, `relocated` carries the
element's new identity `{xpath, elementHash, fingerprint}`. The caller writes it
back to its cached action, so the identity migrates with the site and the next run
hits level 1 directly. `needsInference` marks the final level. The daemon runs
no action after one that needs inference. Each later action gets
`{ok: false, skipped: true, error}`.

Batch guard (design doc §6.4): after every action the daemon re-checks the page
`revision`. If it moved (navigation, dialog, async refresh), the daemon runs none
of the remaining actions. Each of them gets
`{ok: false, skipped: true, interrupted: true, error}`. The action that moved the
page keeps its own result.

An `index` means something only against the snapshot it came from. When any
action uses `index`, `POST /act` needs the tab's cached snapshot (409
`NO_SNAPSHOT` otherwise), and that snapshot must be at the page's current
`revision` (409 `STALE_SNAPSHOT` otherwise: take a new snapshot and re-infer). The
daemon runs none of the batch in either case. A full action (`xpath` +
`elementHash`) needs no snapshot. The heal takes its own capture and does not
replace the cached snapshot, so an index the caller holds keeps its meaning.

The LLM side (`observe`/`extract`) is the caller's: the daemon supplies the
snapshot and resolves indices; it does not call an LLM.

## Idempotency

- `attach` when already attached → 200 `{ok:true}` (no-op)
- `detach` when not attached → 200 `{ok:true}` (no-op)
- `daemon start` when already running → the CLI errors `daemon already running`, exit 1

## Giving up on a command

Two things retire a command before it answers. In both cases the daemon retires
the id, so the answer goes nowhere (chrome.debugger may still deliver it).

- **Timeout.** No response within `CMD_TIMEOUT_MS` (default 30s; override with the
  `BOOEY_CMD_TIMEOUT_MS` env var; a malformed value is ignored with a warning)
  → 504.
- **Tab detached.** An ext `detached` push fails that tab's in-flight and queued
  commands at once with a 409, and leaves the other tabs' lanes running. Without
  this, one tab that loses its debugger (most often the user opens DevTools) would
  leave callers to wait out the full timeout.

## Errors

Every error response carries three fields:

```jsonc
{ "error": "tab 1734 not attached", "code": "TAB_NOT_ATTACHED", "retriable": false }
```

- **`error`** — human-readable, and only that. It gets reworded, so nothing should
  parse it. (`code` exists because callers would otherwise regex the message, and
  then a rewording breaks them without a sign.)
- **`code`** — the closed set below. Branch on this.
- **`retriable`** — whether the same call could plausibly work on a retry.

| code | HTTP | when | retriable |
|---|---|---|---|
| `NO_BROWSER` | 503 | nothing connected | ✓ |
| `UNKNOWN_BROWSER` | 404 | selector matched no browser | |
| `AMBIGUOUS_BROWSER` | 400 | selector omitted with >1, or matched several | |
| `EXT_NOT_READY` | 503 | connected but pre-hello | ✓ |
| `EXT_DISCONNECTED` | 503 | the browser went away mid-command | ✓ |
| `TAB_NOT_ATTACHED` | 409 | `/send` or subscribe before `/attach` | |
| `TAB_DETACHED` | 409 | debugger taken away (DevTools opened, tab closed) | ✓ |
| `TAB_NOT_FOUND` | 404 | no tab with that id (`/tabs/close`, `/tabs/activate`) | |
| `TIMEOUT` | 504 | no answer within the command budget | ✓ |
| `BAD_REQUEST` | 400 | malformed body, bad selector, bad regex, unknown action method | |
| `NOT_FOUND` | 404 | unknown path; a snapshot `scope` not on the page | |
| `NO_SNAPSHOT` | 409 | `/act` by `index` with no cached snapshot of the tab | |
| `STALE_SNAPSHOT` | 409 | `/act` by `index` on a snapshot older than the page's revision | |
| `CONFLICT` | 409 | `/act` `index` not among the refs the cached snapshot showed | |
| `INTERNAL` | 500 | | |
| `DEBUGGER_ERROR` | **200** | chrome.debugger refused the command | |

`DEBUGGER_ERROR` is a 200 with `ok:false`, a business branch, not a 5xx. 5xx is
reserved for infra failure. It appears as `{ ok:false, error:{ message, code } }`.

A **page-level JavaScript exception is not an error here.** `Runtime.evaluate`
returns a 200 with `exceptionDetails` in the result. The relay worked; the page
said no. Clients turn that into their own error type (`PageJsError` in
`clients/ts`).

## Clients

`clients/ts` is the supported client. It lives here, not in each consumer, so a
protocol change updates it in the same commit that breaks it. Node runs the `.ts`
directly (native type stripping, no build step).

```ts
import { RelayClient } from "@wuwe1/booey";        // published package
// import { RelayClient } from "../clients/ts/index.ts";   // in-repo
const relay = new RelayClient({ browser: "shopee-A" });
const tab = await relay.findOrOpenTab(/seller\.shopee\.tw/, "https://seller.shopee.tw/");
await relay.attach(tab.tabId, { events: ["net"] });
const title = await relay.evalFn(tab.tabId, () => document.title);
```

### Ergonomic helpers

`clients/ts` adds thin helpers over L1 and L2. They are client-side only; the
daemon does not change.

- `relay.withTab(target, fn, {events?})` — attach the tab, run `fn`, and detach.
  It detaches only a tab it attached itself; it leaves a pre-attached tab as
  found. `target` is a URL regex, a tabId, or a `TabInfo`.
- `relay.waitForSelector(tabId, selector, {timeoutMs?, visible?})` — poll the page
  until the selector matches (and has a non-zero box when `visible`). It throws a
  `RelayError` with code `TIMEOUT` if it does not match in time.
- `relay.settled(tabId, {quietMs?, net?})` — wait until the page is quiet. With
  `net: true` it also waits for no new `Network.*` event for `quietMs`, which needs
  the tab subscribed to `net` first.
- `relay.waitForResponse(tabId, urlRe, {timeoutMs?})` — resolve with the first
  response whose URL matches, body included (`json` set when it parses). It reads
  the event cache, so subscribe to `net` before the request fires. It matches on
  `Network.loadingFinished` (when the body buffer is ready), joined to the URL by
  `requestId`. For an API-driven page this is more durable than the rendered DOM.
- `relay.captureResponses(tabId, urlRe, {settleMs?})` — collect every matching
  response until the page is network-quiet for `settleMs`.
- `collectNetRecords` / `matchFinishedResponses` are the net-capture primitives,
  exported for reuse.

### The agent loop (`relay.agent`)

For the L3 action flow, `relay.agent({ llm, cache })` wraps the whole
self-maintaining loop — snapshot → infer → act → heal → migrate cache. You
**inject** the LLM and the cache; neither enters the daemon. This is a
client-side convenience over the bare layers:

```ts
const agent = relay.agent({ llm, cache });   // llm: {infer(ctx)}, cache: {get,set}
const r = await agent.do(tab.tabId, "add the first item to the cart");
// r: { ok, fromCache, reinferred, results, actions, summary }
```

`do()` keys the cache on `cacheKey(normalizeUrl(url), instruction)` (it strips
volatile query params). A cache hit **replays** the stored actions with no
snapshot and no LLM, and leans on `/act`'s four-level heal; any `relocated` result
migrates the cache in place. A miss (or a replay that returns `needsInference`)
takes a snapshot, calls `llm.infer({ instruction, text, url, snapshot })`,
executes, and writes back each action's `target`. `cacheKey`, `normalizeUrl`, and
`summarizeActions` are exported for a caller that wants the pieces without the
loop.

### Embedding the daemon

The daemon can run in-process instead of as a separate `node daemon/server.ts`
process. A consumer that is the daemon's only caller can skip the standalone
process (and its PID/port management):

```ts
import { createDaemon } from "@wuwe1/booey/daemon";
const daemon = await createDaemon({ port: 9224 });   // resolves once listening
// ... talk to 127.0.0.1:9224 as usual (RelayClient, CLI, raw HTTP) ...
await daemon.close();                                 // frees the port
```

`createDaemon` installs no signal handlers and never calls `process.exit`. It
rejects on `EADDRINUSE`. The extension still connects over the `/ext` WS, so the
embedding process hosts that port: embedding removes the separate process, not the
port. `daemon/server.ts` is the thin standalone entry built on this.

## File structure

```
booey/
├── docs/SPEC.md          # this file
├── clients/ts/index.ts   # supported typed client (published as the package root)
├── daemon/
│   ├── config.ts         # protocol constants + event presets + selector expansion
│   ├── http-error.ts     # Error + httpCode + machine-readable code / retriable
│   ├── ring-buffer.ts    # O(1) fixed-cap FIFO (event cache)
│   ├── ext-conn.ts       # ExtConn: one browser — scheduler + attach + event cache + snapshot
│   ├── page/capture.ts   # captureSnapshot per renderer (+ OOPIF fan-out) → PageModel: roles, names
│   ├── page/render.ts    # PageModel → agent text: refs, viewport first, budget, scope
│   ├── page-model.ts     # PageModel → NodeRecord (XPath, elementHash) for /act; fuzzy relocate
│   ├── actions.ts        # the closed action vocabulary + draft resolution (pure)
│   ├── act.ts            # /act: four-level heal + batch guard + per-action CDP, over one tab
│   ├── registry.ts       # ExtRegistry: Map<id,ExtConn> + selector resolution
│   ├── create.ts         # createDaemon(): embeddable daemon (router + WS + heartbeat)
│   ├── server.ts         # standalone entry: port/signals/exit over createDaemon
│   ├── test-mock-ext.ts  # protocol test double (multi-instance)
│   └── test-mock-snapshot.ts  # the double's captureSnapshot answers, in Chrome's shape
├── extension/            # plain JS, shipped uncompiled
│   ├── manifest.json
│   ├── background.js     # identity + daemon WS client + chrome.debugger bridge
│   ├── offscreen-heartbeat.{html,js}  # SW keep-alive Port
│   ├── popup.html
│   └── popup.js          # status / identity panel (daemon state, counters, label editor)
└── cli/booey.ts      # entry; subcommands
```

Everything in `daemon/`, `clients/`, and `cli/` is TypeScript that Node runs
directly (type stripping, no build step in development). `npm run build` emits
`dist/` for publishing only. Node will not strip types under `node_modules`, so
the published package must carry real `.js` and `.d.ts` files.

PID/log per port: `/tmp/booey-<port>.pid` · `/tmp/booey-<port>.log`.

## CLI surface

```
booey daemon start|stop|status [--port 9224]
booey browsers                                # list connected browsers

booey tabs [--browser <id|label>]
booey open <url> [--browser <id|label>]                 # background tab
booey close <tabId> [--browser <id|label>]
booey activate <tabId> [--focus] [--browser <id|label>]
booey attach <tabId> [--events nav,net] [--browser <id|label>]
booey detach <tabId> [--browser <id|label>]
booey events show|subscribe <tabId> [<selectors>]
booey eval <tabId> <js> [--await] [--browser <id|label>]
booey net <tabId> {list|body|clear} [--filter <url-re>] [--since <seq>] [<requestId>] [--browser <id|label>]
booey screenshot <tabId> [<path>] [--browser <id|label>]
booey nav <tabId> <url> [--browser <id|label>]
booey reload|back|forward <tabId> [--browser <id|label>]
booey page <tabId> [--browser <id|label>]
booey send <tabId> <Method> [<params-json>] [--browser <id|label>]

booey snapshot <tabId> [<ref>] [--all] [--max N] [-i] [--full] [--browser <id|label>]
                                              # agent text; <ref> = that subtree, -i = interactive
                                              # only, --full = the whole Snapshot JSON
booey sessions <tabId> [--browser <id|label>]
booey act <tabId> "<ref> <method> [arg]" [--snapshot] [--browser <id|label>]   # e.g. "e52 click"
booey act <tabId> --json '[{index, method, args?}]' [--snapshot] [--browser <id|label>]

booey ext path|zip [<out.zip>]                # locate / package the extension
booey doctor                                  # daemon + extension + protocol-version check
```

`reload`, `back`, and `forward` go through `/send` (`Page.reload`, and
`Page.getNavigationHistory` + `Page.navigateToHistoryEntry`), so the tab must be
attached first, the same as `nav`.

`booey net list` folds the tab's `Network.*` events into one record per request.
`--filter` is a regex on the request URL. The URL comes from
`requestWillBeSent`, or from `responseReceived` when the ring no longer holds the
former. (`GET /events?filter=` stays a regex on the event method.)

`booey act` uses the daemon's cached snapshot (run `booey snapshot <tabId>` first,
or pass `--snapshot` to refresh one now). The single-action form takes everything
after the method as one argument.

`--browser` may also come from the env var `BOOEY_BROWSER`. Output is JSON-line by
default (`--pretty` for human reading).
