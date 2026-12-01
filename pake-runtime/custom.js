// custom.js — ChatGPT auto-continue via direct DOM manipulation.
//
// Injected into the ChatGPT webview by Pake. It watches the composer for the
// "stop generating" button. When a reply that was streaming finishes (the stop
// button disappears), it:
//   1. Types "continue" into the ProseMirror composer editor
//   2. Clicks the Send button
//   3. Sets document.title to "__CG_DONE__<count>" as a signal (for logging)
//
// All typing/submission happens in JS because Hyprland's send_shortcut cannot
// reliably trigger form submission in ProseMirror (Enter is intercepted as a
// newline, not a submit). By doing it in-page we avoid that entirely.
//
// Detection notes:
//   * ChatGPT's composer is form[data-chatgpt-composer] with a ProseMirror
//     div[role=textbox]. While streaming, the send button becomes a stop button
//     with aria-label "Stop". When idle it's aria-label "Send" (type=submit).
//   * We skip the first completion after page load (already-finished convo).
//   * We debounce so a transient DOM reshuffle mid-stream doesn't false-fire.
(function () {
  if (window.__CG_AUTOMATOR__) return;
  window.__CG_AUTOMATOR__ = true;

  var WORD = "continue"; // the text to send after each reply
  var RESET_MS = 4000; // how long the sentinel stays on the title
  var POLL_MS = 600; // detection poll interval
  var SETTLE_MS = 1000; // grace after stop disappears before acting (debounce)
  var SKIP_FIRST = false; // don't skip: only fires when stop button was actually seen

  var generating = false;
  var pendingTimer = null;
  var resetTimer = null;
  var doneCount = 0;
  var skipNext = SKIP_FIRST;
  var realTitle = document.title || "";

  function restoreTitle() {
    if (document.title.indexOf("__CG_DONE__") === 0) {
      document.title = realTitle || "ChatGPT";
    }
  }

  function rememberRealTitle() {
    if (
      document.title.indexOf("__CG_DONE__") !== 0 &&
      document.title !== ""
    ) {
      realTitle = document.title;
    }
  }

  // Is ChatGPT currently streaming a reply? True when a stop button is present.
  function isStreaming() {
    var root =
      document.querySelector("form[data-chatgpt-composer]") ||
      document.querySelector("main") ||
      document;

    // Match by aria-label "Stop" across locales.
    var buttons = root.querySelectorAll("button[aria-label]");
    for (var i = 0; i < buttons.length; i++) {
      var label = (buttons[i].getAttribute("aria-label") || "")
        .trim()
        .toLowerCase();
      if (!label) continue;
      if (
        label.indexOf("stop") === 0 || // en
        label.indexOf("停止") === 0 || // ja/zh
        label.indexOf("durdur") === 0 || // tr
        label.indexOf("arrêter") === 0 || // fr
        label.indexOf("detener") === 0 || // es
        label.indexOf("parar") === 0 || // pt
        label.indexOf("stopp") === 0 // de/sv/no
      ) {
        // Reject send-like labels just in case.
        if (/^send|发送|gönder|envoyer|enviar|senden/i.test(label)) continue;
        return true;
      }
    }
    return false;
  }

  // Type text into the ProseMirror composer and submit.
  function typeAndSend(text) {
    var editor = document.querySelector(
      'div[role="textbox"][contenteditable="true"]'
    ) || document.querySelector("div[role=textbox]") || document.querySelector("textarea");
    if (!editor) {
      console.warn("[cg-automator] no composer editor found");
      return false;
    }

    // Focus the editor.
    editor.focus();

    // For ProseMirror contenteditable: set text via document.execCommand
    // (most reliable across webview versions). Clear existing content first.
    try {
      // Select all and delete to clear any existing draft.
      var sel = window.getSelection();
      var range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("delete", false);
      // Insert the text.
      document.execCommand("insertText", false, text);
    } catch (e) {
      // Fallback: set textContent and dispatch input event.
      editor.textContent = text;
      editor.dispatchEvent(
        new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" })
      );
    }

    // Small delay to let React/ProseMirror process the input, then click Send.
    setTimeout(function () {
      var sendBtn = document.querySelector(
        'button[type="submit"][aria-label="Send"]'
      ) || document.querySelector('button[aria-label="Send"]');
      if (sendBtn && !sendBtn.disabled) {
        sendBtn.click();
      } else {
        // Fallback: try pressing Enter via keyboard event on the editor.
        editor.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
          })
        );
        console.warn("[cg-automator] no send button, tried Enter keydown");
      }
    }, 200);

    return true;
  }

  function signalDone() {
    doneCount++;
    rememberRealTitle();
    document.title = "__CG_DONE__" + doneCount;
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(restoreTitle, RESET_MS);
  }

  function onReplyComplete() {
    if (skipNext) {
      skipNext = false;
      console.log("[cg-automator] skipping first completion (page load)");
      signalDone();
      return;
    }
    console.log("[cg-automator] reply complete, sending: " + WORD);
    typeAndSend(WORD);
    signalDone();
  }

  function tick() {
    try {
      rememberRealTitle();
      var now = isStreaming();
      if (now && !generating) {
        generating = true;
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          pendingTimer = null;
        }
      } else if (!now && generating) {
        if (!pendingTimer) {
          pendingTimer = setTimeout(function () {
            pendingTimer = null;
            if (generating && !isStreaming()) {
              generating = false;
              onReplyComplete();
            }
          }, SETTLE_MS);
        }
      }
    } catch (e) {
      if (window.console && console.warn) console.warn("[cg-automator]", e);
    }
  }

  function start() {
    setInterval(tick, POLL_MS);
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
      } catch (e) {}
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
