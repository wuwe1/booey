// @ts-check
// The v5 popup is for the person whose browser this is (docs/booey-design.md §17.3):
// is booey working here, on which tabs; stop it; pause it; and when something is
// wrong, the one thing to do about it. Stop and pause go to the background
// script, which executes them itself, so they work with the daemon gone.

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const bg = (/** @type {object} */ msg) => chrome.runtime.sendMessage(msg);

/**
 * @typedef {{ id: string, label: string, port: number, link: "up" | "down" | "stopped",
 *   paused: boolean, attached: number[], version: number }} State
 */

async function show() {
  /** @type {State} */
  const s = await bg({ type: "state" });
  const look = s.paused ? "paused" : s.link;
  $("state").className = `state ${look}`;
  $("state-text").textContent = { up: "connected", down: "no daemon", stopped: "version mismatch", paused: "paused" }[look];
  const label = /** @type {HTMLInputElement} */ ($("label"));
  if (document.activeElement !== label) label.value = s.label;
  $("id").textContent = `${s.id.slice(0, 8)}…`;
  $("port").textContent = String(s.port);
  $("version").textContent = String(s.version);

  // One cause, one fix.
  const fix = $("fix");
  fix.hidden = true;
  let problem = "";
  if (s.paused) problem = "Paused: booey detached from every tab and refuses all commands in this browser.";
  else if (s.link === "stopped") {
    problem = "The daemon speaks another protocol version. Reload this extension after updating booey.";
    fix.textContent = "Reload extension";
    fix.onclick = () => chrome.runtime.reload();
    fix.hidden = false;
  } else if (s.link === "down")
    problem = `No daemon on :${s.port}. Any booey command starts one; \`booey doctor\` says what is wrong.`;
  $("problem").hidden = !problem;
  $("problem-text").textContent = problem;

  $("pause").textContent = s.paused ? "Resume" : "Pause";
  $("pause").onclick = async () => {
    await bg({ type: "pause", on: !s.paused });
    show();
  };
  $("stop-all").hidden = s.attached.length === 0;
  $("stop-all").onclick = async () => {
    await bg({ type: "stop" });
    show();
  };

  const list = $("tabs");
  list.replaceChildren();
  $("working").textContent = s.attached.length
    ? `Working on ${s.attached.length} tab${s.attached.length === 1 ? "" : "s"}:`
    : "Idle: booey is not on any tab.";
  for (const id of s.attached) {
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (!tab) continue;
    const li = document.createElement("li");
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = tab.title || tab.url || `tab ${id}`;
    title.title = tab.url || "";
    const look = document.createElement("button");
    look.textContent = "Show";
    // The person asked to look: taking focus is theirs to take.
    look.onclick = async () => {
      await chrome.tabs.update(id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    };
    const stop = document.createElement("button");
    stop.textContent = "Stop";
    stop.className = "danger";
    stop.onclick = async () => {
      await bg({ type: "stop", tab: id });
      show();
    };
    li.append(title, look, stop);
    list.append(li);
  }
}

$("label").addEventListener("change", (e) => {
  void bg({ type: "set-label", label: /** @type {HTMLInputElement} */ (e.target).value.trim() });
});
show();
setInterval(show, 1000);
