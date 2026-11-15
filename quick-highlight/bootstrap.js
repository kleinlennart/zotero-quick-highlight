/* Quick Highlight — Zotero 10 bootstrap plugin.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * 1. Snap-to-words: a normal mouse drag over PDF text selects whole words.
 *    Implementation: once the drag passes a small threshold we switch the
 *    reader's own selection action from 'chars' to 'words' mode — the same
 *    mode Zotero uses for double-click-drag — so the reader's built-in word
 *    logic does the work. Shift-click extension, double- and triple-click
 *    are left untouched.
 * 2. Shortcuts in a PDF:
 *      with text selected
 *        H        highlight in the toolbar's current color
 *        1–8      highlight in that color (and make it the toolbar color)
 *        Shift+…  same, but underline
 *      without a selection
 *        H        toggle the highlight tool (Shift+H: underline tool)
 *        1–8      Zotero native (recolor the active tool)
 *
 * Everything here touches private reader internals; each one is
 * feature-detected so a Zotero update degrades to stock behavior.
 */

/* global Zotero, ChromeUtils, Components */

const Cu = Components.utils;
const PREF_SNAP = "extensions.quickhighlight.snapToWords";
const PREF_KEYS = "extensions.quickhighlight.shortcuts";
const MARK = "__quickHighlightAttached";
const DRAG_THRESHOLD_PX = 4;
const SCAN_INTERVAL_MS = 1000;

// Zotero's 8 annotation colors, in the order of the toolbar color menu.
const COLORS = [
  "#ffd400", // 1 yellow
  "#ff6666", // 2 red
  "#5fb236", // 3 green
  "#2ea8e5", // 4 blue
  "#a28ae5", // 5 purple
  "#e56eee", // 6 magenta
  "#f19837", // 7 orange
  "#aaaaaa", // 8 gray
];

let timer = null;
let attached = []; // { view, win, listeners: [[type, fn, capture]], origOnKeyDown, wrappedOnKeyDown }
let setIntervalFn, clearIntervalFn;

function log(msg) {
  Zotero.debug("Quick Highlight: " + msg);
}

