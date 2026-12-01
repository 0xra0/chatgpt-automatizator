// custom.js — ChatGPT reply-completion detector for chatgpt-automatizator.
//
// Injected into the ChatGPT webview by Pake. It watches the composer for the
// "stop generating" control. When a reply that was streaming finishes (the
// stop control disappears), it flips document.title to a sentinel
// "__CG_DONE__<count>" so the external Rust daemon (chatgpt-continue) can
// detect completion and type "continue".
//
// The sentinel is reset back to the real conversation title shortly after, so
// the title stays usable. The daemon only acts on the rising edge of the
// sentinel (a new count it has not seen), so resets never double-trigger.
//
// Design notes:
//  * ChatGPT's 2026 composer is form[data-chatgpt-composer] with a ProseMirror
//    div[role=textbox]. While streaming, the send/stop slot shows a stop button
//    whose aria-label is "Stop" (localized: 停止, Durdur, …) and/or
//    data-testid="stop-button". When idle it becomes a send button
//    (aria-label "Send" / localized).
//  * We never send anything ourselves; we only signal. The daemon does the
//    typing so the page never sees synthetic JS events it might reject.
(function () {
  if (window.__CG_AUTOMATOR__) return;
  window.__CG_AUTOMATOR__ = true;

  var SENTINEL = "__CG_DONE__";
  var RESET_MS = 4000; // how long the sentinel stays on the title before reset
  var POLL_MS = 600; // detection poll interval
  var SETTLE_MS = 1200; // grace after stop disappears before signalling (debounce)

  var generating = false;
  var pendingTimer = null;
  var resetTimer = null;
  var doneCount = 0;
  var realTitle = document.title || "";

  // Restore the real title. We keep a snapshot because ChatGPT rewrites the
  // title itself (conversation name); once we set the sentinel we suppress our
  // own resets if the page has since set a new real title we want to keep.
  function restoreTitle() {
    if (document.title.indexOf(SENTINEL) === 0) {
      document.title = realTitle || "ChatGPT";
    }
  }

  // Remember the latest non-sentinel title so we can restore to something sane.
  function rememberRealTitle() {
    if (document.title.indexOf(SENTINEL) !== 0 && document.title !== "") {
      realTitle = document.title;
    }
  }

  // Is ChatGPT currently streaming a reply? True when a stop control is present
  // in the composer area. We match by data-testid first (stable when present),
  // then by aria-label prefixes across locales.
  function isStreaming() {
    var root =
      document.querySelector("form[data-chatgpt-composer]") ||
      document.querySelector("main") ||
      document;

    // Fast path: the historical test id.
    if (root.querySelector('[data-testid="stop-button"]')) return true;

    // Localized stop labels. ChatGPT uses aria-label like "Stop",
    // "停止", "Durdur", "停止生成", "Stop streaming" …
    var buttons = root.querySelectorAll("button[aria-label]");
    for (var i = 0; i < buttons.length; i++) {
      var label = (buttons[i].getAttribute("aria-label") || "")
        .trim()
        .toLowerCase();
      if (!label) continue;
      // "stop" in many locales; avoid matching "stop voice" etc. by requiring
      // the label to START with a stop word.
      if (
        label.indexOf("stop") === 0 || // en
        label.indexOf("停止") === 0 || // ja/zh
        label.indexOf("durdur") === 0 || // tr
        label.indexOf("arrêter") === 0 || // fr
        label.indexOf("detener") === 0 || // es
        label.indexOf("parar") === 0 || // pt
        label.indexOf("stopp") === 0 // de/sv/no
      ) {
        // During streaming the stop button is a type=button in the composer
        // slot; the send button is type=submit / aria-label "Send". Reject
        // anything that looks like a send control.
        if (/^send|发送|gönder|envoyer|enviar|senden/i.test(label)) continue;
        return true;
      }
    }
    return false;
  }

  function signalDone() {
    doneCount++;
    rememberRealTitle();
    document.title = SENTINEL + doneCount;
    // Hyprland propagates document.title to the window title via Pake's
    // on_document_title_changed. Reset after a beat so the title is usable.
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(restoreTitle, RESET_MS);
  }

  function tick() {
    try {
      rememberRealTitle();
      var now = isStreaming();
      if (now && !generating) {
        // A reply started.
        generating = true;
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          pendingTimer = null;
        }
      } else if (!now && generating) {
        // The stop button just disappeared — a reply likely finished. Debounce
        // briefly so a transient DOM reshuffle mid-stream does not fire a false
        // completion.
        if (!pendingTimer) {
          pendingTimer = setTimeout(function () {
            pendingTimer = null;
            // Re-check: still not streaming after the settle window?
            if (generating && !isStreaming()) {
              generating = false;
              signalDone();
            }
          }, SETTLE_MS);
        }
      }
    } catch (e) {
      // Never let the poll loop die; the daemon is useless without it.
      // eslint-disable-next-line no-console
      if (window.console && console.warn) console.warn("[cg-automator]", e);
    }
  }

  // Start once the page has a body. ChatGPT is a SPA, so we just poll forever.
  function start() {
    setInterval(tick, POLL_MS);
    // Also react to title mutations so our realTitle snapshot stays fresh even
    // when ChatGPT renames the conversation right after a reply.
    if (typeof MutationObserver !== "undefined") {
      try {
        var obs = new MutationObserver(function () {
          rememberRealTitle();
        });
        obs.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["title"],
        });
      } catch (e) {
        /* ignore */
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
