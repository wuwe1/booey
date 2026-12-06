// CDP methods by what they do, as two tables: the only place either list is
// written.

/**
 * Pure reads: no focus, input, navigation, or dialog effect. A raw `cdp` line
 * with one of these is a read (no mark, no settle); any other method is an
 * action, so the default is the safe one.
 */
export const CDP_READS: ReadonlySet<string> = new Set([
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "Accessibility.getRootAXNode",
  "Accessibility.queryAXTree",
  "Browser.getVersion",
  "CSS.getComputedStyleForNode",
  "CSS.getInlineStylesForNode",
  "CSS.getMatchedStylesForNode",
  "DOM.describeNode",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.getDocument",
  "DOM.getFrameOwner",
  "DOM.getNodeForLocation",
  "DOM.getOuterHTML",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.resolveNode",
  "DOMSnapshot.captureSnapshot",
  "Network.getCookies",
  "Network.getRequestPostData",
  "Network.getResponseBody",
  "Page.captureScreenshot",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.getNavigationHistory",
  "Page.getResourceTree",
  "Runtime.getProperties",
  "Target.getTargetInfo",
  "Target.getTargets",
]);

/**
 * CDP commands Chrome answers while a JS dialog blocks the page. Measured on
 * Chromium with an alert open: these answer at once; Runtime.*, DOM.*,
 * DOMSnapshot, Page.getFrameTree, Page.getLayoutMetrics, Page.captureScreenshot,
 * Network.getResponseBody, Input.insertText, every X.enable and even
 * Browser.getVersion get no answer until it closes. Browser.cdp refuses anything
 * else with DIALOG_OPEN instead of letting it wait out the command timeout. Page.navigate and Page.reload dismiss the dialog.
 * test:e2e measures it again on every run ("dialog probe") and fails, printing
 * the set Chrome now answers, when this table and Chrome disagree.
 */
export const ANSWERS_DURING_DIALOG: ReadonlySet<string> = new Set([
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Network.getCookies",
  "Page.bringToFront",
  "Page.getNavigationHistory",
  "Page.handleJavaScriptDialog",
  "Page.navigate",
  "Page.navigateToHistoryEntry",
  "Page.reload",
]);
