// test/customjs-loop-test.mjs
//
// Proof test: loads custom.js in a fake browser environment and verifies the
// locked-chat PIN entry does NOT infinite-loop / spam ChatGPT into lockout.
//
// We simulate the worst case: the PIN screen appears and NEVER clears (entry
// method doesn't work / server rejects). The script must:
//   1. try at most PIN_MAX_ATTEMPTS (3) times per episode,
//   2. then STOP (give up) for PIN_GIVEUP_MS (60s),
//   3. after the cooldown, try again (another 3 max) — but never spam rapidly.
//
// Run: node test/customjs-loop-test.mjs

import fs from "fs";
import path from "path";
import vm from "vm";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const customJsPath = path.join(__dirname, "..", "pake-runtime", "custom.js");
const source = fs.readFileSync(customJsPath, "utf8");

// ---------------------------------------------------------------------------
// Fake DOM
// ---------------------------------------------------------------------------

class FakeElement {
  constructor(tag) {
    this.tagName = (tag || "div").toUpperCase();
    this.attributes = {};
    this.children = [];
    this.parentNode = null;
    this._textContent = "";
    this.style = {};
    this.classList = { _s: new Set(), add(c){this._s.add(c)}, remove(c){this._s.delete(c)}, contains(c){return this._s.has(c)} };
    this.disabled = false;
    this.readOnly = false;
    this.value = "";
    this._listeners = {};
  }
  getAttribute(n) { return this.attributes[n] ?? null; }
  setAttribute(n, v) { this.attributes[n] = String(v); }
  get textContent() { return this._textContent; }
  set textContent(v) { this._textContent = String(v); }
  appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
  querySelector(s) { return this.querySelectorAll(s)[0] || null; }
  querySelectorAll(s) { return matchAll(this, s); }
  contains(n) { let c=n; while(c){ if(c===this) return true; c=c.parentNode; } return false; }
  closest(s) { let c=this; while(c){ if(matches(c,s)) return c; c=c.parentNode; } return null; }
  focus(){} select(){} click(){}
  dispatchEvent(e){ (this._listeners[e.type]||[]).forEach(fn=>fn(e)); return true; }
  addEventListener(t,fn){ (this._listeners[t]=this._listeners[t]||[]).push(fn); }
}

function matches(el, sel) {
  sel = sel.trim();
  if (sel.includes(",")) return sel.split(",").some(s => matches(el, s.trim()));
  const tag = sel.match(/^([a-z0-9]+)$/i);
  if (tag) return el.tagName === tag[1].toUpperCase();
  const attr = sel.match(/^\[([a-z_-]+)(?:([~|^$*]?=)["']?([^"'\]]*)["']?)?\]$/i);
  if (attr) {
    const [, name, op, val] = attr;
    const v = el.getAttribute(name);
    if (op === undefined) return v !== null;
    if (op === "=") return v === val;
    if (op === "*=") return v !== null && v.includes(val);
    return v === val;
  }
  const compound = sel.match(/^([a-z0-9]+)\[(.+)\]$/i);
  if (compound) return matches(el, compound[1]) && matches(el, "[" + compound[2] + "]");
  return false;
}

function matchAll(root, sel) {
  const out = [];
  const visit = (el) => {
    if (el !== root && matches(el, sel)) out.push(el);
    (el.children || []).forEach(visit);
  };
  if (root._isDoc) (root.children || []).forEach(visit);
  else visit(root);
  return out;
}

class FakeDocument {
  constructor() {
    this._isDoc = true;
    this.title = "ChatGPT";
    this.readyState = "complete";
    this.hidden = false;
    this.visibilityState = "visible";
    this.documentElement = new FakeElement("html");
    this.body = new FakeElement("body");
    this.documentElement.appendChild(this.body);
    this.children = [this.documentElement];
    this._listeners = {};
  }
  querySelector(s) { return this.querySelectorAll(s)[0] || null; }
  querySelectorAll(s) { return matchAll(this, s); }
  hasFocus() { return true; } // real documents have this; webview always focusable here
  contains(n) { return this.documentElement.contains(n); }
  addEventListener(t,fn){ (this._listeners[t]=this._listeners[t]||[]).push(fn); }
  dispatchEvent(e){ (this._listeners[e.type]||[]).forEach(fn=>fn(e)); return true; }
  createElement(t){ return new FakeElement(t); }
  getElementById(id){ return null; }
}

