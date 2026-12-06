// The new-tab guard (docs/booey-design.md §17.6): a click booey dispatches on a
// link that would open a new tab is stopped in the page and opened by the
// extension instead, in the background of the agent window. Measured: a tab the
// page opens takes focus (its window's, and often the app's); a tab the
// extension opens with active:false never does.
//
// It runs in an isolated world named WORLD, so the page cannot see or remove
// it. It listens on window in the bubbling phase: the page's own handlers on the
// link have run by then, and a link the page handled itself (preventDefault, an
// SPA router) is left alone. It acts only while booey has armed it for one
// click, so the person's own clicks are never touched. Only `_blank` (the
// attribute, or <base target=_blank>): a named target may reuse a window the page
// already opened, and that is the page's business. window.open cannot be caught
// here without changing the main world; the invariant repairs what it does.

export const WORLD = "booey";

export const GUARD_SRC = `(() => {
  if (globalThis.__booey) return;
  const g = (globalThis.__booey = { armed: false, opened: null });
  addEventListener("click", (e) => {
    if (!g.armed || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const a = e.target instanceof Element ? e.target.closest("a[href], area[href]") : null;
    if (!a) return;
    const t = a.getAttribute("target") ?? document.querySelector("base[target]")?.getAttribute("target") ?? "";
    if (t.toLowerCase() !== "_blank") return;
    e.preventDefault();
    g.opened = a.href;
  });
})()`;

/** true once armed; false if the guard is not in this document yet. */
export const ARM =
  "!!globalThis.__booey && ((globalThis.__booey.armed = true), (globalThis.__booey.opened = null), true)";

/** The URL the armed click would have opened, or null; disarms either way. */
export const DISARM =
  "(() => { const g = globalThis.__booey; if (!g) return null; g.armed = false; const u = g.opened; g.opened = null; return u; })()";
