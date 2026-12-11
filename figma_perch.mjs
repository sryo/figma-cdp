// perch backend for figma_run.py / figma_capture.py: runs Figma Plugin API
// scripts in the page's main world through perch's eval_js {world:"main"}
// (AppleScript, no CDP, no "allow remote debugging" prompt). Called by the
// Python helpers, which format the output; not meant to be run by hand.
//
//   node figma_perch.mjs once                 one request as a JSON line on stdin
//   node figma_perch.mjs serve <socket-path>
//
// A request is {op:"eval", file, sources:[<js>...], tab, timeout, stop},
// {op:"close", tab} or {op:"screenshot", file, path:<out.png>, tab} or {op:"page", url, sources, settle,
// timeout, app, loft}; file is a Figma URL, a file key or "". The reply is one JSON object:
//   {tab:{tabId,url,title,app}, origin, results:[{ok:true,value,href} | {ok:false,error,figma,href}]}
//   {tab, origin, path}                 (screenshot)
//   {fatal:"<code>: <message>"}          (no perch, no tab, perch call failed)
//
//   own: true      (eval) a browser tab that fails a quick `typeof figma` probe (asleep, or held by another
//                  perch server) is left alone: the file opens in a new tab on the loft in the same browser,
//                  the scripts run there once figma exists, and the reply adds {own:true, notes}; the
//                  caller closes it with {op:"close", tab}
//   stop: true     (eval) the first script that fails, returns nothing or returns an
//                  object with an `error` key ends the run (figma_capture.py's failures)
//   op "page"      opens url in a new background tab (in `app`, else a room that is up, else perch's
//                  frontmost browser, but a room set up and down ends it; `loft` opens it on the loft instead; needs_focus from a Mac browser ends it; a room's tab is shown inside the room), waits for it to load and
//                  `settle` ms more, runs each source there, closes the tab. Each source
//                  is one expression (awaited); it runs inline, not through eval, so a
//                  page whose CSP bans eval still runs it. `app` names the browser (else
//                  perch's frontmost one); the reply adds {app, warnings}. `app` comes from the
//                  request, never this process's environment: a daemon outlives the call that started it.
//
// serve keeps perch loaded (its osascript daemons warm, the file's tab
// remembered) and answers the same requests over a unix socket, so a call costs
// one socket round trip instead of a node start, a perch import and a tab
// lookup. Protocol, one exchange per connection: the daemon greets with a JSON
// line, the client sends the request as a JSON line, the daemon
// answers with the object above as one line and closes. A client that got no
// greeting knows nothing ran. Clients read the reply line, not to EOF, and the
// daemon closes with destroy() once the line is written, not end(): under load
// a socket's end() could leave its shutdown pending forever, the client waiting
// on an EOF that never came and the connection holding the daemon open. The daemon exits after FIGMA_PERCH_IDLE seconds (default 600)
// without a call.
//
// PERCH_DIR: the perch checkout to import (default ~/.perch, then ~/Documents/perch).
// A request's `tab` is a perch tabId to use as is, skipping tab lookup; its
// `timeout` is how long eval_js awaits a script, 1000 to 300000 ms (default 100000).
import { chmodSync, existsSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// perch reports through MCP on stdout when run as a server; keep any stray log
// off the one JSON line the Python side parses.
console.log = console.info = console.error;

const FIGMA_PATH = /figma\.com\/(?:design|file|proto)\/([A-Za-z0-9]+)/;
export const TIMEOUT_MS = { def: 100000, min: 1000, max: 300000 };
// Set by loadPerch: a perch that takes eval_js {timeout} exports AWAIT_MAX_MS; an
// older one awaits 30s whatever it is asked.
let takesTimeout = false;

export function timeoutMs(v) {
  const n = Number(v);
  if (v == null || v === "" || !Number.isFinite(n)) return TIMEOUT_MS.def;
  return Math.round(Math.min(TIMEOUT_MS.max, Math.max(TIMEOUT_MS.min, n)));
}

function timeoutHint(ms, src) {
  const waited = takesTimeout ? `The script ran past the ${ms / 1000}s it was given (--timeout or FIGMA_TIMEOUT, in seconds, up to 300)`
    : "This perch awaits at most 30s; update perch to wait longer with --timeout";
  // --lib puts figma_svg.js, figma_code.js and figma_lib.js in front, each followed by "\n;": strip them.
  let own = src;
  for (const name of ["figma_svg.js", "figma_code.js", "figma_lib.js"]) {
    let lib = "";
    try { lib = readFileSync(new URL(name, import.meta.url), "utf8") + "\n;"; } catch { /* no lib to strip */ }
    if (lib && own.startsWith(lib)) own = own.slice(lib.length);
  }
  return /loadAllPagesAsync/.test(own) ? `${waited}. In a background tab figma.loadAllPagesAsync() on a many-page file can stall; read figma.currentPage or getNodeByIdAsync instead, or use a room tab on the file` : waited;
}
const UNDEFINED_HINT ="figma is undefined in this tab: open and close any Figma plugin once in this file (Actions in the bottom toolbar, then a recent plugin, then close its window), then retry. Do it yourself with a browser tool if the user lets you; else ask them to";

function finish(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n", () => process.exit(0));
}

async function loadPerch() {
  const dir = process.env.PERCH_DIR || [join(homedir(), ".perch"), join(homedir(), "Documents", "perch")]
    .find((d) => existsSync(join(d, "server.js"))) || join(homedir(), ".perch");
  const entry = join(dir, "server.js");
  if (!existsSync(entry)) throw new Error(`no_perch: no perch at ${dir} (set PERCH_DIR to a perch checkout)`);
  const mod = await import(pathToFileURL(entry).href);
  if (typeof mod.handleCall !== "function") throw new Error(`no_perch: ${entry} exports no handleCall`);
  // buildKick marks eval_js world:"main" from perch 5725447 on; buildMainKick, the perch before it.
  if (typeof mod.buildKick !== "function" && typeof mod.buildMainKick !== "function") throw new Error(`no_perch: perch at ${dir} has no eval_js world:"main"; update perch`);
  takesTimeout = typeof mod.AWAIT_MAX_MS === "number";
  return mod;
}

// handleCall answers MCP-shaped results; a failed call is one text item "error: <code>: ...".
async function call(handleCall, name, args) {
  const r = await handleCall(name, args);
  const text = (r.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  if (r.isError) throw new Error(text.replace(/^error: /, ""));
  return { r, text };
}

export function fileKey(file) {
  if (!file) return null;
  const m = FIGMA_PATH.exec(file);
  return m ? m[1] : /^[A-Za-z0-9]+$/.test(file) ? file : null;
}

// perch's own test for a room tab that landed on a sign-in page.
const LOGIN_PATH = /(^|\/)(login|log-in|signin|sign-in|sign_in|auth|session\/new)([\/?#]|$)/i;
const roomOf = (tabId) => /^room:([^:]+):/.exec(String(tabId))?.[1] || null;
function signedOut(url) {
  try { const u = new URL(url); return /(^|\.)figma\.com$/.test(u.hostname) && LOGIN_PATH.test(u.pathname + u.search); } catch { return false; }
}
const signedOutError = (room, url) => `signed_out: room ${room} is signed out of Figma (its tab shows ${url}); ` +
  `run rooms signin ${room} https://www.figma.com/login, sign in, then retry; nothing ran`;

// One tab per call: the pinned tabId as is, else the Figma tabs of the named file
// (or of the only Figma file open), preferring a room's (it runs minimized or locked),
// then the one its window shows. A room on Figma's sign-in page with no tab on the
// file stops the call rather than falling back to a browser tab.
export function pickTab(tabs, file) {
  const out = tabs.find((t) => roomOf(t.tabId) && signedOut(t.url));
  const figma = tabs.filter((t) => FIGMA_PATH.test(t.url));
  const key = fileKey(file);
  if (file && !key) throw new Error(`bad_file: '${file}' is neither a Figma file URL nor a file key`);
  let pool = figma;
  if (key) pool = figma.filter((t) => FIGMA_PATH.exec(t.url)[1] === key);
  else {
    const keys = [...new Set(figma.map((t) => FIGMA_PATH.exec(t.url)[1]))];
    if (keys.length > 1) {
      const names = keys.map((k) => `${k} (${figma.find((t) => FIGMA_PATH.exec(t.url)[1] === k).title})`);
      throw new Error(`ambiguous_tab: ${keys.length} Figma files are open; pass --file <url-or-key>, one of: ${names.join(", ")}`);
    }
  }
  if (out && !pool.some((t) => roomOf(t.tabId))) throw new Error(signedOutError(roomOf(out.tabId), out.url));
  if (!pool.length) throw new Error(`no_tab: no open Figma tab${key ? ` for file ${key}` : ""}; open the file in Chrome first`);
  return pool.find((t) => roomOf(t.tabId)) || pool.find((t) => t.active) || pool[0];
}

// `cache` (serve only) maps a file key to its tab. A cached tab is checked on
// use: the eval wrapper refuses to run in a page that no longer shows the file,
// and a stale_tab from it means the eval never started; either drops the entry.
// Calls without a file key always list tabs, so a second open file still turns
// into ambiguous_tab.
async function resolveTab(handleCall, file, pinned, cache) {
  if (pinned) return { tabId: pinned, url: "https://www.figma.com/", title: "", app: roomOf(pinned) ? `room:${roomOf(pinned)}` : "", key: null, cached: false };
  const want = fileKey(file);
  if (cache && want && cache.has(want)) return { ...cache.get(want), cached: true };
  const { text } = await call(handleCall, "list_tabs", { urlContains: "figma.com/", limit: 500 });
  const t = pickTab(JSON.parse(text).tabs || [], file);
  const tab = { tabId: t.tabId, url: t.url, title: t.title, app: t.app || "", key: FIGMA_PATH.exec(t.url)[1] };
  if (cache && want) cache.set(want, tab);
  return { ...tab, cached: false };
}

// Runs the script the way a CDP Runtime.evaluate does: a program whose
// completion value is the result, awaited when it's a promise. Indirect eval
// gives exactly that in the page's global scope; Figma's CSP allows it.
// With a file key, a page showing another file answers {miss} without running it.
export function wrap(src, key) {
  return `var __h = String(location.href);\n` +
    (key ? `var __m = ${FIGMA_PATH}.exec(__h); if (!__m || __m[1] !== ${JSON.stringify(key)}) return { miss: __h };\n` : "") +
    `var __src = ${JSON.stringify(src)};\n` +
    `var __figma = typeof figma !== "undefined";\n` +
    `try { var __v = await (0, eval)(__src); return { v: __v === undefined ? null : __v, h: __h }; }\n` +
    `catch (e) { var s = e && typeof e.stack === "string" && e.stack.indexOf(String(e.message)) >= 0 ? e.stack : String(e && e.name ? e.name + ": " + e.message : e);\n` +
    `  return { e: s, figma: __figma, h: __h, hidden: typeof document === "object" && !!document && document.hidden === true }; }`;
}

// The page op's form of wrap: the script is one expression, placed in the body as is.
export function wrapExpr(src) {
  return `var __h = String(location.href);\n` +
    `try { var __v = await (\n${src.replace(/[\s;]+$/, "")}\n); return { v: __v === undefined ? null : __v, h: __h }; }\n` +
    `catch (e) { var s = e && typeof e.stack === "string" && e.stack.indexOf(String(e.message)) >= 0 ? e.stack : String(e && e.name ? e.name + ": " + e.message : e);\n` +
    `  return { e: s, h: __h }; }`;
}

async function runEval(handleCall, tab, src, ms, page = false) {
  const args = { target: { tabId: tab.tabId }, world: "main", awaitPromise: true, script: page ? wrapExpr(src) : wrap(src, tab.key) };
  if (takesTimeout) args.timeout = ms;
  const { text } = await call(handleCall, "eval_js", args);
  let out;
  try { out = JSON.parse(text); } catch { out = null; }
  if (!out || typeof out !== "object") return { ok: false, error: `unexpected eval_js reply: ${text.slice(0, 300)}` };
  if (roomOf(tab.tabId) && signedOut(out.miss ?? out.h)) throw new Error(signedOutError(roomOf(tab.tabId), out.miss ?? out.h));
  if ("miss" in out) return { miss: String(out.miss) };
  if ("e" in out) {
    // A room's tab reads hidden too, and is shown inside the room.
    const hidden = out.hidden && !roomOf(tab.tabId);
    const notes = page ? [] : [!out.figma && UNDEFINED_HINT, hidden && !out.figma && UNDEFINED_HIDDEN_HINT, hidden && out.figma && NO_RENDER.test(out.e) && EXPORT_HINT];
    return { ok: false, error: [out.e, ...notes.filter(Boolean)].join("\n"), figma: !!out.figma, href: out.h };
  }
  return { ok: true, value: out.v === undefined ? null : out.v, href: out.h };
}

// Some room loads have no Plugin API until Figma's Tools panel has opened once.
// Use only an exact accessible control in that room tab; a missing or changed
// control leaves the normal undefined-figma error and its user-facing hint.
export async function wakeFigma(handleCall, tab) {
  if (!String(tab.tabId).startsWith("room:")) return false;
  const target = { tabId: tab.tabId };
  const probe = await call(handleCall, "eval_js", { target, world: "main", script: "return typeof figma" });
  if (probe.text.trim() !== "undefined") return false;
  const snap = async () => (await call(handleCall, "accessibility_snapshot", { target, max: 500 })).text;
  const before = await snap();
  const tools = /^(\d+) (button|tab) "Tools"[^\n]*/m.exec(before);
  if (!tools || /\bselected\b/.test(tools[0])) return false;
  const previous = /^(\d+) tab "[^"]+" selected(?:\s|$)/m.exec(before);
  const clickRef = async (ref) => {
    const { text } = await call(handleCall, "click", { target, ref });
    return JSON.parse(text).ok === true;
  };
  if (!await clickRef(tools[1])) return false;
  const after = await snap();
  const close = tools[2] === "button" ? /^(\d+) button "Tools"(?:\s|$)/m.exec(after)
    : previous ? [...after.matchAll(/^(\d+) tab "([^"]+)"(?:\s|$)/gm)].find((m) => m[2] === previous[0].split('"')[1]) : null;
  if (!close || !await clickRef(close[1])) return false;
  const again = await call(handleCall, "eval_js", { target, world: "main", script: "return typeof figma" });
  return again.text.trim() !== "undefined";
}

// A timeout in a hidden tab is usually Chrome throttling its timers, not a slow script: say so.
const HIDDEN_HINT = "The tab is hidden (document.visibilityState is hidden), and Chrome throttles a hidden tab's timers, so awaits in the page crawl: use a room tab on the file, then --recover";
async function tabHidden(handleCall, tab) {
  const args = { target: { tabId: tab.tabId }, world: "main", awaitPromise: true,
    script: 'return typeof document === "object" && document ? String(document.visibilityState) : ""' };
  if (takesTimeout) args.timeout = 3000;
  try { return /hidden/.test((await call(handleCall, "eval_js", args)).text); } catch { return false; }
}

// Figma renders (exportAsync) only in a tab its window shows; elsewhere the Plugin API reports a lost connection.
const NO_RENDER = /Unable to establish connection to Figma/;
const EXPORT_HINT = "Export and other rendering need the tab its window shows, and this browser tab is hidden. A perch room tab on the file needs no showing (the helper shows it inside the room): run rooms status <name> to see whether a room is up, open the file there, then retry";
const UNDEFINED_HIDDEN_HINT = "This browser tab is hidden, and the helper cannot initialise a hidden tab: use a room tab on the file, or the tab its window shows";
const perchFatal = (e, ms, src = "") => /^timeout: /.test(e.message) ? `${e.message}. ${timeoutHint(ms, src)}` : e.message;

// The rooms the user set up, as perch reads them: $ROOMS_HOME/rooms.json, else ~/.rooms/rooms.json.
function roomNames() {
  try {
    const reg = JSON.parse(readFileSync(join(process.env.ROOMS_HOME || join(homedir(), ".rooms"), "rooms.json"), "utf8"));
    return Object.keys((reg && reg.rooms) || {});
  } catch { return []; }
}

// The page op: a tab of its own, closed whatever the scripts do.
async function page(handleCall, { url, sources: srcs, settle, app, loft, fallback }, ms) {
  let tabId, opened;
  const warnings = [];
  loft = loft === true || (typeof loft === "string" && loft) ? loft : false;
  if (loft) app = null;
  const roomUp = async () => {
    try { return (JSON.parse((await call(handleCall, "list_tabs", { app: "room", limit: 1 })).text).tabs || [])[0]?.app || null; } catch { return null; }
  };
  const names = roomNames();
  const upHint = names.length ? `rooms up ${names.length > 1 ? `<name>, one of ${names.join(", ")}` : names[0]}` : "rooms up <name>";
  // A locked Mac: the caller sends no loft (whether one paints locked is untested), and the user's windows paint nothing.
  if (!app && !loft) {
    app = await roomUp();
    if (!app) {
      return { app: "a room", warnings, fatal: `no_browser: the Mac is locked, so the walk needs a room, and none is up; run ${upHint}, then retry, ` +
        "or walk on the loft anyway (--loft; untested locked), or name a browser with --app (or FIGMA_CAPTURE_APP); nothing was opened" };
    }
  }
  try {
    // perch opens a loft tab in a window of its own on the loft, taking no focus; a loft that is down is perch's error, as is.
    let reply;
    try { reply = await call(handleCall, "new_tab", loft ? { url, loft } : { url, app }); }
    catch (e) {
      if (!loft || fallback !== "room") throw e;
      // The default place couldn't be made: a room that is up carries the walk, never the user's window.
      app = await roomUp();
      if (!app) throw new Error(`${e.message}; or bring up a room (${upHint}), or name a browser with --app (or FIGMA_CAPTURE_APP); nothing was opened`);
      warnings.push(`${e.message}; walked in ${app}`);
      loft = false;
      reply = await call(handleCall, "new_tab", { url, app });
    }
    opened = JSON.parse(reply.text.split("\n")[0]);
    tabId = opened.tabId;
    if (opened.warning) warnings.push(opened.warning);
    if (opened.note) warnings.push(opened.note);
  } catch (e) {
    if (/^needs_focus: /.test(e.message)) {
      return { app: app || "the browser", warnings, fatal: "needs_focus: capture opens the page in a new tab, and a Mac browser takes focus to open one, " +
        "which the user has not allowed; nothing was opened. Walk in Safari (--app Safari), which opens one without taking focus, or bring up a room (rooms up <name>), or walk on the loft (--loft; loft up)" };
    }
    return { warnings, fatal: e.message };
  }
  const where = opened.app || app || "the browser";
  if (!tabId) return { app: where, warnings, fatal: `no_tab: perch opened ${url} in ${where}, in a tab it can't address; retry, or use another browser` };
  // As in handle(): a room's background tab gets no animation frames, and showing it there takes no Mac focus.
  if (roomOf(tabId)) {
    try { await call(handleCall, "activate_tab", { target: { tabId } }); } catch { /* the walk reports a gone tab */ }
  }
  const tab = { tabId, url, title: "", key: null };
  const results = [];
  try {
    // A new tab shows an initial about:blank, already complete, until the URL commits.
    // A page that never settles to complete is still walked, as a CDP open's timeout would leave it.
    const loaded = url === "about:blank" ? { readyState: "complete" }
      : { expression: 'document.readyState === "complete" && location.href !== "about:blank"' };
    try { await call(handleCall, "wait", { target: { tabId }, ...loaded, timeout: 30000 }); } catch {}
    const rest = Math.max(0, Number(settle) || 0);
    if (rest) await new Promise((r) => setTimeout(r, rest));
    for (const src of srcs) {
      results.push(await runEval(handleCall, tab, src, ms, true));
    }
    return { ...headOf(tab), app: where, warnings, results };
  } catch (e) {
    return { ...headOf(tab), app: where, warnings, results, fatal: perchFatal(e, ms) };
  } finally {
    try {
      const { text } = await call(handleCall, "close_tab", { tabId });
      const closed = JSON.parse(text.split("\n")[0]);
      if (closed.ok === false) throw new Error(closed.error || "perch refused to close the tab");
    } catch (e) {
      warnings.push(`capture tab ${tabId} may still be open in ${where}: ${e.message}; close it manually`);
    }
  }
}

function headOf(tab) {
  const origin = (() => { try { return new URL(tab.url).origin; } catch { return null; } })();
  return { tab: { tabId: tab.tabId, url: tab.url, title: tab.title, app: tab.app || "" }, origin };
}

// One request, one reply object (the shape documented at the top). Never throws.
export async function handle(handleCall, req, cache = null) {
  const { op, file = "", sources = [], path = "", tab: pinned = "", stop = false } = req || {};
  const ms = timeoutMs(req && req.timeout);
  const scripts = Array.isArray(sources) && sources.length && sources.every((s) => typeof s === "string");
  const ok = op === "eval" ? scripts : op === "page" ? scripts && typeof req.url === "string" && req.url
    : op === "screenshot" && typeof path === "string" && path;
  if (op === "close") {
    if (typeof pinned !== "string" || !pinned) return { fatal: 'bad_request: {op:"close"} needs the tab' };
    if (cache) for (const [k, v] of cache) if (v.tabId === pinned) cache.delete(k);
    // stale_tab: already gone.
    try { await closeOwn(handleCall, pinned); return { ok: true }; } catch (e) { return /^stale_tab: /.test(e.message) ? { ok: true } : { fatal: e.message }; }
  }
  if (!ok) return { fatal: 'bad_request: expected {op:"eval", sources:[<js>...]}, {op:"page", url, sources} or {op:"screenshot", path}' };
  if (op === "page") return page(handleCall, req, ms);
  const want = fileKey(file);
  let tab;
  try {
    tab = await resolveTab(handleCall, file, pinned, op === "eval" ? cache : null);
  } catch (e) {
    return { fatal: e.message };
  }

  // A room's background tab gets no requestAnimationFrame, so Figma never renders (exportAsync to
  // PNG never settles). Showing it inside the room takes no focus on the Mac, unlike a browser tab.
  if (roomOf(tab.tabId)) {
    try { await call(handleCall, "activate_tab", { target: { tabId: tab.tabId } }); } catch { /* the eval reports a gone tab */ }
  }

  if (op === "screenshot") {
    try {
      const { r } = await call(handleCall, "screenshot", { target: { tabId: tab.tabId }, maxWidth: 0, format: "png" });
      const img = (r.content || []).find((c) => c.type === "image");
      if (!img) throw new Error("screenshot: perch returned no image");
      writeFileSync(path, Buffer.from(img.data, "base64"));
      return { ...headOf(tab), path };
    } catch (e) {
      return { fatal: e.message };
    }
  }

  // A browser tab that doesn't answer a quick probe (asleep, or another perch server's) is left
  // alone: the scripts run in a tab of this helper's own, on the loft, closed by figma_run.py.
  let own = false, notes = [];
  if (req.own === true && !roomOf(tab.tabId)) {
    try {
      tab = await answering(handleCall, tab, file, pinned, cache);
    } catch (e) {
      return { fatal: e.message };
    }
    if (tab.own) { own = true; notes = tab.notes || []; }
  }

  const results = [];
  let retried = false;
  if (String(tab.tabId).startsWith("room:")) {
    try { await wakeFigma(handleCall, tab); } catch { /* the ordinary eval reports the missing API */ }
  }
  for (let i = 0; i < sources.length; i++) {
    let res;
    try {
      res = await runEval(handleCall, tab, sources[i], ms);
    } catch (e) {
      if (i === 0 && !retried && tab.cached && /^stale_tab: /.test(e.message)) res = { miss: null };
      // A perch-level failure (stale tab, timeout, browser gone) would fail every
      // later script the same way, so it ends the run.
      else {
        // A room's background tab reads hidden but is not throttled.
        const hidden = /^timeout: /.test(e.message) && !roomOf(tab.tabId) && await tabHidden(handleCall, tab);
        return { ...headOf(tab), results, fatal: perchFatal(e, ms, sources[i]) + (hidden ? `. ${HIDDEN_HINT}` : "") };
      }
    }
    if ("miss" in res) {
      if (cache && want) cache.delete(want);
      if (i > 0 || retried) {
        return { ...headOf(tab), results, fatal: `stale_tab: tab ${tab.tabId} no longer shows file ${tab.key}${res.miss ? ` (now ${res.miss})` : ""}; this script and the rest did not run` };
      }
      retried = true;
      try { tab = await resolveTab(handleCall, file, pinned, cache); } catch (e) { return { fatal: e.message }; }
      i--;
      continue;
    }
    results.push(res);
    if (stop && !(res.ok && res.value != null && !(typeof res.value === "object" && "error" in res.value))) break;
  }
  return { ...headOf(tab), results, ...(own ? { own: true, notes } : {}) };
}

export const PROBE_MS = 5000;
export const OWN_LOAD_MS = 90000;
export const OWN_LOFT = "1440x900";
const PROBE = 'return typeof figma';

async function probe(handleCall, tabId) {
  const args = { target: { tabId }, world: "main", awaitPromise: true, script: PROBE };
  if (takesTimeout) args.timeout = PROBE_MS;
  return (await call(handleCall, "eval_js", args)).text.trim();
}

// The tab the scripts run in: `tab` when it answers the probe, else a new one on the loft in
// the same browser (the user's profile and sign-ins, no focus taken), once figma exists there.
// The user's own tab is only probed: never reloaded, activated or closed.
async function answering(handleCall, tab, file, pinned, cache) {
  try {
    await probe(handleCall, tab.tabId);
    return tab;
  } catch (e) {
    if (tab.cached && /^stale_tab: /.test(e.message)) {
      cache.delete(tab.key);
      return answering(handleCall, await resolveTab(handleCall, file, pinned, cache), file, pinned, cache);
    }
    // Asleep or another server's; any other error (no_browser, permissions) says what to fix, as is.
    if (!/^(timeout|tab_held): /.test(e.message)) throw e;
    const key = fileKey(file) || tab.key;
    const url = FIGMA_PATH.test(tab.url) ? tab.url : key ? `https://www.figma.com/design/${key}/` : null;
    if (!url) throw new Error(`${e.message}; tab ${tab.tabId} did not answer, and with no --file there is no file to open in a tab of its own`);
    const app = tab.app || String(tab.tabId).split(":")[0];
    return openOwn(handleCall, { url, app, key, why: `${tab.tabId} did not answer (${e.message.split(";")[0]})` }, cache);
  }
}

async function openOwn(handleCall, { url, app, key, why }, cache) {
  let opened;
  try {
    opened = JSON.parse((await call(handleCall, "new_tab", { app, url, loft: OWN_LOFT })).text.split("\n")[0]);
  } catch (e) {
    throw new Error(`${e.message}; tab ${why}, and a tab of its own could not be opened`);
  }
  if (!opened.tabId) throw new Error(`no_tab: tab ${why}; perch opened ${url} in a tab it can't address`);
  const own = { tabId: opened.tabId, url, title: "", app: opened.app || app, key, own: true,
    notes: [`tab ${why}; ran in a tab of its own on the loft (${opened.tabId})`, opened.warning, opened.note].filter(Boolean) };
  const target = { tabId: own.tabId };
  const deadline = Date.now() + OWN_LOAD_MS;
  try {
    try {
      await call(handleCall, "wait", { target, expression: 'document.readyState === "complete" && location.href !== "about:blank"', timeout: 30000 });
    } catch (e) { if (/^stale_tab: /.test(e.message)) throw e; }
    for (;;) {
      let t = "";
      try { t = await probe(handleCall, own.tabId); } catch (e) { if (/^stale_tab: /.test(e.message)) throw e; }
      if (t === "object") break;
      if (Date.now() >= deadline) throw new Error(`timeout: figma did not load in ${own.tabId} within ${OWN_LOAD_MS / 1000}s`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  } catch (e) {
    await closeOwn(handleCall, own.tabId).catch(() => {});
    throw new Error(`${e.message}; tab ${why}; the tab it opened was closed`);
  }
  return own;
}

async function closeOwn(handleCall, tabId) {
  const closed = JSON.parse((await call(handleCall, "close_tab", { tabId })).text.split("\n")[0]);
  if (closed.ok === false) throw new Error(closed.error || "perch refused to close the tab");
}

function listen(server, sock) {
  return new Promise((resolve, reject) => {
    const attempt = (again) => {
      const onError = (e) => {
        if (e.code !== "EADDRINUSE" || again) return reject(e);
        const probe = createConnection(sock);
        probe.once("connect", () => { probe.destroy(); reject(Object.assign(new Error(`a daemon already serves ${sock}`), { code: "ELIVE" })); });
        probe.once("error", () => { try { unlinkSync(sock); } catch {} attempt(true); });
      };
      server.once("error", onError);
      server.listen(sock, () => { server.removeListener("error", onError); resolve(); });
    };
    attempt(false);
  });
}

async function serve(sock) {
  const idleMs = Math.max(0.05, Number(process.env.FIGMA_PERCH_IDLE || 600)) * 1000;
  const mod = await loadPerch();
  const daemons = Object.values(mod.DAEMONS || {});
  const cache = new Map();
  let open = 0, timer = null, ino = null, stopping = false, seq = 0;
  const debug = process.env.FIGMA_PERCH_DEBUG ? (...a) => console.error(new Date().toISOString(), ...a) : () => {};

  const shutdown = (code = 0) => {
    try { if (ino !== null && statSync(sock).ino === ino) unlinkSync(sock); } catch {}
    for (const d of daemons) { try { d.kill(); } catch {} }
    process.exit(code);
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (open === 0) shutdown(0); }, idleMs);
  };

  const reply = (conn, obj) => conn.write(JSON.stringify(obj) + "\n", () => conn.destroy());

  const server = createServer((conn) => {
    const id = ++seq;
    open++;
    debug(id, "accept open", open);
    clearTimeout(timer);
    let buf = "", taken = false, closed = false;
    const done = () => {
      if (closed) return;
      closed = true;
      open--;
      if (open === 0) stopping ? shutdown(0) : arm();
    };
    conn.on("close", () => { debug(id, "close"); done(); });
    conn.on("error", () => {});
    conn.setEncoding("utf8");
    conn.write(JSON.stringify({ perch_daemon: 1, pid: process.pid }) + "\n");
    conn.on("data", (d) => {
      if (taken) return;
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      taken = true;
      debug(id, "request", buf.slice(0, Math.min(nl, 200)));
      let req;
      try { req = JSON.parse(buf.slice(0, nl)); } catch { return reply(conn, { fatal: "perch_daemon: bad request" }); }
      if (req.op === "ping") return reply(conn, { ok: true, pid: process.pid });
      // stop lets calls in flight finish: no new connections, exit once the last one closes.
      if (req.op === "stop") {
        stopping = true;
        try { if (statSync(sock).ino === ino) unlinkSync(sock); } catch {}
        ino = null;
        server.close();
        return reply(conn, { ok: true, pid: process.pid });
      }
      handle(mod.handleCall, req, cache)
        .catch((e) => ({ fatal: `perch_daemon: ${e && e.message}` }))
        .then((out) => { debug(id, "reply", out.fatal || ""); reply(conn, out); });
    });
  });

  const old = process.umask(0o077);
  try {
    await listen(server, sock);
  } catch (e) {
    process.exit(e.code === "ELIVE" ? 0 : 1);
  } finally {
    process.umask(old);
  }
  chmodSync(sock, 0o600);
  ino = statSync(sock).ino;
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => shutdown(0));
  arm();
  // Pays the osascript bridge startup now instead of on the first call.
  for (const d of daemons) { try { d.warm(); } catch {} }
}

async function main() {
  const [op, ...rest] = process.argv.slice(2);
  if (op === "serve" && rest[0]) return serve(rest[0]).catch((e) => { console.error(e && e.message); process.exit(1); });
  if (op !== "once") return finish({ fatal: "usage: node figma_perch.mjs once < request.json | serve <socket-path>" });
  let req;
  try { req = JSON.parse(readFileSync(0, "utf8")); } catch { return finish({ fatal: "bad_request: stdin is not one JSON request" }); }
  let mod;
  try {
    mod = await loadPerch();
  } catch (e) {
    return finish({ fatal: e.message });
  }
  finish(await handle(mod.handleCall, req));
}

// Node runs the main module from its real path, so a copy reached through a symlink compares that.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