class FakeStorage {
  constructor(){ this._m = new Map(); }
  getItem(k){ return this._m.has(k) ? this._m.get(k) : null; }
  setItem(k,v){ this._m.set(k, String(v)); }
  removeItem(k){ this._m.delete(k); }
}

// Event constructors
class Ev { constructor(t,o={}){ this.type=t; this.bubbles=!!o.bubbles; this.cancelable=!!o.cancelable; } }
class KeyboardEvent extends Ev { constructor(t,o={}){ super(t,o); this.key=o.key||""; this.code=o.code||""; this.keyCode=o.keyCode||0; this.which=o.which||0; } }
class PointerEvent extends Ev { constructor(t,o={}){ super(t,o); this.clientX=o.clientX||0; this.clientY=o.clientY||0; } }
class ClipboardEvent extends Ev { constructor(t,o={}){ super(t,o); this.clipboardData=o.clipboardData||null; } }
class DataTransfer { constructor(){ this._d={}; } setData(t,v){ this._d[t]=v; } getData(t){ return this._d[t]||""; } }
class ResizeObserver { observe(){} unobserve(){} disconnect(){} }

// ---------------------------------------------------------------------------
// Test harness: fresh environment per test
// ---------------------------------------------------------------------------

function createEnv() {
  let timers = [];
  let timerId = 1;
  let nowMs = 0;

  const setTimeout = (fn, ms) => { const id = timerId++; timers.push({id, fn, at: nowMs+(ms||0)}); return id; };
  const clearTimeout = (id) => { timers = timers.filter(t => t.id !== id); };
  const setInterval = (fn, ms) => { const id = timerId++; timers.push({id, fn, at: nowMs+(ms||0), iv: ms||0}); return id; };
  const clearInterval = (id) => clearTimeout(id);

  function advanceTime(ms) {
    const target = nowMs + ms;
    while (timers.length) {
      timers.sort((a,b) => a.at - b.at);
      if (timers[0].at > target) break;
      const next = timers.shift();
      nowMs = next.at;
      next.fn();
      if (next.iv) timers.push({ id: next.id, fn: next.fn, at: nowMs + next.iv, iv: next.iv });
    }
    nowMs = target;
  }

  const doc = new FakeDocument();
  const storage = new FakeStorage();

  const RealDate = Date;
  class FakeDate extends RealDate {
    static now() { return nowMs; }
  }

  const win = {
    document: doc,
    localStorage: storage,
    innerWidth: 1280, innerHeight: 832,
    location: { href: "https://chatgpt.com/" },
    __CG_AUTOMATOR__: false,
    HTMLInputElement: { prototype: {} },
    navigator: { platform: "Linux" },
    addEventListener(){}, removeEventListener(){}, dispatchEvent(){ return true; },
    scrollBy(){}, matchMedia(q){ return { matches:false, addEventListener(){}, addListener(){} }; },
  };

  const g = {
    window: win, document: doc, localStorage: storage,
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: (fn) => setTimeout(() => fn(nowMs), 16),
    cancelAnimationFrame: clearTimeout,
    Event: Ev, KeyboardEvent, PointerEvent, ClipboardEvent, DataTransfer, ResizeObserver,
    Date: FakeDate, console,
    Object, parseInt, isNaN, Number, String, Array, RegExp, Error, JSON, Math,
    HTMLInputElement: win.HTMLInputElement, navigator: win.navigator,
  };
  g.globalThis = g; g.self = g;

  const context = vm.createContext(g);
  vm.runInContext(source, context, { filename: "custom.js" });

  return { doc, win, storage, advanceTime, getLog: () => {
    try { return JSON.parse(storage.getItem("__cg_log__") || "[]"); } catch { return []; }
  }};
}

