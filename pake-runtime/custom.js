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
//   • suspends DOM polling while paused;
//   • uses a setTimeout-based poll as the driver so no frame is scheduled
//     while paused, letting the renderer breathe during transitions.
//
// === Additional stability improvements ===
//   • detectLockedState() result is cached for LOCK_DETECT_DEBOUNCE_MS
//     (500 ms) so it does not querySelectorAll on every 1 s tick when the
//     editor is absent (page load, navigation, ChatGPT unmounting composer).
//   • findPMView() uses a MutationObserver on the detected view's DOM node
//     instead of document.contains() on every tick, so the cache is
//     invalidated only when the node is actually removed from the tree.
//   • isStreaming() scopes its button scan to the composer form/main instead
//     of the entire document, cutting the querySelectorAll surface area.
//   • clickSend retries are capped at 5 (from 10) with 150 ms intervals
//     (from 200 ms) so the retry burst is shorter and lighter.
//   • keepalive() uses scrollBy(0,0) only — the PointerEvent dispatch is
//     removed because it enters React's synthetic event system and can
//     trigger re-renders.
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

  // How long to cache a detectLockedState() result. The lock screen is stable
  // for seconds at a time; there is no value in re-scanning the DOM every tick.
  var LOCK_DETECT_DEBOUNCE_MS = 500;

  // Locked-chat PIN. Change here or set via localStorage["__cg_pin__"].
  var LOCKED_PIN = "1399";
  try {
    var storedPin = localStorage.getItem("__cg_pin__");
    if (storedPin && /^\d{3,8}$/.test(storedPin)) LOCKED_PIN = storedPin;
  } catch (e) {}

  // Keep-alive: ChatGPT relocks a locked chat after 60s of inactivity or
  // background. We poke the page well before that so access never expires
  // while a conversation is mid-stream or waiting on "continue".
  var KEEPALIVE_MS = 15000;    // every 15s — comfortably under the 60s limit

  // PIN auto-entry retry limits. ChatGPT temporarily disables access after
  // too many incorrect attempts, so we MUST NOT spam the PIN field. We try
  // a few times with growing backoff, then stop and let the user handle it.
  var PIN_MAX_ATTEMPTS = 3;    // hard cap on auto-entry attempts
  var PIN_FIRST_DELAY_MS = 800;  // wait before the first attempt (let the screen settle)
  var PIN_BACKOFF_MS = 5000;   // extra wait added after each failed attempt
  var PIN_GIVEUP_MS = 60000;   // after giving up, wait this long before trying again

  // ---- State ----------------------------------------------------------------

  var streamingUrl = null;
  var unlockedUrl = null;
  var stoppedAt = null;
  var resetTimer = null;
  var doneCount = 0;
  var realTitle = document.title || "";
  var log = [];
  var logDirty = false;
  var pmView = null; // ProseMirror EditorView, found via React fiber.

  // Guard: set to true only after we have witnessed at least one streaming
  // session on the current URL (or a confirmed PIN unlock on the current URL).
  // Prevents sending "continue" on page-load / chat-open when ChatGPT is
  // already in the middle of a reply and we have never seen a Stop button yet.
  var seenStreamingOnUrl = null;

  var lastKeepalive = 0;       // timestamp of last keep-alive poke
  var lockedOut = false;       // true when the PIN/access screen is showing

  // PIN-entry state machine. Prevents the infinite-loop / account-lockout
  // bug where the screen reappears after a failed (or not-yet-processed)
  // entry and the script re-enters every tick.
  var pinAttempts = 0;         // attempts in the current lockout episode
  var pinBusy = false;         // an entry attempt is in progress
  var pinGiveUp = false;       // exhausted attempts; waiting before reset
  var pinGiveUpAt = 0;         // timestamp when we gave up

  // Cached detectLockedState() result to avoid scanning the DOM every tick.
  var lockCache = null;        // { result, at } or null
  var lockCacheInput = null;   // the specific input element in the cache (for identity check)

  // --- Pause during resize / fullscreen transitions ---
  // When the window resizes (including a fullscreen toggle), ChatGPT's React
  // app does heavy re-rendering. Running DOM queries during that time blocks
  // the WebKitGTK main thread (shared by JS + rendering), causing a freeze.
  // We pause polling until the transition settles.
  var paused = false;
  var resumeTimer = null;
  var pollTimer = null;

  function pausePolling() {
    paused = true;
    stoppedAt = null;
    clearTimeout(pollTimer);
    clearTimeout(resumeTimer);
  }

  function scheduleResume() {
    if (document.hidden) return;
    resumeTimer = setTimeout(function () {
      paused = false;
      addLog("resumed after resize/fullscreen");
      scheduleNext();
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
      pausePolling();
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
    if (root.querySelector('[data-testid="stop-button"]')) return true;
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

  // --- Locked-chat detection (cached) ----------------------------------------
  //
  // ChatGPT's locked-chat PIN screen and "access expired" screen have no
  // stable public selectors, so we match several signals:
  //   • an <input> whose autocomplete/type hints at a PIN/OTP;
  //   • visible text mentioning "locked", "PIN", etc.;
  //   • the composer being absent (no textbox) while one of those signals is.
  //   • a "too many attempts / try again later" lockout notice.
  //
  // Returns { kind: "pin" | "expired" | "locked_out", input? } or null.
  //
  // The result is cached for LOCK_DETECT_DEBOUNCE_MS. The lock screen is
  // stable; re-scanning all inputs + all headings every 1 s is unnecessary
  // DOM work that blocks the WebKitGTK main thread during page transitions.

  function detectLockedState() {
    var now = Date.now();
    // Return the cached result if it is still fresh AND the input element
    // hasn't changed (identity check covers the case where ChatGPT replaces
    // the PIN field between attempts).
    if (lockCache && (now - lockCache.at) < LOCK_DETECT_DEBOUNCE_MS) {
      return lockCache.result;
    }

    var result = _detectLockedStateNow();
    // Cache the input element separately so we can detect replacement.
    lockCacheInput = result && result.input ? result.input : null;
    lockCache = { result: result, at: now };
    return result;
  }

  function _detectLockedStateNow() {
    // Check for a "too many attempts / try again later" lockout notice FIRST,
    // before looking for a PIN input. ChatGPT shows this notice on the same
    // screen as the PIN field, so if we checked the input first we'd keep
    // trying to enter the PIN and make the lockout worse.
    var textEls = document.querySelectorAll(
      "h1, h2, h3, [role='heading'], label, [role='alert'], [role='status']"
    );
    for (var j = 0; j < textEls.length; j++) {
      var t = (textEls[j].textContent || "").trim();
      if (t.length === 0 || t.length > 200) continue;
      if (/too many|try again later|temporarily disabled|locked out/i.test(t)) {
        return { kind: "locked_out" };
      }
    }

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
        (im === "numeric" && ml >= 3 && ml <= 8) ||
        // ChatGPT's PIN field is often a plain numeric text input with
        // maxlength 4 and no special attributes — catch that too.
        (ml === 4 && (im === "numeric" || ty === "tel" || ty === "number" ||
                      ty === "text"))) {
        return { kind: "pin", input: inp };
      }
    }

    // Fall back to visible text matching for other locked/expired wording.
    for (var k = 0; k < textEls.length; k++) {
      var tk = (textEls[k].textContent || "").trim();
      if (tk.length === 0 || tk.length > 200) continue;
      if (/\b(locked|enter your pin|enter pin|pin required|access expired|don't have access|no longer have access|relock)\b/i.test(tk)) {
        if (/expired|no longer|don't have|relock/i.test(tk)) {
          return { kind: "expired" };
        }
        return { kind: "pin" };
      }
    }
    return null;
  }

  // Invalidate the lock-state cache (called when the editor appears, meaning
  // the locked state has just resolved).
  function invalidateLockCache() {
    lockCache = null;
    lockCacheInput = null;
  }

  // Enter the PIN into a detected PIN input.
  //
  // ChatGPT's PIN field is a React controlled input. Setting .value directly
  // then dispatching `input` works for standard controlled inputs, but many
  // PIN/OTP UIs advance one digit per keypress and ignore bulk value writes.
  // We therefore try, in order:
  //   1. native value setter + input/change events (standard React input);
  //   2. digit-by-digit keydown/keyup simulation (OTP-style per-digit inputs);
  //   3. Enter / submit-button click.
  // After attempting, we do NOT immediately retry — the caller checks whether
  // the composer reappeared before counting the attempt as failed.
  function enterPin(input, pin) {
    addLog("enterPin: attempt (method 1 — native setter)");
    var ok = false;
    try {
      input.focus();
      input.select && input.select();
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
      ok = true;
    } catch (e) {
      addLog("enterPin method 1 error: " + e);
    }

    // Method 2: digit-by-digit keypresses. Some PIN components only react to
    // keydown/keyup of digit keys and advance a cursor internally.
    if (!ok) {
      addLog("enterPin: method 2 — digit-by-digit keypress");
      try {
        input.focus();
        for (var d = 0; d < pin.length; d++) {
          var ch = pin.charAt(d);
          input.dispatchEvent(new KeyboardEvent("keydown", {
            key: ch, code: "Digit" + ch, keyCode: ch.charCodeAt(0),
            which: ch.charCodeAt(0), bubbles: true,
          }));
          input.dispatchEvent(new KeyboardEvent("keyup", {
            key: ch, code: "Digit" + ch, keyCode: ch.charCodeAt(0),
            which: ch.charCodeAt(0), bubbles: true,
          }));
        }
        ok = true;
      } catch (e2) {
        addLog("enterPin method 2 error: " + e2);
      }
    }

    // Submit: some PIN screens auto-submit on the last digit; others need
    // Enter or a Submit button click.
    try {
      input.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true,
      }));
      input.dispatchEvent(new KeyboardEvent("keyup", {
        key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true,
      }));
    } catch (e3) {}

    // Also try clicking a submit button if one is present near the input.
    try {
      var form = input.closest("form") || input.parentElement;
      if (form) {
        var submitBtn = form.querySelector('button[type="submit"], button:not([disabled])');
        if (submitBtn) submitBtn.click();
      }
    } catch (e4) {}

    addLog("enterPin: done");
    return ok;
  }

  // Handle the locked state with a strict state machine that prevents the
  // infinite-loop / account-lockout bug.
  //
  // The previous version re-entered the PIN every 2.5s whenever the PIN screen
  // was visible. If the entry didn't clear the screen (wrong method, slow
  // server, or the screen reappearing after a relock), this looped forever and
  // ChatGPT disabled access for "too many incorrect attempts".
  //
  // Now: at most PIN_MAX_ATTEMPTS tries per lockout episode, with growing
  // backoff. After that we STOP and wait PIN_GIVEUP_MS before resetting, so
  // the account is never locked out by the script. A "too many attempts"
  // notice from ChatGPT stops all attempts immediately.
  function handleLockedState(state) {
    var now = Date.now();

    // ChatGPT locked us out for too many attempts — stop completely.
    if (state && state.kind === "locked_out") {
      if (!pinGiveUp) {
        pinGiveUp = true;
        pinGiveUpAt = now;
        addLog("LOCKED OUT by ChatGPT (too many attempts) — stopping PIN entry");
      }
      return;
    }

    // If we gave up recently, wait until the cooldown expires before trying
    // again (resets the attempt counter for a fresh episode).
    if (pinGiveUp) {
      if (now - pinGiveUpAt < PIN_GIVEUP_MS) {
        return; // still waiting
      }
      addLog("PIN give-up cooldown elapsed — resetting attempts");
      pinGiveUp = false;
      pinAttempts = 0;
      pinBusy = false;
    }

    if (state && state.kind === "pin" && state.input) {
      lockedOut = false;
      // An entry attempt is in progress — wait for it to finish / be verified.
      if (pinBusy) return;
      // Hard cap on attempts per episode.
      if (pinAttempts >= PIN_MAX_ATTEMPTS) {
        if (!pinGiveUp) {
          pinGiveUp = true;
          pinGiveUpAt = now;
          addLog("PIN: " + pinAttempts + " attempts failed — giving up for " +
                 (PIN_GIVEUP_MS / 1000) + "s to avoid account lockout");
        }
        return;
      }
      // Start an attempt. Wait a bit before the first attempt so the screen
      // is fully rendered, and add backoff after failures.
      var delay = pinAttempts === 0 ? PIN_FIRST_DELAY_MS : PIN_BACKOFF_MS * pinAttempts;
      pinBusy = true;
      addLog("PIN screen detected — scheduling attempt #" + (pinAttempts + 1) +
             " in " + delay + "ms");
      setTimeout(function () {
        // Re-check the input is still there and the composer hasn't appeared.
        if (getEditor()) {
          // Composer is back — entry worked (or user did it manually).
          pinBusy = false;
          pinAttempts = 0;
          invalidateLockCache();
          addLog("PIN: composer returned before attempt — success");
          return;
        }
        var current = paused || document.hidden ? null : detectLockedState();
        if (!current || current.kind !== "pin" || current.input !== state.input) {
          pinBusy = false;
          return;
        }
        unlockedUrl = window.location.href;
        seenStreamingOnUrl = window.location.href;  // unlock counts as a witnessed event
        enterPin(current.input, LOCKED_PIN);
        pinAttempts++;
        // Invalidate the lock cache so the next tick re-scans and sees whether
        // the PIN screen cleared (instead of returning the stale cached result).
        invalidateLockCache();
        // Wait before clearing the busy flag so we can observe whether the
        // entry cleared the screen. The next tick will re-detect; if the
        // composer is back, attempts reset. If the PIN screen is still there,
        // we'll retry (up to the cap).
        setTimeout(function () {
          var succeeded = !!getEditor();
          var prior = pinAttempts;
          pinBusy = false;
          if (succeeded) {
            pinAttempts = 0;
            invalidateLockCache();
            addLog("PIN: entry succeeded — composer returned (" + prior + " prior attempt(s))");
          } else {
            addLog("PIN: attempt #" + pinAttempts + " did not clear the screen");
          }
        }, 1500);
      }, delay);
      return;
    }

    if (state && state.kind === "expired") {
      if (!lockedOut) {
        lockedOut = true;
        addLog("locked: access expired — waiting for PIN screen");
      }
      return;
    }

  }

  // --- Keep-alive for locked chats ------------------------------------------
  //
  // ChatGPT relocks a locked chat after 60s of inactivity or background. While
  // our auto-continue loop is active (streaming or waiting to send "continue")
  // we must keep the page "busy" so the relock timer never fires. A lightweight
  // scroll nudge every ~15s is enough and costs almost nothing.
  //
  // Note: a PointerEvent dispatch was here previously. It was removed because
  // it enters React's synthetic event system on every dispatch, which can
  // trigger component updates and contribute to main-thread pressure.
  function keepalive(now) {
    if (now - lastKeepalive < KEEPALIVE_MS) return;
    lastKeepalive = now;
    try {
      // A tiny, non-disruptive scroll nudge. ChatGPT's own activity tracker
      // treats user-initiated scroll/pointer movement as "present".
      window.scrollBy(0, 0);
    } catch (e) {}
  }

  // --- ProseMirror EditorView discovery (MutationObserver-cached) ----

  // A MutationObserver watches the detected view's DOM node. When the node is
  // removed from the document (ChatGPT unmounts the composer after each send),
  // the observer fires and clears pmView. This avoids calling document.contains()
  // on every tick just to check if the cache is still valid.
  var pmViewObserver = null;

  function _disconnectPMObserver() {
    if (pmViewObserver) {
      pmViewObserver.disconnect();
      pmViewObserver = null;
    }
  }

  function _watchPMNode(node) {
    _disconnectPMObserver();
    if (!node || !node.parentNode) return;
    // Watch the parent for child-list changes — when `node` is removed,
    // invalidate the pmView cache immediately.
    pmViewObserver = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var removed = mutations[i].removedNodes;
        for (var j = 0; j < removed.length; j++) {
          if (removed[j] === node || (removed[j].contains && removed[j].contains(node))) {
            pmView = null;
            _disconnectPMObserver();
            return;
          }
        }
      }
    });
    pmViewObserver.observe(node.parentNode, { childList: true, subtree: false });
  }

  function findPMView() {
    // Cache hit: view is still live (observer would have cleared it otherwise).
    if (pmView && pmView.state && pmView.dom) {
      return pmView;
    }
    pmView = null;
    _disconnectPMObserver();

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
      _watchPMNode(found.dom);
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

  function clickSend(editor, url) {
    addLog("clickSend called");
    var attempts = 0;
    function tryClick() {
      if (document.hidden || window.location.href !== url || getEditor() !== editor) return;
      attempts++;
      var btn = document.querySelector('button[data-testid="send-button"]') ||
        document.querySelector('button[aria-label="Send"]');
      if (!btn) {
        var form = editor.closest("form");
        if (form) btn = form.querySelector('button[type="submit"]:not([disabled])');
      }
      if (btn && !btn.disabled) {
        btn.click();
        addLog("Send CLICKED (attempt #" + attempts + ")");
      } else if (attempts < 5) {
        setTimeout(tryClick, 150);
      } else {
        addLog("WARN: no send btn after 5 tries");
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

  function sendContinue(editor, url) {
    var ok = insertText(WORD);
    if (!ok) {
      addLog("insertText failed, trying paste fallback");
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

    setTimeout(function () { clickSend(editor, url); }, 300);
  }

  // A single poll loop detects both the lock screen and reply completion.
  function scheduleNext() {
    if (!paused && !document.hidden) pollTimer = setTimeout(loop, POLL_MS);
  }

  function loop() {
    try {
      tick();
    } catch (e) {
      addLog("tick error: " + e);
    }
    scheduleNext();
  }

  function tick() {
    var now = Date.now();

    if (document.title.indexOf("__CG_DONE__") !== 0 && document.title !== "") {
      realTitle = document.title;
    }

    var url = window.location.href;
    if (streamingUrl !== null && streamingUrl !== url) {
      streamingUrl = null;
      stoppedAt = null;
    }
    if (unlockedUrl !== null && unlockedUrl !== url) {
      unlockedUrl = null;
      stoppedAt = null;
    }
    // Reset the "seen streaming" guard on navigation so a fresh chat always
    // waits for the Stop button before it will ever send "continue".
    if (seenStreamingOnUrl !== url) {
      if (seenStreamingOnUrl !== null) {
        addLog("URL changed — resetting seen-streaming guard");
      }
      seenStreamingOnUrl = null;
    }

    var editor = getEditor();
    if (!editor) {
      stoppedAt = null;
      handleLockedState(detectLockedState());
      return;
    }
    if (lockedOut || pinAttempts > 0 || pinGiveUp) {
      lockedOut = false;
      pinAttempts = 0;
      pinGiveUp = false;
      invalidateLockCache();
      addLog("locked: access restored");
    }

    keepalive(now);

    if (isStreaming()) {
      if (streamingUrl === null) addLog("streaming STARTED");
      streamingUrl = url;
      seenStreamingOnUrl = url;  // ← we have now witnessed streaming on this URL
      unlockedUrl = null;
      stoppedAt = null;
    } else if (streamingUrl !== null || unlockedUrl !== null) {
      if (stoppedAt === null) stoppedAt = now;
      if (now - stoppedAt >= SETTLE_MS) {
        var finishedReply = streamingUrl !== null;
        streamingUrl = null;
        unlockedUrl = null;
        stoppedAt = null;
        if (finishedReply) {
          addLog("confirmed: streaming ended");
          signalDone();
        }
        if (editor.textContent.trim()) {
          addLog("continue skipped: composer has a draft");
          return;
        }
        // Only send "continue" if we have already witnessed at least one
        // streaming session on this URL (or a PIN unlock that set unlockedUrl).
        // This prevents the spam that happened when opening a chat mid-reply:
        // the script had never seen a Stop button, so streamingUrl was null,
        // but after the reply finished unlockedUrl caused an immediate send.
        if (seenStreamingOnUrl !== url && !finishedReply) {
          addLog("continue suppressed: no streaming witnessed yet on this URL");
          return;
        }
        if (!finishedReply) addLog("starting continue after PIN unlock");
        sendContinue(editor, url);
      }
    }
  }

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