function pref(name) {
  let value = Zotero.Prefs.get(name, true);
  return value === undefined ? true : !!value;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

// Hook signatures follow https://www.zotero.org/support/dev/zotero_7_for_developers
function install() {}
function uninstall() {}

// eslint-disable-next-line no-unused-vars
async function startup({ id, version, rootURI }, reason) {
  await Zotero.initializationPromise;
  ({ setInterval: setIntervalFn, clearInterval: clearIntervalFn } =
    ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs"));
  // Readers (tabs, windows, split views) come and go; a cheap periodic scan
  // catches all of them, including ones opened before the plugin started.
  timer = setIntervalFn(scanReaders, SCAN_INTERVAL_MS);
  scanReaders();
  log(`started ${version}`);
}

// Undo everything on disable/uninstall/upgrade, so open readers return to
// stock behavior without a restart (the reader listeners and the _onKeyDown
// wrapper are not auto-removed the way registerEventListener handlers are).
function shutdown() {
  if (timer) {
    clearIntervalFn(timer);
    timer = null;
  }
  for (let record of attached) {
    detach(record);
  }
  attached = [];
  log("shut down");
}

// ---------------------------------------------------------------------------
// Attaching to reader views
// ---------------------------------------------------------------------------

function scanReaders() {
  try {
    attached = attached.filter((r) => {
      if (isDead(r.win) || isDead(r.view)) return false;
      return true;
    });
    for (let reader of Zotero.Reader?._readers || []) {
      let internal = reader._internalReader;
      if (!internal || isDead(internal)) continue;
      for (let view of [internal._primaryView, internal._secondaryView]) {
        if (view && !isDead(view)) maybeAttach(reader, internal, view);
      }
    }
  } catch (e) {
    Zotero.logError(e);
  }
}

function isDead(obj) {
  try {
    return Cu.isDeadWrapper(obj);
  } catch (e) {
    return true;
  }
}

function isSupportedPdfView(view) {
  return (
    view._iframeWindow &&
    view._pdfPages !== undefined &&
    Array.isArray(view._selectionRanges) &&
    typeof view._getAnnotationFromSelectionRanges === "function" &&
    typeof view._onAddAnnotation === "function" &&
    typeof view.clearSelection === "function" &&
    typeof view._onKeyDown === "function"
  );
}

function maybeAttach(reader, internal, view) {
  if (view[MARK]) return;
  if (!isSupportedPdfView(view)) return;
  let win = view._iframeWindow;
  if (!win || isDead(win)) return;

  let record = { view, win, listeners: [], origOnKeyDown: null, wrappedOnKeyDown: null };
  let drag = null; // state of the current pointer gesture

  // --- snap-to-words -------------------------------------------------------

  let onDown = (event) => {
    // mousedown carries event.detail (click count) for mice; pointerdown is
    // what the reader uses for pen/touch. Record the starting point either way.
    if (event.type === "pointerdown" && event.pointerType === "mouse") return;
    drag = {
      x: event.clientX,
      y: event.clientY,
      skip: event.shiftKey || (event.detail || 1) > 1,
    };
  };

  let onMove = (event) => {
    // Capture phase: runs before the reader's own (bubble-phase) move handler,
    // so the mode switch takes effect for this very event.
    if (!drag || drag.skip || !pref(PREF_SNAP)) return;
    let action = view.action;
    if (!action || action.type !== "selectText") return;
    if (action.mode !== "chars") return;
    let dx = event.clientX - drag.x;
    let dy = event.clientY - drag.y;
    if (dx * dx + dy * dy < DRAG_THRESHOLD_PX * DRAG_THRESHOLD_PX) return;
    action.mode = "words";
    action.quickHighlightSnapped = true;
  };

  let onUp = () => {
    // Capture phase: runs before the reader's pointerup. In 'words' mode the
    // reader delays highlight creation by 500 ms (to allow a triple-click);
    // switch back to 'chars' so the already word-snapped selection is used
    // immediately.
    drag = null;
    let action = view.action;
    if (action && action.quickHighlightSnapped && action.mode === "words") {
      action.mode = "chars";
    }
  };

  let add = (type, fn) => {
    win.addEventListener(type, fn, true);
    record.listeners.push([type, fn, true]);
  };
  add("mousedown", onDown);
  add("pointerdown", onDown);
  add("pointermove", onMove);
  add("pointerup", onUp);
  add("pointercancel", onUp);

  // --- shortcuts -----------------------------------------------------------
  // The view's keydown handler forwards every key to view._onKeyDown, which
  // is where Zotero's own H (hand tool) and digit (tool color) shortcuts run.
  // Wrap it so we get first pick when there is a text selection.

  let orig = view._onKeyDown;
  let handler = (event) => {
    try {
      if (handleKey(reader, internal, view, event)) {
        event.preventDefault();
        event.stopPropagation();
        return undefined;
      }
    } catch (e) {
      Zotero.logError(e);
    }
    return orig.call(view, event);
  };
  let scope = reader._iframeWindow; // realm of the internal reader objects
  let wrapped = Cu.exportFunction(handler, scope);
  view._onKeyDown = wrapped;
  record.origOnKeyDown = orig;
  record.wrappedOnKeyDown = wrapped;

  view[MARK] = true;
  attached.push(record);
  log("attached to a PDF view");
}

function detach(record) {
  let { view, win } = record;
  if (!isDead(win)) {
    for (let [type, fn, capture] of record.listeners) {
      try {
        win.removeEventListener(type, fn, capture);
      } catch (e) {}
    }
  }
  if (!isDead(view)) {
    try {
      if (view._onKeyDown === record.wrappedOnKeyDown) {
        view._onKeyDown = record.origOnKeyDown;
      }
      delete view[MARK];
    } catch (e) {}
  }
}

// ---------------------------------------------------------------------------
// Shortcuts
// ---------------------------------------------------------------------------

function hasTextSelection(view) {
  let ranges = view._selectionRanges;
  return !!(ranges && ranges.length && !ranges[0].collapsed);
}

function isTypingTarget(node) {
  if (!node) return false;
  let name = node.nodeName;
  if (name === "INPUT" || name === "TEXTAREA" || name === "SELECT") return true;
  if (node.isContentEditable) return true;
  return !!(node.classList && node.classList.contains("textAnnotation"));
}

/** Returns true if the key was consumed. */
function handleKey(reader, internal, view, event) {
  if (!pref(PREF_KEYS)) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.isComposing) return false;
  if (view._readOnly) return false;
  if (isTypingTarget(event.target)) return false;
  if (typeof view._textAnnotationFocused === "function" && view._textAnnotationFocused()) {
    return false;
  }

  let code = event.code;
  let isH = code === "KeyH";
  let isDigit = /^Digit[1-8]$/.test(code);
  if (!isH && !isDigit) return false;
  let type = event.shiftKey ? "underline" : "highlight";

  if (!hasTextSelection(view)) {
    // No selection: H / Shift+H toggles the highlight / underline tool.
    // Digits fall through to Zotero (they recolor the active tool).
    if (!isH) return false;
    if (internal._readAloudManager && internal._readAloudManager.active) return false;
    if (typeof internal.toggleTool !== "function") return false;
    if (event.repeat) return true;
    internal.toggleTool(type);
    return true;
  }

  if (event.repeat) return true; // swallow auto-repeat, don't double-annotate
  let color = isH ? currentToolbarColor(internal) : COLORS[parseInt(code.slice(5)) - 1];
  if (!createFromSelection(view, type, color)) return false;
  if (isDigit) rememberColor(reader, internal, color);
  return true;
}

/** The color shown in the reader toolbar's color picker. */
function currentToolbarColor(internal) {
  let tool = internal._state && internal._state.tool;
  if (tool && tool.color) return tool.color;
  let hl = internal._tools && internal._tools.highlight;
  return (hl && hl.color) || COLORS[0];
}

/** Make `color` the toolbar color so the next H press reuses it. */
function rememberColor(reader, internal, color) {
  try {
    let tools = internal._tools;
    if (tools && tools.highlight) tools.highlight.color = color;
    if (tools && tools.underline) tools.underline.color = color;
    let tool = internal._state && internal._state.tool;
    if (tool && tool.color && typeof internal.setTool === "function") {
      // Updates the toolbar/picker for the active colored tool.
      internal.setTool(Cu.cloneInto({ color }, reader._iframeWindow));
    }
  } catch (e) {
    Zotero.logError(e);
  }
}

function createFromSelection(view, type, color) {
  let annotation = view._getAnnotationFromSelectionRanges(view._selectionRanges, type);
  if (!annotation) return false;
  annotation.color = color;
  view._onAddAnnotation(annotation);
  view.clearSelection(); // also closes the selection popup
  if (typeof view._render === "function") view._render();
  return true;
}
