/* Quick Highlight — Zotero 10 bootstrap plugin.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Works in two kinds of reader view:
 *   - the PDF view (canvas pages with the reader's own selection model), and
 *   - the Reading Mode overlay (an HTML "SDT" view on top of the hidden PDF
 *     view, with native browser selection).
 *
 * 1. Snap-to-words: a normal mouse drag over text selects whole words.
 *    PDF view: once the drag passes a small threshold we switch the reader's
 *    own selection action from 'chars' to 'words' mode — the same mode
 *    Zotero uses for double-click-drag — so the reader's built-in word logic
 *    does the work.
 *    Reading Mode: on release, the native selection's ends are pushed out to
 *    word boundaries, before the reader turns the selection into a popup or
 *    (with the highlight tool active) an annotation.
 *    Shift-click extension, double- and triple-click are left untouched.
 * 2. Shortcuts:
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
let active = false;
let attached = []; // { view, win, ops, listeners: [[target, type, fn, capture]], keyHost, keyProp, origKey, wrappedKey }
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

function install() {}
function uninstall() {}

async function startup({ version }) {
  active = true;
  await Zotero.initializationPromise;
  if (!active) return; // disabled while Zotero was still starting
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
  active = false;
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
    let live = new Set();
    for (let reader of Zotero.Reader?._readers || []) {
      let internal = reader._internalReader;
      if (!internal || isDead(internal)) continue;
      // Base views (PDF), plus the Reading Mode overlays, which exist only
      // while Reading Mode is on in that split.
      for (let [view, ops] of [
        [internal._primaryView, PDF_OPS],
        [internal._secondaryView, PDF_OPS],
        [internal._primarySDTView, DOM_OPS],
        [internal._secondarySDTView, DOM_OPS],
      ]) {
        if (!view || isDead(view)) continue;
        live.add(view);
        maybeAttach(reader, internal, view, ops);
      }
    }
    // Drop views that were closed, or Reading Mode overlays that were
    // turned off (their iframe is removed, but the window isn't always a
    // dead wrapper yet).
    attached = attached.filter((r) => {
      if (live.has(r.view) && !isDead(r.win)) return true;
      detach(r);
      return false;
    });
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

function isSupportedDomView(view) {
  let options = view._options;
  return (
    view.initialized &&
    view._iframeWindow &&
    view._iframeDocument &&
    typeof view._getAnnotationFromTextSelection === "function" &&
    typeof view._finalizeAnnotation === "function" &&
    typeof view.clearSelection === "function" &&
    !!options &&
    typeof options.onAddAnnotation === "function" &&
    typeof options.onKeyDown === "function"
  );
}

// Per-view-kind operations. Both views end up calling the reader's normal
// annotation-creation path, so annotations are saved exactly as if made with
// the toolbar tool.
const PDF_OPS = {
  name: "PDF",
  isSupported: isSupportedPdfView,
  // The view forwards every keydown to view._onKeyDown, which is where
  // Zotero's own H (hand tool) and digit (tool color) shortcuts run.
  keyHost: (view) => view,
  keyProp: "_onKeyDown",
  attachSnap: attachPdfSnap,
  hasSelection(view) {
    let ranges = view._selectionRanges;
    return !!(ranges && ranges.length && !ranges[0].collapsed);
  },
  createFromSelection(view, type, color) {
    let annotation = view._getAnnotationFromSelectionRanges(view._selectionRanges, type);
    if (!annotation) return false;
    annotation.color = color;
    view._onAddAnnotation(annotation);
    view.clearSelection(); // also closes the selection popup
    if (typeof view._render === "function") view._render();
    return true;
  },
};

const DOM_OPS = {
  name: "Reading Mode",
  isSupported: isSupportedDomView,
  // DOM views handle a few keys themselves, then pass the rest to
  // options.onKeyDown (the reader's keyboard manager, which also maps H to
  // the hand tool in a PDF).
  keyHost: (view) => view._options,
  keyProp: "onKeyDown",
  attachSnap: attachDomSnap,
  hasSelection(view) {
    let sel = view._iframeWindow.getSelection();
    return !!(sel && sel.rangeCount && !sel.isCollapsed);
  },
  createFromSelection(view, type, color) {
    let annotation = view._getAnnotationFromTextSelection(type, color);
    if (!annotation || !annotation.text) return false;
    // In Reading Mode this maps the position back onto the PDF, so the
    // annotation also shows up in the normal PDF view.
    view._options.onAddAnnotation(view._finalizeAnnotation(annotation));
    view.clearSelection(); // selectionchange closes the selection popup
    return true;
  },
};

function maybeAttach(reader, internal, view, ops) {
  if (view[MARK]) return;
  if (!ops.isSupported(view)) return;
  let win = view._iframeWindow;
  if (!win || isDead(win)) return;

  let record = { view, win, ops, listeners: [], keyHost: null, keyProp: null, origKey: null, wrappedKey: null };
  let add = (target, type, fn) => {
    target.addEventListener(type, fn, true);
    record.listeners.push([target, type, fn, true]);
  };

  ops.attachSnap(view, win, add);

  // --- shortcuts -----------------------------------------------------------
  // Wrap the view's key forwarding so we get first pick when there is a
  // text selection.
  let host = ops.keyHost(view);
  let orig = host[ops.keyProp];
  let handler = (event) => {
    try {
      if (handleKey(reader, internal, view, ops, event)) {
        event.preventDefault();
        event.stopPropagation();
        return undefined;
      }
    } catch (e) {
      Zotero.logError(e);
    }
    return orig.call(host, event);
  };
  let scope = reader._iframeWindow; // realm of the internal reader objects
  let wrapped = Cu.exportFunction(handler, scope);
  host[ops.keyProp] = wrapped;
  Object.assign(record, { keyHost: host, keyProp: ops.keyProp, origKey: orig, wrappedKey: wrapped });

  view[MARK] = true;
  attached.push(record);
  log(`attached to a ${ops.name} view`);
}

/** Records where a gesture started; mouse via mousedown (has the click count). */
function trackDown(event) {
  if (event.type === "pointerdown" && event.pointerType === "mouse") return null;
  return {
    x: event.clientX,
    y: event.clientY,
    skip: event.shiftKey || (event.detail || 1) > 1,
    moved: false,
    selChanged: false,
  };
}

