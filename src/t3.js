// Finding and talking to the local T3 Code server.
// Ported from T3 Tots v1.5.1 tools/t3listen (MIT, Copyright (c) 2026 Deepusleepy). See NOTICE.
// Difference: the token is read from a file threadhook owns (never T3 Tots' token, never a command-line argument),
// and that file must be private to this user.
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), net = require("net");

const { parseJson } = require("./json");
const { chmodCmd } = require("./redact");
const PROTOCOL = "2";
const DEFAULT_TOKEN_FILE = path.join(os.homedir(), "Library", "Application Support", "threadhook", "secrets", "t3-token");

function t3Dir(env = process.env, home = os.homedir()) {
  for (let v of [env.T3_HOME, env.T3CODE_HOME]) {
    v = (v || "").trim(); if (!v) continue; if (v.startsWith("~")) v = path.join(home, v.slice(1));
    return fs.existsSync(path.join(v, "server-runtime.json")) || fs.existsSync(path.join(v, "statev2.sqlite")) ? v : path.join(v, "userdata");
  }
  const base = path.join(home, ".t3");
  return ["userdata", "dev"].map((d) => path.join(base, d)).find((d) => fs.existsSync(path.join(d, "server-runtime.json"))) || path.join(base, "userdata");
}
// Where T3 listens, from its runtime file: { base: "http://127.0.0.1:<port>" }, or { problem } when the file names something the
// token must not be sent to, or {} when T3 isn't running here. The connection is plain http, so it is only ever this Mac itself.
function locate(dir = t3Dir()) {
  let rt; try { rt = JSON.parse(fs.readFileSync(path.join(dir, "server-runtime.json"), "utf8")); } catch { return {}; }
  if (!rt || !rt.port) return {};
  const h = rt.host === undefined || rt.host === null || rt.host === "" ? "127.0.0.1" : String(rt.host).toLowerCase().replace(/^\[(.*)\]$/, "$1"), port = Number(rt.port);
  const host = ["127.0.0.1", "0.0.0.0", "::", "localhost"].includes(h) ? "127.0.0.1" : h === "::1" ? "[::1]" : net.isIPv4(h) && h.startsWith("127.") ? h : null;
  if (!host) return { problem: "T3's runtime file names an address that isn't this Mac itself; threadhook only sends its login to 127.0.0.1 or ::1" };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { problem: "T3's runtime file has no usable port" };
  return { base: `http://${host}:${port}` };
}
const baseUrl = (dir) => locate(dir).base || null;
// -> the token; throws with a code and a message that never holds the token
function readToken(file) {
  let st; try { st = fs.statSync(file); } catch { throw Object.assign(new Error(`no T3 token file at ${file}`), { code: "NO_TOKEN" }); }
  if (st.mode & 0o077) throw Object.assign(new Error(`${file} can be read by other users; run: ${chmodCmd(600, file)}`), { code: "TOKEN_FILE_OPEN" });
  const token = fs.readFileSync(file, "utf8").trim();
  if (!token) throw Object.assign(new Error(`${file} is empty`), { code: "NO_TOKEN" });
  return token;
}
const headersFor = (token) => ({ Authorization: "Bearer " + token, "x-t3-orchestration-protocol": PROTOCOL });

// -> the thread's projection (runs, turnItems, runtimeRequests, ...) or null when it's gone
async function readThread(base, H, id) {
  const r = await fetch(`${base}/api/orchestration/threads/${encodeURIComponent(id)}`, { headers: H, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (r.status === 404) return null;
  if (!r.ok) throw Object.assign(new Error(`thread read HTTP ${r.status}`), { status: r.status });
  const body = parseJson(await r.text(), "T3's answer"); // its error never repeats what T3 sent
  if (!body || typeof body.projection !== "object" || !body.projection) throw Object.assign(new Error("thread read has no projection"), { code: "T3_SHAPE_CHANGED", where: ["threadRead.projection"] });
  return body.projection;
}
// does anything answer there? (T3 can leave its runtime file behind when it stops)
async function reachable(base) { try { await fetch(`${base}/`, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(5000) }); return true; } catch { return false; } }
// What a harmless read says about a token: "refused" (401/403), "ok" (answered: a thread that doesn't exist is a 404), or
// "unknown" (no answer, T3 not running, or an error of its own: nothing is proven either way)
async function checkToken(base, H) {
  if (!base) return "unknown";
  try { const { status: s } = await fetch(`${base}/api/orchestration/threads/threadhook-auth-check`, { headers: H, redirect: "error", signal: AbortSignal.timeout(5000) }); return s === 401 || s === 403 ? "refused" : s === 404 || (s >= 200 && s < 300) ? "ok" : "unknown"; }
  catch { return "unknown"; }
}
const tokenRefused = async (base, H) => (await checkToken(base, H)) === "refused";

// One WebSocket session on T3's shell stream. onValue(value, firstSnapshot) gets each stream value in order.
// Resolves with true if the stream sent anything (so the caller resets its backoff). Same protocol as T3 Tots:
// subscribeShell, Ack each Chunk, Pong each Ping, our own Ping every 25 s, give up after 75 s of silence.
// heard.at, when passed in, is kept at the time T3 was last heard from: the catch-up checkpoint may not pass it.
function connect({ base, H, onValue, log, onClose = () => {}, heard = {}, WS = globalThis.WebSocket }) {
  return new Promise((resolve) => {
    const ws = new WS(`${base.replace(/^http/, "ws")}/ws?orchestrationProtocol=${PROTOCOL}`, { headers: H });
    let first = true, got = false, last = Date.now(), busy = Promise.resolve(); const id = String(Date.now());
    // onValue is called at once, in arrival order; the watcher keeps its own single queue (stream values and re-looks)
    const work = (p) => { busy = Promise.all([busy, Promise.resolve(p).catch((err) => log(`error: ${err.message}`))]); };
    const hb = setInterval(() => {
      if (Date.now() - last > 75000) { log("T3 stopped answering; reconnecting"); try { ws.close(); } catch {} }
      else try { ws.send(JSON.stringify({ _tag: "Ping" })); } catch {}
    }, 25000);
    ws.onopen = () => { log(`connected to T3 at ${base}`); ws.send(JSON.stringify({ _tag: "Request", id, tag: "orchestration.subscribeShell", payload: {}, headers: [] })); };
    ws.onmessage = (ev) => {
      heard.at = last = Date.now(); let msgs; try { msgs = JSON.parse(ev.data); } catch { return; } if (!Array.isArray(msgs)) msgs = [msgs];
      for (const m of msgs) {
        if (m._tag === "Ping") { ws.send(JSON.stringify({ _tag: "Pong" })); continue; }
        if (m._tag === "Exit" || m._tag === "Defect") { log(`T3 ended the stream (${m._tag})`); ws.close(); continue; }
        if (m._tag !== "Chunk") continue;
        got = true;
        ws.send(JSON.stringify({ _tag: "Ack", requestId: m.requestId }));
        for (const v of m.values || []) { const isFirst = first && v.kind === "snapshot"; if (isFirst) first = false; work(onValue(v, isFirst)); }
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => { onClose(); clearInterval(hb); busy.then(() => resolve(got)); };
  });
}

module.exports = { DEFAULT_TOKEN_FILE, t3Dir, locate, baseUrl, readToken, headersFor, readThread, reachable, checkToken, tokenRefused, connect };
