// custom.js — ChatGPT auto-continue via ProseMirror API.
//
// Injected into the ChatGPT webview by Pake. Watches for the "Stop" button
// (shown while ChatGPT is streaming). When it disappears, the reply is done,
// so it inserts "continue" via ProseMirror's EditorView API and clicks Send.
//
// The EditorView is found by traversing the React fiber tree to locate
// props.composerController.view — the only reliable way to update ProseMirror's
// internal state in WebKitGTK (synthetic events and execCommand don't work).
(function () {
  if (window.__CG_AUTOMATOR__) return;
  window.__CG_AUTOMATOR__ = true;

  var WORD = "continue";
  var RESET_MS = 4000;
  var POLL_MS = 600;
  var SETTLE_MS = 1000;

  var generating = false;
  var pendingTimer = null;
  var resetTimer = null;
  var doneCount = 0;
  var realTitle = document.title || "";
  var log = [];
  var pmView = null; // ProseMirror EditorView, found via React fiber.

  function addLog(msg) {
    var entry = new Date().toISOString().slice(11, 19) + " " + msg;
    log.push(entry);
    if (log.length > 50) log.shift();
    try { localStorage.setItem("__cg_log__", JSON.stringify(log)); } catch (e) {}
  }
  addLog("custom.js started");

  function restoreTitle() {
    if (document.title.indexOf("__CG_DONE__") === 0) {
      document.title = realTitle || "ChatGPT";
    }
  }
  function rememberRealTitle() {
    if (document.title.indexOf("__CG_DONE__") !== 0 && document.title !== "") {
      realTitle = document.title;
    }
  }

  function isStreaming() {
    var root = document.querySelector("form[data-chatgpt-composer]") ||
      document.querySelector("main") || document;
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

  // Find the ProseMirror EditorView by traversing the React fiber tree.
  // It's stored at props.composerController.view on a component near the editor.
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
        if (!node || depth > 30 || visited > 500) return false;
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

    // Try specific elements first, then fallback to all.
    var selectors = ["div[contenteditable=true]", "div[role=textbox]", "form", "div.prose", "div[class*='composer']"];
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
    // Fallback: search ALL elements
    if (!found) {
      var all = document.querySelectorAll("*");
      for (var i2 = 0; i2 < all.length && !found; i2++) {
        for (var k2 in all[i2]) {
          if (k2.indexOf("__reactFiber") === 0) {
            found = findViewFromFiber(all[i2][k2]);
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

  // Insert text into ProseMirror via its EditorView API.
  // This creates a proper transaction that updates ProseMirror's state,
  // which triggers the Send button to enable.
  function insertText(text) {
    var view = findPMView();
    if (!view) {
      addLog("ERROR: no PMView found");
      return false;
    }

    // Clear existing content: select all, then delete.
    var state = view.state;
    // Select all text.
    var tr = state.tr.setSelection(
      state.selection.constructor.create(
        state.doc,
        0,
        state.doc.content.size
      )
    );
    view.dispatch(tr);
    // Delete the selection.
    view.dispatch(view.state.tr.deleteSelection());
    // Insert the text at the cursor.
    view.dispatch(view.state.tr.insertText(text));
    // Focus the editor.
    view.focus();

    addLog("insertText via PM API, text: " + view.state.doc.textContent.slice(0, 30));
    return true;
  }

  // Click the Send button, with retries.
  function clickSend() {
    addLog("clickSend called");
    var attempts = 0;
    function tryClick() {
      attempts++;
      var btn = document.querySelector('button[type="submit"][aria-label="Send"]') ||
        document.querySelector('button[aria-label="Send"]');
      if (!btn) {
        var submits = document.querySelectorAll('button[type="submit"]');
        for (var i = 0; i < submits.length; i++) {
          if (!submits[i].disabled) { btn = submits[i]; break; }
        }
      }
      if (btn && !btn.disabled) {
        btn.click();
        addLog("Send CLICKED (attempt #" + attempts + ")");
      } else if (attempts < 20) {
        setTimeout(tryClick, 150);
      } else {
        addLog("WARN: no send btn after 20 tries");
      }
    }
    tryClick();
  }

  function signalDone() {
    doneCount++;
    rememberRealTitle();
    document.title = "__CG_DONE__" + doneCount;
    addLog("signalDone #" + doneCount);
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(restoreTitle, RESET_MS);
  }

  function onReplyComplete() {
    addLog("onReplyComplete, inserting: " + WORD);
    signalDone();

    // Insert the word via ProseMirror API.
    var ok = insertText(WORD);
    if (!ok) {
      addLog("insertText failed, trying paste fallback");
      // Fallback: paste method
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

    // Wait for React to process, then click Send.
    setTimeout(clickSend, 300);
  }

  function tick() {
    try {
      rememberRealTitle();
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
    setInterval(tick, POLL_MS);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
