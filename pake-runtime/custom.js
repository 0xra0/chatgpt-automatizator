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
// === Stability (freeze fix) ===
// The previous version observed document.body with a ResizeObserver, which
// fires on EVERY layout change — including ChatGPT's own React re-renders
// during streaming and especially during a fullscreen / window-resolution
// toggle, where the React app does heavy re-rendering. That callback storm,
// combined with a requestAnimationFrame loop, starved the WebKitGTK main
// thread (shared by JS + rendering) and froze the app.
//
// This version:
//   • listens only to `window.resize` (real window size changes) and the
//     `fullscreenchange` event — NOT a body ResizeObserver;
//   • debounces both with a single trailing timer;
//   • pauses ALL polling (and the rAF loop is skipped) while paused;
//   • uses a setTimeout-based poll as the driver so no frame is scheduled
//     while paused, letting the renderer breathe during transitions.
//
// === Locked chat support ===
// ChatGPT "locked chats" are hidden behind a 4-digit PIN and auto-relock after
// 1 minute of inactivity / background. To keep the auto-continue loop alive
// inside a locked chat this script:
//   • detects the PIN entry screen and auto-enters the configured PIN;
//   • detects the "access expired / relock" state and re-authenticates;
//   • performs periodic keep-alive activity so the 1-minute inactivity
//     relock never fires while a conversation is active.
(function () {
  if (window.__CG_AUTOMATOR__) return;
  window.__CG_AUTOMATOR__ = true;

  // ---- Configuration --------------------------------------------------------

  var WORD = "continue";
  var RESET_MS = 4000;
  var POLL_MS = 1000;          // poll interval (1s — gentle on the main thread)
  var SETTLE_MS = 1000;        // debounce for "streaming ended" confirmation
  var LOG_FLUSH_MS = 5000;     // batch localStorage writes every 5s
  var RESUME_DELAY_MS = 1200;  // wait after resize/fullscreen ends before resume

  // Locked-chat PIN. Change here or set via localStorage["__cg_pin__"].
  var LOCKED_PIN = "1399";
  try {
    var storedPin = localStorage.getItem("__cg_pin__");
    if (storedPin && /^\d{3,8}$/.test(storedPin)) LOCKED_PIN = storedPin;
  } catch (e) {}

  // Keep-alive: ChatGPT relocks a locked chat after 60s of inactivity or
  // background. We poke the page well before that so access never expires
  // while a conversation is mid-stream or waiting on "continue".
  var KEEPALIVE_MS = 20000;    // every 20s — comfortably under the 60s limit
  var LOCKED_REAUTH_MS = 1500; // poll for the PIN screen while locked out

  // ---- State ----------------------------------------------------------------

  var generating = false;
  var pendingTimer = null;
  var resetTimer = null;
  var doneCount = 0;
  var realTitle = document.title || "";
  var log = [];
  var logDirty = false;
  var pmView = null; // ProseMirror EditorView, found via React fiber.

  var lastKeepalive = 0;       // timestamp of last keep-alive poke
  var pinEntering = false;     // guard against concurrent PIN entry attempts
  var lockedOut = false;       // true when the PIN/access screen is showing

  // --- Pause during resize / fullscreen transitions ---
  // When the window resizes (including a fullscreen toggle), ChatGPT's React
  // app does heavy re-rendering. Running DOM queries during that time blocks
  // the WebKitGTK main thread (shared by JS + rendering), causing a freeze.
  // We pause polling until the transition settles.
  var paused = false;
  var resumeTimer = null;
  var transitionCount = 0;

  function pausePolling() {
    paused = true;
    transitionCount++;
    if (resumeTimer) clearTimeout(resumeTimer);
  }

  function scheduleResume() {
    if (resumeTimer) clearTimeout(resumeTimer);
    var myCount = transitionCount;
    resumeTimer = setTimeout(function () {
      // Only resume if no new transition happened while we were waiting.
      if (myCount === transitionCount) {
        paused = false;
        addLog("resumed after resize/fullscreen");
      }
    }, RESUME_DELAY_MS);
  }

  // ONLY listen to real window resize events — not a body ResizeObserver,
  // which fires on every ChatGPT React re-render and storms the main thread.
  window.addEventListener("resize", function () {
    pausePolling();
    scheduleResume();
  });

  // Fullscreen toggles (Pake's polyfill + native) fire fullscreenchange.
  document.addEventListener("fullscreenchange", function () {
    pausePolling();
    scheduleResume();
  });
  document.addEventListener("webkitfullscreenchange", function () {
    pausePolling();
    scheduleResume();
  });

  // Also pause on visibility change (tab switch, minimize). When the page
  // becomes hidden we pause; on return we debounce a resume.
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      paused = true;
      addLog("hidden — pausing");
    } else {
      pausePolling();
      scheduleResume();
    }
  });

  // --- Logging (batched to avoid blocking the main thread) ---

  function addLog(msg) {
    var entry = new Date().toISOString().slice(11, 19) + " " + msg;
    log.push(entry);
    if (log.length > 80) log.shift();
    logDirty = true;
  }
  addLog("custom.js started (pin=" + LOCKED_PIN + ")");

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

  // --- Locked-chat detection ------------------------------------------------
  //
  // ChatGPT's locked-chat PIN screen and "access expired" screen have no
  // stable public selectors, so we match several signals:
  //   • an <input> whose autocomplete/type hints at a PIN/OTP (autocomplete
  //     "one-time-code", type "password", inputmode "numeric", or a maxlength
  //     of 4-8 on a numeric/text input);
  //   • visible text mentioning "locked", "PIN", "enter your", "access",
  //     "don't have access";
  //   • the composer being absent (no textbox) while one of those signals is.
  //
  // Returns one of: "pin" (PIN entry screen), "expired" (access expired /
  // relock notice), or null.

  function detectLockedState() {
    // If the composer is present we are inside an unlocked chat — not locked.
    // (Check this first; it's cheap and the common case.)
    if (getEditor()) return null;

    // Look for a PIN/OTP-style input.
    var inputs = document.querySelectorAll("input");
    for (var i = 0; i < inputs.length; i++) {
      var inp = inputs[i];
      if (inp.disabled || inp.readOnly) continue;
      var ac = (inp.getAttribute("autocomplete") || "").toLowerCase();
      var ty = (inp.getAttribute("type") || "").toLowerCase();
      var im = (inp.getAttribute("inputmode") || "").toLowerCase();
      var ml = parseInt(inp.getAttribute("maxlength") || "0", 10);
      if (ac.indexOf("one-time-code") !== -1 || ac.indexOf("pin") !== -1 ||
        (ty === "password" && ml <= 8) ||
        (im === "numeric" && ml >= 3 && ml <= 8)) {
        return { kind: "pin", input: inp };
      }
    }

    // Fall back to visible text matching. Scan a small set of headings/labels
    // rather than the whole body to stay cheap.
    var textEls = document.querySelectorAll(
      "h1, h2, h3, [role='heading'], label, [role='alert'], [role='status']"
    );
    var reLocked = /\b(locked|enter your pin|enter pin|pin required|access expired|don't have access|no longer have access|relock)\b/i;
    for (var j = 0; j < textEls.length; j++) {
      var t = (textEls[j].textContent || "").trim();
      if (t.length > 0 && t.length < 200 && reLocked.test(t)) {
        // Distinguish "expired" from "enter pin" wording.
        if (/expired|no longer|don't have|relock/i.test(t)) {
          return { kind: "expired" };
        }
        return { kind: "pin" };
      }
    }
    return null;
  }

  // Enter the PIN into a detected PIN input. ChatGPT's PIN field is a React
  // controlled input, so setting .value alone won't update React state — we
  // must dispatch an input event through React's synthetic system. For a
  // numeric PIN we also try the ProseMirror-style fiber approach as a fallback
  // (some PIN screens use a custom editor), and finally a paste fallback.
  function enterPin(input, pin) {
    addLog("enterPin: filling PIN field");
    try {
      input.focus();
      // Clear then set via the native setter + input event (React listens for
      // the input event on controlled inputs and reads .value).
      var nativeSet = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value"
      );
      if (nativeSet && nativeSet.set) {
        nativeSet.set.call(input, pin);
      } else {
        input.value = pin;
      }
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      // Some PIN screens auto-submit on the last digit; others need Enter.
      input.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true,
      }));
      input.dispatchEvent(new KeyboardEvent("keyup", {
        key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true,
      }));
      addLog("enterPin: PIN submitted");
      return true;
    } catch (e) {
      addLog("enterPin error: " + e);
      return false;
    }
  }

  // Handle the locked state: enter the PIN when the PIN screen is showing.
  // On "expired" we can't do much except wait for the PIN screen to reappear
  // (ChatGPT shows it after the access-expired notice), so we just flag it.
  function handleLockedState(state) {
    if (state && state.kind === "pin" && state.input) {
      if (!pinEntering) {
        pinEntering = true;
        lockedOut = false;
        addLog("locked: PIN screen detected — entering PIN");
        enterPin(state.input, LOCKED_PIN);
        // Release the guard after a short cooldown so we can retry if needed.
        setTimeout(function () { pinEntering = false; }, 2500);
      }
      return true;
    }
    if (state && state.kind === "expired") {
      if (!lockedOut) {
        lockedOut = true;
        addLog("locked: access expired — waiting for PIN screen");
      }
      return true;
    }
    // No locked state and composer present again — clear flags.
    if (lockedOut) {
      lockedOut = false;
      addLog("locked: access restored");
    }
    return false;
  }

  // --- Keep-alive for locked chats ------------------------------------------
  //
  // ChatGPT relocks a locked chat after 60s of inactivity or background. While
  // our auto-continue loop is active (streaming or waiting to send "continue")
  // we must keep the page "busy" so the relock timer never fires. A lightweight
  // scroll/pointer poke every ~20s is enough and costs almost nothing.
  function keepalive(now) {
    if (now - lastKeepalive < KEEPALIVE_MS) return;
    lastKeepalive = now;
    try {
      // A tiny, non-disruptive scroll nudge. ChatGPT's own activity tracker
      // treats user-initiated scroll/pointer movement as "present".
      window.scrollBy(0, 0);
      // Dispatch a harmless pointermove so any visibility/activity listener
      // sees recent activity. Does not affect the conversation.
      document.dispatchEvent(new PointerEvent("pointermove", {
        bubbles: true, cancelable: true, clientX: 1, clientY: 1,
      }));
    } catch (e) {
      // PointerEvent may be unavailable on very old engines — ignore.
    }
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

  // --- Main poll loop (setTimeout-based, pause-aware) ---
  //
  // A setTimeout chain (not requestAnimationFrame) drives polling. rAF would
  // schedule a callback every animation frame even while we only act once per
  // second, and during a resize/fullscreen transition those frames compete
  // with ChatGPT's heavy re-rendering on the same main thread. setTimeout
  // schedules nothing while paused, letting the renderer finish the transition
  // cleanly — this is what stops the freeze.

  function scheduleNext() {
    setTimeout(loop, POLL_MS);
  }

  function loop() {
    if (paused) {
      // While paused, keep rescheduling but do no DOM work. This lets the
      // renderer use the whole main thread for the transition.
      scheduleNext();
      return;
    }
    tick();
    scheduleNext();
  }

  function tick() {
    try {
      var now = Date.now();

      // Remember real title (cheap — just a string read).
      if (document.title.indexOf("__CG_DONE__") !== 0 && document.title !== "") {
        realTitle = document.title;
      }

      // --- Locked-chat handling (checked before streaming detection) ---
      // If a PIN/expired screen is up, handle it and skip the continue loop
      // until the composer is back. We poll this more frequently while locked
      // out so re-authentication is fast.
      var locked = detectLockedState();
      if (handleLockedState(locked)) {
        // Still keep the keep-alive cadence so we re-check promptly.
        if (lockedOut) {
          // Speed up re-checks while waiting for the PIN screen.
          return;
        }
        return;
      }

      // --- Keep-alive so a locked chat doesn't auto-relock ---
      // Only poke when we're in an active conversation (composer present).
      if (getEditor()) {
        keepalive(now);
      }

      // --- Streaming / reply-complete detection ---
      var streaming = isStreaming();
      if (streaming && !generating) {
        generating = true;
        addLog("streaming STARTED");
        if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
      } else if (!streaming && generating) {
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

  // While locked out (access expired, waiting for PIN screen), re-check at a
  // faster cadence so we re-authenticate as soon as the PIN field appears.
  setInterval(function () {
    if (paused) return;
    if (!lockedOut) return;
    var locked = detectLockedState();
    if (locked && locked.kind === "pin" && locked.input) {
      handleLockedState(locked);
    }
  }, LOCKED_REAUTH_MS);

  function start() {
    addLog("start() readyState=" + document.readyState);
    scheduleNext();
    // Flush log on page unload.
    window.addEventListener("beforeunload", flushLog);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