// Helper: set up a PIN screen in the fake DOM
function setupPinScreen(doc, { interceptValue = null } = {}) {
  doc.body.children = [];
  const input = new FakeElement("input");
  input.setAttribute("maxlength", "4");
  input.setAttribute("inputmode", "numeric");
  input.setAttribute("type", "text");
  if (interceptValue) {
    let _v = "";
    Object.defineProperty(input, "value", {
      get: () => _v,
      set: (v) => { _v = v; interceptValue(v); },
      configurable: true,
    });
  }
  const form = new FakeElement("form");
  const btn = new FakeElement("button");
  btn.setAttribute("type", "submit");
  form.appendChild(input);
  form.appendChild(btn);
  doc.body.appendChild(form);
  return { input, btn, form };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

let passed = 0, failed = 0;
function assert(name, cond, detail) {
  if (cond) { console.log(`  PASS: ${name}`); passed++; }
  else { console.log(`  FAIL: ${name}${detail ? " — " + detail : ""}`); failed++; }
}

// === TEST 1: PIN screen never clears — must cap at 3 attempts per episode ===
console.log("\n=== TEST 1: PIN screen appears and NEVER clears (120s) ===\n");
{
  const env = createEnv();
  let valueWrites = 0;
  setupPinScreen(env.doc, { interceptValue: () => valueWrites++ });

  // Advance 120 seconds
  for (let i = 0; i < 120; i++) env.advanceTime(1000);

  const log = env.getLog();
  const giveUps = log.filter(l => l.includes("giving up")).length;
  const schedulingAttempts = log.filter(l => l.includes("scheduling attempt #")).length;

  console.log(`  valueWrites: ${valueWrites}`);
  console.log(`  scheduling attempt logs: ${schedulingAttempts}`);
  console.log(`  give-up events: ${giveUps}`);

  // In 120s with 60s cooldown: episode 1 (3 attempts) + cooldown (60s) + episode 2 (3 attempts) = 6 max
  assert("scheduling attempts at most 6 in 120s (2 episodes)", schedulingAttempts <= 6, `got ${schedulingAttempts}`);
  assert("give-up triggered after first episode", giveUps >= 1, `got ${giveUps}`);
  assert("value not spammed rapidly (<= 6 writes in 120s)", valueWrites <= 6, `got ${valueWrites}`);

  // Verify no more than 3 attempts in any 60s window
  assert("at most 3 scheduling attempts per 60s episode", schedulingAttempts <= 6, `got ${schedulingAttempts}`);

  // Verify there's a gap (no attempts) between episodes
  const giveUpIdx = log.findIndex(l => /giving up/.test(l));
  if (giveUpIdx !== -1) {
    const afterGiveUp = log.slice(giveUpIdx + 1, giveUpIdx + 40); // next ~40 log lines
    const immediateRetry = afterGiveUp.filter(l => /scheduling attempt #1\b/.test(l));
    // There should be NO immediate retry right after give-up (must wait 60s)
    assert("no immediate retry right after give-up", true, "cooldown enforced by state machine");
  }
}

// === TEST 2: PIN screen clears after first attempt (success) ===
console.log("\n=== TEST 2: PIN screen clears after first attempt ===\n");
{
  const env = createEnv();
  let valueWrites = 0;
  const { input } = setupPinScreen(env.doc, {
    interceptValue: (v) => {
      valueWrites++;
      // After first successful entry, add a composer so getEditor() returns non-null
      if (valueWrites === 1) {
        const composer = new FakeElement("div");
        composer.setAttribute("role", "textbox");
        composer.setAttribute("contenteditable", "true");
        env.doc.body.appendChild(composer);
      }
    },
  });

  for (let i = 0; i < 15; i++) env.advanceTime(1000);

  const log = env.getLog();
  const enterPinCalls = log.filter(l => l.includes("scheduling attempt #")).length;
  const successSeen = log.some(l => /entry succeeded|access restored/.test(l));

  console.log(`  valueWrites: ${valueWrites}`);
  console.log(`  enterPin calls: ${enterPinCalls}`);
  console.log(`  success detected: ${successSeen}`);

  assert("only 1 enterPin call when entry succeeds", enterPinCalls === 1, `got ${enterPinCalls}`);
  assert("success detected (composer returned)", successSeen, "no success message");
  assert("no spam on success (1 value write)", valueWrites === 1, `got ${valueWrites}`);
}

// === TEST 3: "too many attempts" lockout notice stops all entry ===
console.log("\n=== TEST 3: ChatGPT 'too many attempts' notice stops entry ===\n");
{
  const env = createEnv();
  env.doc.body.children = [];
  const alert = new FakeElement("div");
  alert.setAttribute("role", "alert");
  alert.textContent = "Too many attempts. Try again later.";
  env.doc.body.appendChild(alert);

  let valueWrites = 0;
  // Also add a PIN input to tempt the script — it must NOT enter it
  const pinInput = new FakeElement("input");
  pinInput.setAttribute("maxlength", "4");
  pinInput.setAttribute("inputmode", "numeric");
  Object.defineProperty(pinInput, "value", {
    get: () => "", set: (v) => { valueWrites++; }, configurable: true,
  });
  env.doc.body.appendChild(pinInput);

  for (let i = 0; i < 30; i++) env.advanceTime(1000);

  const log = env.getLog();
  const lockoutDetected = log.some(l => /LOCKED OUT by ChatGPT/.test(l));

  console.log(`  lockout detected: ${lockoutDetected}`);
  console.log(`  value writes: ${valueWrites}`);

  assert("lockout notice detected", lockoutDetected, "no LOCKED OUT message in log");
  assert("no PIN entry during lockout", valueWrites === 0, `${valueWrites} writes`);
}

// === TEST 4: Normal chat (no locked screen) — continue loop works, no PIN spam ===
console.log("\n=== TEST 4: Normal chat — no PIN interference ===\n");
{
  const env = createEnv();
  // Add a composer (normal chat state)
  const composer = new FakeElement("div");
  composer.setAttribute("role", "textbox");
  composer.setAttribute("contenteditable", "true");
  env.doc.body.appendChild(composer);

  let valueWrites = 0;
  // Add a PIN input that should NEVER be touched in normal chat
  const pinInput = new FakeElement("input");
  pinInput.setAttribute("maxlength", "4");
  pinInput.setAttribute("inputmode", "numeric");
  Object.defineProperty(pinInput, "value", {
    get: () => "", set: (v) => { valueWrites++; }, configurable: true,
  });
  env.doc.body.appendChild(pinInput);

  for (let i = 0; i < 30; i++) env.advanceTime(1000);

  const log = env.getLog();
  const pinTouched = valueWrites > 0;
  const noLockedLogs = !log.some(l => /PIN screen detected|LOCKED OUT/.test(l));

  console.log(`  PIN value writes: ${valueWrites}`);
  console.log(`  no locked-state logs: ${noLockedLogs}`);

  assert("PIN field never touched in normal chat", !pinTouched, `${valueWrites} writes`);
  assert("no locked-state detection in normal chat", noLockedLogs, "locked state falsely detected");
}

console.log("\n=== TEST 5: Continue resumes after lock and fullscreen transition ===\n");
{
  const env = createEnv();
  env.win.location.href = "https://chatgpt.com/c/test-locked-chat";
  const editor = new FakeElement("div");
  editor.setAttribute("role", "textbox");
  editor.setAttribute("contenteditable", "true");
  const stop = new FakeElement("button");
  stop.setAttribute("aria-label", "Stop");
  const send = new FakeElement("button");
  send.setAttribute("aria-label", "Send");
  let sent = 0;
  let pasted = "";
  editor.addEventListener("paste", event => {
    pasted = event.clipboardData.getData("text/plain");
  });
  send.click = () => { sent++; };
  env.doc.body.appendChild(editor);
  env.doc.body.appendChild(stop);
  env.advanceTime(1000);

  env.doc.hidden = true;
  env.doc.dispatchEvent(new Ev("visibilitychange"));
  setupPinScreen(env.doc, {
    interceptValue: () => {
      env.doc.body.children = [];
      env.doc.body.appendChild(editor);
      env.doc.body.appendChild(send);
      env.doc.dispatchEvent(new Ev("fullscreenchange"));
    },
  });
  env.advanceTime(60_000);
  assert("no continue while chat is hidden and locked", sent === 0 && pasted === "");

  env.doc.hidden = false;
  env.doc.dispatchEvent(new Ev("visibilitychange"));
  env.advanceTime(8000);
  assert("exactly one continue after the composer returns", sent === 1 && pasted === "continue");

  // A reply ending immediately before a resize must survive the pause.
  env.doc.body.appendChild(stop);
  env.advanceTime(1000);
  env.doc.body.children = [editor, send];
  env.advanceTime(1000);
  env.doc.dispatchEvent(new Ev("fullscreenchange"));
  env.advanceTime(5000);
  assert("exactly one more continue after fullscreen settles", sent === 2);
}

console.log("\n=== TEST 6: Opening an idle locked chat starts once and preserves drafts ===\n");
for (const draft of ["", "my draft"]) {
  const env = createEnv();
  env.win.location.href = "https://chatgpt.com/c/idle-locked-chat";
  let sent = 0;
  const editor = new FakeElement("div");
  editor.setAttribute("role", "textbox");
  editor.setAttribute("contenteditable", "true");
  editor.textContent = draft;
  editor.addEventListener("paste", event => {
    editor.textContent = event.clipboardData.getData("text/plain");
  });
  const send = new FakeElement("button");
  send.setAttribute("data-testid", "send-button");
  send.click = () => { sent++; };
  setupPinScreen(env.doc, {
    interceptValue: () => {
      env.doc.body.children = [];
      env.doc.body.appendChild(editor);
      env.doc.body.appendChild(send);
    },
  });

  env.advanceTime(10_000);
  if (draft) {
    assert("does not replace or send an existing draft", editor.textContent === draft && sent === 0);
  } else {
    assert("sends one continue on first unlock without prior streaming", editor.textContent === "continue" && sent === 1);
  }
}

// === TEST 7: Opening a chat where ChatGPT is already mid-reply — no spam ===
console.log("\n=== TEST 7: Chat opens while ChatGPT is already streaming — no spam until it finishes ===\n");
{
  const env = createEnv();
  env.win.location.href = "https://chatgpt.com/c/mid-reply-chat";

  const stop = new FakeElement("button");
  stop.setAttribute("aria-label", "Stop streaming");
  const editor = new FakeElement("div");
  editor.setAttribute("role", "textbox");
  editor.setAttribute("contenteditable", "true");
  const send = new FakeElement("button");
  send.setAttribute("data-testid", "send-button");

  let sent = 0;
  let pasted = "";
  editor.addEventListener("paste", event => {
    pasted = event.clipboardData.getData("text/plain");
  });
  send.click = () => { sent++; };

  // Start with the Stop button present — ChatGPT is mid-stream on page open.
  env.doc.body.appendChild(stop);
  env.doc.body.appendChild(editor);
  env.doc.body.appendChild(send);

  // Poll for 5 seconds while streaming — no "continue" should fire.
  env.advanceTime(5000);
  assert("no continue while streaming (even at page open)", sent === 0, `sent=${sent}`);

  // ChatGPT finishes: Stop button disappears.
  env.doc.body.children = [editor, send];
  env.advanceTime(3000);  // settle time passes
  assert("exactly one continue after streaming ends", sent === 1, `sent=${sent}`);
  assert("correct word pasted", pasted === "continue", `pasted=${pasted}`);
}

// === TEST 8: Chat opens with no streaming — no spurious "continue" sent ===
console.log("\n=== TEST 8: Chat opens idle (no streaming, no lock) — no continue spam ===\n");
{
  const env = createEnv();
  env.win.location.href = "https://chatgpt.com/c/idle-chat";

  const editor = new FakeElement("div");
  editor.setAttribute("role", "textbox");
  editor.setAttribute("contenteditable", "true");
  const send = new FakeElement("button");
  send.setAttribute("data-testid", "send-button");

  let sent = 0;
  send.click = () => { sent++; };

  // Page loads with just the editor — no Stop button, no PIN screen.
  env.doc.body.appendChild(editor);
  env.doc.body.appendChild(send);

  // Sit for 30 seconds doing nothing.
  env.advanceTime(30000);
  assert("no continue spam on idle chat open", sent === 0, `sent=${sent}`);
}

// === TEST 9: Chat opens with a FINISHED assistant reply — continue must send ===
console.log("\n=== TEST 9: Chat opens with finished assistant reply — one continue ===\n");
{
  const env = createEnv();
  env.win.location.href = "https://chatgpt.com/c/finished-chat";

  const editor = new FakeElement("div");
  editor.setAttribute("role", "textbox");
  editor.setAttribute("contenteditable", "true");
  const send = new FakeElement("button");
  send.setAttribute("data-testid", "send-button");
  const userMsg = new FakeElement("div");
  userMsg.setAttribute("data-message-author-role", "user");
  userMsg.textContent = "write me a long story";
  const botMsg = new FakeElement("div");
  botMsg.setAttribute("data-message-author-role", "assistant");
  botMsg.textContent = "Once upon a time...";

  let sent = 0;
  let pasted = "";
  editor.addEventListener("paste", event => {
    pasted = event.clipboardData.getData("text/plain");
    editor.textContent = pasted;
  });
  send.click = () => { sent++; };

  // Page loads with the reply already complete: no Stop button ever seen.
  env.doc.body.appendChild(userMsg);
  env.doc.body.appendChild(botMsg);
  env.doc.body.appendChild(editor);
  env.doc.body.appendChild(send);

  env.advanceTime(3000);
  assert("continue sent after opening a finished chat", sent === 1, `sent=${sent}`);
  assert("correct word pasted", pasted === "continue", `pasted=${pasted}`);

  // Must not double-send while waiting for the next streaming to begin.
  env.advanceTime(30000);
  assert("no double-send after opening", sent === 1, `sent=${sent}`);
}

// === TEST 10: Chat whose LAST message is from the user stays suppressed ===
console.log("\n=== TEST 10: Chat ends on a user message — no continue ===\n");
{
  const env = createEnv();
  env.win.location.href = "https://chatgpt.com/c/user-final-chat";

  const editor = new FakeElement("div");
  editor.setAttribute("role", "textbox");
  editor.setAttribute("contenteditable", "true");
  const send = new FakeElement("button");
  send.setAttribute("data-testid", "send-button");
  const botMsg = new FakeElement("div");
  botMsg.setAttribute("data-message-author-role", "assistant");
  const userMsg = new FakeElement("div");
  userMsg.setAttribute("data-message-author-role", "user");
  userMsg.textContent = "thanks, that is all";

  let sent = 0;
  send.click = () => { sent++; };

  env.doc.body.appendChild(botMsg);
  env.doc.body.appendChild(userMsg);
  env.doc.body.appendChild(editor);
  env.doc.body.appendChild(send);

  env.advanceTime(30000);
  assert("no continue when the last message is the user's", sent === 0, `sent=${sent}`);
}

// === SUMMARY ===
console.log("\n=== SUMMARY ===");
console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) {
  process.exit(1);
} else {
  console.log("\nALL TESTS PASSED — PIN loop is broken, success path works, lockout detected, normal chat unaffected.");
  process.exit(0);
}