function movedPastThreshold(drag, event) {
  let dx = event.clientX - drag.x;
  let dy = event.clientY - drag.y;
  return dx * dx + dy * dy >= DRAG_THRESHOLD_PX * DRAG_THRESHOLD_PX;
}

// --- snap-to-words: PDF view ---------------------------------------------

function attachPdfSnap(view, win, add) {
  let drag = null;

  let onDown = (event) => {
    let next = trackDown(event);
    if (next) drag = next;
  };

  let onMove = (event) => {
    // Capture phase: runs before the reader's own (bubble-phase) move handler,
    // so the mode switch takes effect for this very event.
    if (!drag || drag.skip || !pref(PREF_SNAP)) return;
    let action = view.action;
    if (!action || action.type !== "selectText") return;
    if (action.mode !== "chars") return;
    if (!movedPastThreshold(drag, event)) return;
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

  add(win, "mousedown", onDown);
  add(win, "pointerdown", onDown);
  add(win, "pointermove", onMove);
  add(win, "pointerup", onUp);
  add(win, "pointercancel", onUp);
}

// --- snap-to-words: Reading Mode (native selection) -----------------------

function attachDomSnap(view, win, add) {
  let doc = view._iframeDocument;
  let drag = null;

  let onDown = (event) => {
    let next = trackDown(event);
    if (next) drag = next;
  };

  let onMove = (event) => {
    if (drag && !drag.moved && movedPastThreshold(drag, event)) drag.moved = true;
  };

  // Only snap selections this drag actually made (not e.g. dragging an
  // existing selection or an annotation).
  let onSelectionChange = () => {
    if (drag) drag.selChanged = true;
  };

  let onUp = (event) => {
    // Capture phase on the window: runs before the view's pointerup handler
    // on the document, which opens the selection popup or, with the
    // highlight tool on, creates the annotation from the selection.
    let d = drag;
    drag = null;
    if (!d || d.skip || !d.moved || !d.selChanged) return;
    if (event.type !== "pointerup" || !pref(PREF_SNAP)) return;
    try {
      snapSelectionToWords(win);
    } catch (e) {
      Zotero.logError(e);
    }
  };

  add(win, "mousedown", onDown);
  add(win, "pointerdown", onDown);
  add(win, "pointermove", onMove);
  add(win, "pointerup", onUp);
  add(win, "pointercancel", onUp);
  add(doc, "selectionchange", onSelectionChange);
}

let segmenter = null;
function getSegmenter() {
  if (segmenter === null) {
    segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : false;
  }
  return segmenter;
}

/**
 * If (node, offset) sits inside a word of a text node, returns the offset of
 * that word's start (atStart) or end; otherwise null.
 */
function wordBoundary(node, offset, atStart) {
  if (!node || node.nodeType !== 3) return null; // Text nodes only
  let text = node.data;
  if (offset <= 0 || offset >= text.length) return null;
  let seg = getSegmenter();
  if (!seg) return null;
  let s = seg.segment(text).containing(offset);
  if (!s || !s.isWordLike) return null;
  let wordStart = s.index;
  let wordEnd = s.index + s.segment.length;
  if (offset <= wordStart || offset >= wordEnd) return null;
  return atStart ? wordStart : wordEnd;
}

function snapSelectionToWords(win) {
  let sel = win.getSelection();
  if (!sel || sel.rangeCount !== 1 || sel.isCollapsed) return;
  let range = sel.getRangeAt(0);
  let startOffset = wordBoundary(range.startContainer, range.startOffset, true);
  let endOffset = wordBoundary(range.endContainer, range.endOffset, false);
  if (startOffset === null && endOffset === null) return;
  let s = [range.startContainer, startOffset ?? range.startOffset];
  let e = [range.endContainer, endOffset ?? range.endOffset];
  // Keep the selection's direction, so a later Shift-click extends from
  // where the drag started.
  let forward = sel.anchorNode === range.startContainer && sel.anchorOffset === range.startOffset;
  if (forward) sel.setBaseAndExtent(s[0], s[1], e[0], e[1]);
  else sel.setBaseAndExtent(e[0], e[1], s[0], s[1]);
}

function detach(record) {
  let { view } = record;
  for (let [target, type, fn, capture] of record.listeners) {
    try {
      if (!isDead(target)) target.removeEventListener(type, fn, capture);
    } catch (e) {}
  }
  if (!isDead(view)) {
    try {
      let host = record.keyHost;
      if (host && !isDead(host) && host[record.keyProp] === record.wrappedKey) {
        host[record.keyProp] = record.origKey;
      }
      delete view[MARK];
    } catch (e) {}
  }
}

// ---------------------------------------------------------------------------
// Shortcuts
// ---------------------------------------------------------------------------

function isTypingTarget(node) {
  if (!node) return false;
  let name = node.nodeName;
  if (name === "INPUT" || name === "TEXTAREA" || name === "SELECT") return true;
  if (node.isContentEditable) return true;
  return !!(node.classList && node.classList.contains("textAnnotation"));
}

/** Returns true if the key was consumed. */
function handleKey(reader, internal, view, ops, event) {
  if (!pref(PREF_KEYS)) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.isComposing) return false;
  if (view._readOnly || (internal._state && internal._state.readOnly)) return false;
  if (isTypingTarget(event.target)) return false;
  if (typeof view._textAnnotationFocused === "function" && view._textAnnotationFocused()) {
    return false;
  }

  let code = event.code;
  let isH = code === "KeyH";
  let isDigit = /^Digit[1-8]$/.test(code);
  if (!isH && !isDigit) return false;
  let type = event.shiftKey ? "underline" : "highlight";

  if (!ops.hasSelection(view)) {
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
  if (!ops.createFromSelection(view, type, color)) return false;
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
