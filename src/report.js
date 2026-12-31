// `threadhook report [--since 24h]`: what happened per bot, in plain words, from state/history.jsonl (written by the service, ids and
// outcomes only) and the saved outbox. Reads files only; prints route names, counts, reasons and times, never a title or text.
"use strict";
const fs = require("fs");
const R = require("./routes");
const { readDead } = require("./state");

const WORDS = { "no-prefix": "title doesn't start with the prefix", "typed-by-user": "typed by you in T3", "still-working": "still working", "no-route": "no bot owns it", "opening-not-sent": "its question wasn't sent",
  "too-late": "finished too long ago", shadow: "route not live", "before-live": "from before the route went live", "approvals-off": "approvals aren't sent yet", withdrawn: "prefix taken off, or no longer this bot's" };
const safe = (s) => (typeof s === "string" && /^[\w.-]{1,40}$/.test(s) ? s : null);

// "90m", "24h", "7d" -> ms, or null
function parseSince(s) { const m = /^(\d{1,4})(m|h|d)$/.exec(String(s)); return m && +m[1] > 0 ? +m[1] * { m: 60000, h: 3600e3, d: 864e5 }[m[2]] : null; }

function readHistory(file) { // oldest first
  const out = [];
  for (const f of [4, 3, 2, 1].map((i) => `${file}.${i}`).concat(file)) {
    let t; try { t = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const l of t.split("\n")) { let x; try { x = JSON.parse(l); } catch { continue; } if (x && Number.isFinite(x.at) && safe(x.what)) out.push(x); }
  }
  return out;
}

// -> { from, began, bots: [{ name, live, sent, skipped: { reason: n }, failed, failedTries, setAside, retrying, queued, last }] }
function summarize({ history, routes, state, dead, since, now }) {
  const from = now - since, bots = new Map(), decided = new Map(), done = new Map();
  const bot = (name) => { if (!bots.has(name)) bots.set(name, { name, live: null, sent: 0, skipped: {}, failed: 0, failedTries: 0, setAside: 0, retrying: 0, queued: 0, last: null }); return bots.get(name); };
  for (const r of routes ? routes.routes : []) bot(r.name).live = r.live;
  const skip = (b, why) => { b.skipped[why] = (b.skipped[why] || 0) + 1; };
  for (const x of history) {
    const name = safe(x.route) || "(no bot)", b = bot(name); if (b.last === null || x.at > b.last) b.last = x.at;
    if (x.at < from) continue;
    if (["skipped", "not-sent", "queued"].includes(x.what)) decided.set(x.eventId, [name, x]); // the last decision counts: a held finish may be sent later
    else if (x.what === "failed-try") b.failedTries++;
    else done.set(`${x.what}|${x.eventId}`, [name, x]);
  }
  for (const [name, x] of decided.values()) if (x.what !== "queued") skip(bot(name), safe(x.reason) || "other");
  // from the history, so a cleared or trimmed dead-letter file changes nothing; the file adds what the history doesn't have
  for (const d of dead) if (d.at >= from) { const what = d.aside ? "set-aside" : "dead-lettered", id = `${what}|${d.eventId || `?${done.size}`}`; if (!done.has(id)) done.set(id, [safe(d.route) || "(no bot)", { what }]); }
  for (const [name, x] of done.values()) { const b = bot(name); if (x.what === "acknowledged") b.sent++; else if (x.what === "withdrawn") skip(b, "withdrawn"); else if (x.what === "dead-lettered") b.failed++; else if (x.what === "set-aside") b.setAside++; }
  const box = (state && state.delivery && state.delivery.outbox) || {}, last = (state && state.delivery && state.delivery.lastDelivered) || {};
  for (const [name, q] of Object.entries(box)) for (const x of Object.values(q)) bot(safe(name) || "(no bot)")[x.rounds > 0 ? "retrying" : "queued"]++;
  for (const [name, l] of Object.entries(last)) if (safe(name) && l && Number.isFinite(l.at)) { const b = bot(name); b.last = Math.max(b.last || 0, l.at); }
  return { from, began: history.length ? history[0].at : null, bots: [...bots.values()] };
}

function lines(s, label) {
  const when = (ms) => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const out = [`threadhook, the last ${label} (since ${when(s.from)})`];
  if (s.began === null) out.push("no history yet: it is kept from the first start of this version on");
  else if (s.began > s.from) out.push(`the history only goes back to ${when(s.began)}`);
  for (const b of s.bots) {
    const why = Object.entries(b.skipped).sort((a, c) => c[1] - a[1]), n = why.reduce((a, [, c]) => a + c, 0);
    out.push("", `${b.name}${b.live === false ? " (not live)" : ""}`, `  sent:       ${b.sent}`, `  skipped:    ${n}${n ? ` (${why.map(([k, c]) => `${WORDS[k] || k}: ${c}`).join("; ")})` : ""}`,
      `  failed:     ${b.failed} given up on; ${b.failedTries} tries failed${b.setAside ? `; ${b.setAside} set aside when its route was switched off or threadhook uninstalled` : ""}`,
      `  waiting:    ${b.retrying} retrying, ${b.queued} not tried yet`, `  last event: ${b.last ? when(b.last) : "none"}`);
  }
  return out;
}

function report(p, { since, label, now = Date.now() }) {
  let routes = null, note = null; try { routes = R.loadRoutes(p.routes); } catch (err) { note = `routes.json can't be read: ${err.message}`; }
  let state = null; try { state = JSON.parse(fs.readFileSync(p.stateFile, "utf8")); } catch {}
  return [...lines(summarize({ history: readHistory(p.history), routes, state, dead: readDead(p.deadFile), since, now }), label), ...(note ? ["", note] : [])];
}

module.exports = { parseSince, summarize, readHistory, report };
