// The new-tab guard (docs/design.md §2): a click or a key booey dispatches
// that would open a new tab (a link, or a GET form submitted with target
// _blank) is stopped in the page and opened by the extension instead, in the
// background of the agent window. Measured: a tab the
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
//
// A form's URL is the one the browser would build: the submitter's formaction,
// formmethod and formtarget first, the fields as FormData(form, submitter), UTF-8
// urlencoded into the action's query. Its properties are read through the
// prototype: a field named "action" or "method" shadows them on the form. A POST
// is left alone: a new tab cannot send it as the page would (its Origin, its
// SameSite cookies), so the invariant puts the focus back (issue #11).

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
  const P = HTMLFormElement.prototype, attr = Element.prototype.getAttribute, has = Element.prototype.hasAttribute;
  const prop = (o, proto, k) => Object.getOwnPropertyDescriptor(proto, k).get.call(o);
  addEventListener("submit", (e) => {
    const f = e.target;
    if (!g.armed || e.defaultPrevented || !(f instanceof HTMLFormElement)) return;
    const s = e.submitter instanceof HTMLElement && e.submitter !== f ? e.submitter : null;
    const own = (a) => s && has.call(s, a);
    const t = (own("formtarget") ? attr.call(s, "formtarget") : attr.call(f, "target")) ??
      document.querySelector("base[target]")?.getAttribute("target") ?? "";
    if (t.toLowerCase() !== "_blank") return;
    const method = own("formmethod") ? prop(s, Object.getPrototypeOf(s), "formMethod") : prop(f, P, "method");
    if (method !== "get") return;
    const u = new URL(own("formaction") ? prop(s, Object.getPrototypeOf(s), "formAction") : prop(f, P, "action"));
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    const fields = [...new FormData(f, s ?? undefined)].map(([k, v]) => [k, typeof v === "string" ? v : v.name]);
    u.search = new URLSearchParams(fields).toString();
    e.preventDefault();
    g.opened = u.href;
  });
})()`;

/** true once armed; false if the guard is not in this document yet. */
export const ARM =
  "!!globalThis.__booey && ((globalThis.__booey.armed = true), (globalThis.__booey.opened = null), true)";

/** The URL the armed click would have opened, or null; disarms either way. */
export const DISARM =
  "(() => { const g = globalThis.__booey; if (!g) return null; g.armed = false; const u = g.opened; g.opened = null; return u; })()";
