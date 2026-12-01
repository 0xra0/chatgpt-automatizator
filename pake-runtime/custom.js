// custom.js — ChatGPT auto-continue via ProseMirror API.
//
// Injected into the ChatGPT webview by Pake. Watches for the "Stop" button
// (shown while ChatGPT is streaming). When it disappears, the reply is done,
// so it inserts "continue" via ProseMirror's EditorView API and clicks Send.
//
// The EditorView is found by traversing the React fiber tree to locate
// props.composerController.view — the only reliable way to update ProseMirror's
// internal state in WebKitGTK (synthetic events and execCommand don't work).
//
// Performance: polling pauses during window resize/fullscreen transitions
// (when ChatGPT's React app is doing heavy re-rendering and the DOM is
// unstable), uses requestAnimationFrame instead of setInterval, batches
// localStorage writes, and scopes all DOM queries to avoid blocking the
// WebKitGTK main thread (which handles both JS and rendering).
(function () {
  if (window.__CG_AUTOMATOR__) return;
  window.__CG_AUTOMATOR__ = true;

  var WORD = "continue";
  var RESET_MS = 4000;
  var POLL_MS = 1000;        // poll interval (1s — gentle on the main thread)
  var SETTLE_MS = 1000;
  var LOG_FLUSH_MS = 5000;   // batch localStorage writes every 5s
  var RESUME_DELAY_MS = 800; // wait after resize ends before resuming polls

  var generating = false;
  var pendingTimer = null;
  var resetTimer = null;
  var doneCount = 0;
  var realTitle = document.title || "";
  var log = [];
  var logDirty = false;
  var pmView = null; // ProseMirror EditorView, found via React fiber.

  // --- Pause during resize / fullscreen transitions ---
  // When the window resizes (including fullscreen toggle), ChatGPT's React
  // app does heavy re-rendering. Running DOM queries during that time blocks
  // the WebKitGTK main thread (shared by JS + rendering), causing a freeze.
  // We pause polling until the resize settles.
  var paused = false;
  var resumeTimer = null;
  var resizeCount = 0;

  function pausePolling() {
    paused = true;
    resizeCount++;
    if (resumeTimer) clearTimeout(resumeTimer);
  }

  function scheduleResume() {
    if (resumeTimer) clearTimeout(resumeTimer);
    var myCount = resizeCount;
    resumeTimer = setTimeout(function () {
      // Only resume if no new resize happened while we were waiting.
      if (myCount === resizeCount) {
        paused = false;
      }
    }, RESUME_DELAY_MS);
  }

  // ResizeObserver fires on every layout change — debounce it.
  var resizeObs = null;
  try {
    resizeObs = new ResizeObserver(function () {
      pausePolling();
      scheduleResume();
    });
    // Observe the document body — catches all layout changes.
    if (document.body) {
      resizeObs.observe(document.body);
    } else {
      document.addEventListener("DOMContentLoaded", function () {
        if (resizeObs && document.body) resizeObs.observe(document.body);
      }, { once: true });
    }
  } catch (e) {
    // ResizeObserver not available — fall back to window resize event.
    window.addEventListener("resize", function () {
      pausePolling();
      scheduleResume();
    });
  }

  // Also pause on visibility change (tab switch, minimize).
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      paused = true;
    } else {
      pausePolling();
      scheduleResume();
    }
  });

  // --- Logging (batched to avoid blocking the main thread) ---

  function addLog(msg) {
    var entry = new Date().toISOString().slice(11, 19) + " " + msg;
    log.push(entry);
    if (log.length > 50) log.shift();
    logDirty = true;
  }
  addLog("custom.js started");

  // Flush log to localStorage periodically instead of on every addLog call.
  function flushLog() {
    if (logDirty) {
      logDirty = false;
      try { localStorage.setItem("__cg_log__", JSON.stringify(log)); } catch (e) {}
    }
  }
  setInterval(flushLog, LOG_FLUSH_MS);

  // --- Title management ---

  function restoreTitle() {
    if (document.title.indexOf("__CG_DONE__") === 0) {
      document.title = realTitle || "ChatGPT";
    }
  }

  // --- Streaming detection (scoped DOM query) ---

  function getComposerScope() {
    return document.querySelector("form[data-chatgpt-composer]") ||
      document.querySelector("main") || document;
  }

  function isStreaming() {
    var root = getComposerScope();
    var buttons = root.querySelectorAll("button[aria-label]");
    for (var i = 0; i < buttons.length; i++) {
      var label = (buttons[i].getAttribute("aria-label") || "").trim().toLowerCase();
      if (!label) continue;
      if (label.indexOf("stop") === 0 || label.indexOf("停止") === 0 ||
        label.indexOf("durdur") === 0 || label.indexOf("arrêter") === 0 ||
        label.indexOf("detener") === 0 || label.indexOf("parar") === 0 ||
        label.indexOf("stopp") === 0) {
        if (/^send|发送|gönder|envoyer|enviar|senden/i.test(label)) continue;
        return true;
      }
    }
    return false;
  }

  function getEditor() {
    return document.querySelector('div[role="textbox"][contenteditable="true"]') ||
      document.querySelector("div[role=textbox]");
  }

  // --- ProseMirror EditorView discovery (cached, scoped) ---

  function findPMView() {
    // Check cache — make sure the view's DOM is still connected.
    if (pmView && pmView.state && pmView.dom && document.contains(pmView.dom)) {
      return pmView;
    }
    pmView = null; // invalidate stale cache

    function findViewFromFiber(fiber) {
      var view = null;
      var visited = 0;
      function dfs(node, depth) {
        if (!node || depth > 30 || visited > 300) return false;
        visited++;
        if (node.memoizedProps && node.memoizedProps.composerController &&
          node.memoizedProps.composerController.view &&
          node.memoizedProps.composerController.view.dispatch &&
          node.memoizedProps.composerController.view.state) {
          view = node.memoizedProps.composerController.view;
          return true;
        }
        // Check ref.current
        if (node.memoizedProps) {
          for (var pk in node.memoizedProps) {
            var val = node.memoizedProps[pk];
            if (val && typeof val === "object" && val.current &&
              val.current.dispatch && val.current.state && val.current.dom) {
              view = val.current;
              return true;
            }
          }
        }
        // Check memoizedState chain
        var s = node.memoizedState;
        while (s) {
          if (s.memoizedState && typeof s.memoizedState === "object") {
            var v = s.memoizedState;
            if (v && v.dispatch && v.state && v.dom) {
              view = v;
              return true;
            }
          }
          s = s.next;
        }
        // Visit child + siblings
        if (node.child) {
          var c = node.child;
          while (c) {
            if (dfs(c, depth + 1)) return true;
            c = c.sibling;
          }
        }
        return false;
      }
      var node = fiber;
      while (node) {
        if (dfs(node, 0)) break;
        node = node.sibling;
      }
      return view;
    }

    // Try specific elements only — avoid scanning ALL DOM elements.
    var selectors = [
      "div[contenteditable=true]",
      "div[role=textbox]",
      "form[data-chatgpt-composer]",
      "div[class*='composer']"
    ];
    var found = null;
    for (var si = 0; si < selectors.length && !found; si++) {
      var els = document.querySelectorAll(selectors[si]);
      for (var i = 0; i < els.length && !found; i++) {
        for (var k in els[i]) {
          if (k.indexOf("__reactFiber") === 0) {
            found = findViewFromFiber(els[i][k]);
            if (found) break;
          }
        }
      }
    }

    if (found) {
      pmView = found;
      addLog("PMView found via fiber");
    }
    return found;
  }

  // --- Text insertion via ProseMirror API ---

  function insertText(text) {
    var view = findPMView();
    if (!view) {
      addLog("ERROR: no PMView found");
      return false;
    }

    var state = view.state;
    var tr = state.tr.setSelection(
      state.selection.constructor.create(
        state.doc,
        0,
        state.doc.content.size
      )
    );
    view.dispatch(tr);
    view.dispatch(view.state.tr.deleteSelection());
    view.dispatch(view.state.tr.insertText(text));
    view.focus();

    addLog("insertText via PM API, text: " + view.state.doc.textContent.slice(0, 30));
    return true;
  }

  // --- Send button click (limited retries) ---

  function clickSend() {
    addLog("clickSend called");
    var attempts = 0;
    function tryClick() {
      attempts++;
      var btn = document.querySelector('button[type="submit"][aria-label="Send"]') ||
        document.querySelector('button[aria-label="Send"]');
      if (!btn) {
        btn = document.querySelector('button[type="submit"]:not([disabled])');
      }
      if (btn && !btn.disabled) {
        btn.click();
        addLog("Send CLICKED (attempt #" + attempts + ")");
      } else if (attempts < 10) {
        setTimeout(tryClick, 200);
      } else {
        addLog("WARN: no send btn after 10 tries");
      }
    }
    tryClick();
  }

  // --- Reply completion signal ---

  function signalDone() {
    doneCount++;
    if (document.title.indexOf("__CG_DONE__") !== 0 && document.title !== "") {
      realTitle = document.title;
    }
    document.title = "__CG_DONE__" + doneCount;
    addLog("signalDone #" + doneCount);
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(restoreTitle, RESET_MS);
  }

  function onReplyComplete() {
    addLog("onReplyComplete, inserting: " + WORD);
    signalDone();

    var ok = insertText(WORD);
    if (!ok) {
      addLog("insertText failed, trying paste fallback");
      var editor = getEditor();
      if (editor) {
        editor.focus();
        var dt = new DataTransfer();
        dt.setData("text/plain", WORD);
        var pe = new ClipboardEvent("paste", {
          bubbles: true, cancelable: true, clipboardData: dt,
        });
        editor.dispatchEvent(pe);
      }
    }

    setTimeout(clickSend, 300);
  }

  // --- Main poll loop (requestAnimationFrame-based, pause-aware) ---
  //
  // We use requestAnimationFrame + a time check instead of setInterval.
  // rAF naturally pauses when the tab/window is not visible and yields
  // to the rendering pipeline, preventing main-thread starvation.
  // We also skip ticks while paused (resize/fullscreen transition).

  var lastTickTime = 0;

  function loop(timestamp) {
    requestAnimationFrame(loop);
    if (paused) {
      lastTickTime = timestamp; // reset so we don't fire immediately on resume
      return;
    }
    if (timestamp - lastTickTime < POLL_MS) return;
    lastTickTime = timestamp;
    tick();
  }

  function tick() {
    try {
      // Remember real title (cheap — just a string read).
      if (document.title.indexOf("__CG_DONE__") !== 0 && document.title !== "") {
        realTitle = document.title;
      }

      var now = isStreaming();
      if (now && !generating) {
        generating = true;
        addLog("streaming STARTED");
        if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
      } else if (!now && generating) {
        if (!pendingTimer) {
          addLog("streaming maybe ENDED, debouncing");
          pendingTimer = setTimeout(function () {
            pendingTimer = null;
            if (paused) {
              // Don't fire during a resize — wait for the next tick.
              generating = false;
              addLog("deferred: paused during debounce");
              return;
            }
            if (generating && !isStreaming()) {
              generating = false;
              addLog("confirmed: streaming ended");
              onReplyComplete();
            }
          }, SETTLE_MS);
        }
      }
    } catch (e) {
      addLog("tick error: " + e);
    }
  }

  function start() {
    addLog("start() readyState=" + document.readyState);
    requestAnimationFrame(loop);
    // Flush log on page unload.
    window.addEventListener("beforeunload", flushLog);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
