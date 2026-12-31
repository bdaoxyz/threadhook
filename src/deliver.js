// Delivery to each bot's webhook routine. One saved outbox and one worker per route, so a slow or refusing bot
// never holds up another. Rules ported from T3 Tots v1.5.1 tools/t3listen (MIT, Copyright (c) 2026 Deepusleepy), see NOTICE:
//   - at least once, not exactly once: an event is saved in the outbox before the first attempt, and marked delivered (by event
//     id) after a 2xx. If that 2xx is lost, or threadhook is stopped between the 2xx and the save, the event is sent again.
//     Every attempt carries the same event id (also as the idempotency key), and the receiver must drop repeats by it.
//   - retry after 5 s, then 1, 2, 4, 8, 10, 10, ... minutes (new here: T3 Tots retries every minute);
//   - network errors, 408, 5xx: retried for 24 h. Other 4xx: 10 tries. 401/403 log a hint to check the secret;
//   - 429 or a "rate limit" answer pauses the route until Retry-After (at least 1 minute) or for 15 minutes;
//   - a timeout may have been taken: after 3, a finish goes to the dead-letter file, a failure, cancel or question is
//     tried once an hour for the rest of the 24 h;
//   - a finish not delivered for an hour goes to the dead-letter file rather than arriving late; anything else
//     past its 24 hours too, checked before every attempt (so a bot back after two days never gets a stale question);
//   - a question's closing waits for its opening; if the opening is dead-lettered, so is the closing;
//   - a restart changes none of these waits: they are saved;
//   - an event whose thread is no longer to be forwarded to this bot (the prefix is off its title, it now belongs to another bot, or
//     it is gone) is withdrawn: taken out of the outbox, not sent and not a dead letter. While T3 is away nobody can tell, so it waits. Its question's closing is still sent when the bot may already have the question;
//   - a route that is no longer live (set back to shadow, or removed) sends nothing more: what it still had waiting goes to
//     the dead-letter file, so switching a route off never leads to late copies being sent.
// Differs from T3 Tots: no missed-runs summary event; what T3 Tots would fold into one goes to the dead-letter file.
// Logs carry the event kind, its short id, the route and the HTTP status: never the URL, headers, signature or answer body.
"use strict";
const { signHeaders } = require("./sign");
const { newest } = require("./state");
const { RELAY_VERSION, eventIdOf, bareResolved } = require("./normalize");

const DEFAULTS = { firstRetryMs: 5000, retryMs: 60000, maxRetryMs: 10 * 60000, timeoutMs: 20000, retryForMs: 864e5, max4xx: 10,
  maxQueued: 500, maxTimeouts: 3, slowRetryMs: 3600e3, staleRunEndMs: 3600e3, rateLimitMs: 15 * 60000 };
const perishable = (e) => e.event === "thread.finished";
const short = (id) => String(id || "").slice(0, 16);

function rateLimitPause(status, body, retryAfter, now, dflt) { // -> ms to stop sending for; 0 = not a rate limit
  if (status !== 429 && !/\brate.?limit|too many requests/i.test(body || "")) return 0;
  const asked = retryAfter === null || retryAfter === undefined || retryAfter === "" ? NaN : Number.isFinite(+retryAfter) ? +retryAfter * 1000 : Date.parse(retryAfter) - now;
  return Number.isFinite(asked) ? Math.min(Math.max(asked, 60000), 864e5) : dflt;
}

// One POST. -> { ok, status, timedOut, pauseMs, why }. Never throws; never returns the answer body.
// The signature's timestamp is always the real clock (receivers check it against theirs); `now` is only for Retry-After dates.
async function postOnce(bot, e, { fetch = globalThis.fetch, now = Date.now(), timeoutMs = DEFAULTS.timeoutMs, rateLimitMs = DEFAULTS.rateLimitMs } = {}) {
  const body = JSON.stringify(e);
  const headers = { "content-type": "application/json", "user-agent": `threadhook/${RELAY_VERSION}`, ...signHeaders(bot.style, bot.key, { id: e.eventId, body, now: Date.now() }) };
  try {
    // redirect: "error", so a bearer secret never follows a redirect to some other host
    const r = await fetch(bot.url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    let text = ""; try { text = (await r.text()).slice(0, 2000); } catch {}
    const ok = r.status >= 200 && r.status < 300;
    return { ok, status: r.status, timedOut: r.status === 504, pauseMs: ok ? 0 : rateLimitPause(r.status, text, r.headers && r.headers.get("retry-after"), Date.now(), rateLimitMs),
      retryable: r.status === 408 || r.status === 429 || r.status >= 500 || /rate.?limit|too many|try again/i.test(text) };
  } catch (err) {
    const timedOut = err && (err.name === "TimeoutError" || err.name === "AbortError");
    // only a short code (ECONNREFUSED, ENOTFOUND, ...), never err.message, which can hold the URL
    const why = timedOut ? "timed out" : (err && err.cause && typeof err.cause.code === "string" && /^[A-Z_]+$/.test(err.cause.code) ? err.cause.code : "network error");
    return { ok: false, status: 0, timedOut, retryable: true, pauseMs: 0, why };
  }
}

class Deliverer {
  // isLive(route): whether the route is live right now (default: always); asked before every attempt
  // allow(event): whether its thread may be forwarded right now: true, false (withdraw it) or null (not known yet: wait)
  constructor({ store, bots, fetch = globalThis.fetch, clock = Date.now, timer = setTimeout, clearTimer = clearTimeout, log = () => {}, isLive = () => true, allow = () => true, ...opts }) {
    Object.assign(this, { store, bots: bots || new Map(), fetch, clock, timer, clearTimer, log, isLive, allow, o: { ...DEFAULTS, ...opts } });
    const saved = (store && store.data.delivery) || {};
    this.d = { outbox: saved.outbox || {}, delivered: saved.delivered || {}, dead: saved.dead || {}, withdrawn: saved.withdrawn || {}, pausedUntil: saved.pausedUntil || {}, downUntil: saved.downUntil || {}, lastDelivered: saved.lastDelivered || {} };
    for (const q of Object.values(this.d.outbox)) for (const x of Object.values(q)) { x.e = bareResolved(x.e); if (x.rounds > 0 && x.maybe === undefined) x.maybe = true; } // saved by an older version: no answers go out, and how a try ended isn't known
    this.busy = new Set(); this.again = new Set(); this.timers = new Map(); this.noBot = new Set(); this.idle = Promise.resolve(); this.running = new Map();
    if (store) store.register("delivery", () => this.dump());
  }
  dump() {
    const cut = this.clock() - 14 * 864e5;
    for (const k of ["delivered", "dead", "withdrawn"]) this.d[k] = newest(Object.entries(this.d[k]), cut);
    for (const [r, q] of Object.entries(this.d.outbox)) if (!Object.keys(q).length) delete this.d.outbox[r];
    return this.d;
  }
  save() { if (this.store) this.store.save(); }
  queued(route) { return Object.keys(this.d.outbox[route] || {}).length; }
  // -> true when queued. An event already delivered, or already waiting for this route, is not queued again. Saved before the
  // first attempt; save: false when the caller saves it together with its own state right after (the attempt starts on a timer).
  enqueue(route, e, { save = true } = {}) {
    if (!e.eventId) throw new Error("deliver: event without eventId");
    if (this.d.delivered[e.eventId]) { this.log(`${e.event} ${short(e.eventId)} was already delivered; not sent again`); return false; }
    const q = (this.d.outbox[route] = this.d.outbox[route] || {});
    if (q[e.eventId]) return false;
    q[e.eventId] = { e, since: this.clock(), rounds: 0, refusals: 0, notBefore: 0, timeouts: 0 };
    if (save) this.save();
    this.kick(route, 0);
    return true;
  }
  openingOf(e) { return e.event === "request.resolved" && e.requestId ? eventIdOf({ event: "request.opened", requestId: e.requestId }) : null; }
  // after a restart: every saved wait still holds, so restarting again and again never hammers a bot that is down
  start() { this.recheck(); }
  // look at every queue again (a title changed, or titles are known now)
  recheck() { for (const route of Object.keys(this.d.outbox)) this.kick(route, 0); }
  // change every waiting event that fn returns a new version of (a setting changed); saved before anything is tried again
  rewrite(fn) { let n = 0; for (const q of Object.values(this.d.outbox)) for (const x of Object.values(q)) { const e = fn(x.e); if (e !== x.e) { x.e = e; n++; } } if (n) this.save(); return n; }
  // one line of history for `threadhook report`: ids and outcomes only
  journal(what, route, e, extra = {}) { if (this.store) this.store.journal({ at: this.clock(), what, route, event: e.event, eventId: e.eventId, ...extra }); }
  stop() { for (const h of this.timers.values()) this.clearTimer(h); this.timers.clear(); this.stopped = true; }
  kick(route, ms) {
    if (this.stopped) return;
    const h0 = this.timers.get(route); if (h0) this.clearTimer(h0);
    const h = this.timer(() => { this.timers.delete(route); this.work(route); }, Math.max(0, ms));
    if (h && h.unref) h.unref(); this.timers.set(route, h);
  }
  // resolves when every worker that is running now has stopped (for tests and shutdown)
  async settled() { while (this.running.size) await Promise.all([...this.running.values()]); }
  work(route) {
    if (this.busy.has(route)) { this.again.add(route); return this.running.get(route); }
    this.busy.add(route);
    const p = this.loop(route).catch((err) => this.log(`delivery error for route ${route}: ${err.message}`)).finally(() => {
      this.busy.delete(route); this.running.delete(route);
      if (this.again.delete(route)) this.work(route);
    });
    this.running.set(route, p); return p;
  }
  backoff(rounds) { return rounds <= 1 ? this.o.firstRetryMs : Math.min(this.o.retryMs * 2 ** (rounds - 2), this.o.maxRetryMs); }
  // written to the dead-letter file first, then taken out of the outbox: if the file can't be written, the event stays queued
  // aside: true when it is set aside on purpose (its route was switched off) rather than having failed
  dead(route, item, reason, status, { aside = false } = {}) {
    const { e } = item;
    if (this.store) this.store.deadLetter({ at: new Date(this.clock()).toISOString(), route, reason, ...(aside ? { aside } : {}), lastStatus: status ?? null, rounds: item.rounds, eventId: e.eventId, event: e.event, e });
    delete (this.d.outbox[route] || {})[e.eventId]; this.d.dead[e.eventId] = this.clock();
    this.save(); this.journal(aside ? "set-aside" : "dead-lettered", route, e);
    this.log(`DEAD_LETTER: ${e.event} ${short(e.eventId)} for ${route} not delivered (${reason}); kept in the dead-letter file`);
  }
  // taken out of the outbox because its thread is no longer to be forwarded
  withdraw(route, item) {
    const { e } = item;
    delete (this.d.outbox[route] || {})[e.eventId];
    if (e.event === "request.opened" && !item.maybe) this.d.withdrawn[e.eventId] = this.clock(); // the bot can't have it, so it gets no closing either
    this.save(); this.journal("withdrawn", route, e);
    this.log(`withdrawn: ${e.event} ${short(e.eventId)} for ${route}; its thread is no longer this bot's (the prefix is off its title, it was renamed or moved to another bot, or it is gone)`);
  }
  async loop(route) {
    for (;;) {
      if (this.stopped) return;
      const q = this.d.outbox[route] || {}, items = Object.values(q);
      if (!items.length) return;
      if (!this.isLive(route)) { for (const x of items) this.dead(route, x, "its route is no longer live", null, { aside: true }); return; }
      const barred = items.find((x) => this.allow(x.e, route) === false || this.d.withdrawn[this.openingOf(x.e)]);
      if (barred) { this.withdraw(route, barred); continue; }
      const bot = this.bots.get(route);
      if (!bot) { if (!this.noBot.has(route)) this.log(`route ${route} has ${items.length} event(s) waiting but no bot settings; they wait`); this.noBot.add(route); return; }
      this.noBot.delete(route);
      const now = this.clock(), hold = Math.max(this.d.pausedUntil[route] || 0, this.d.downUntil[route] || 0);
      // deadlines first, whatever the pauses say
      const expired = items.find((x) => (perishable(x.e) && now - x.since > this.o.staleRunEndMs) || now - x.since >= this.o.retryForMs);
      if (expired) { this.dead(route, expired, perishable(expired.e) && now - expired.since < this.o.retryForMs ? "not delivered for an hour" : "not delivered in 24 hours"); continue; }
      if (items.length > this.o.maxQueued) { this.dead(route, items.reduce((a, b) => (b.since < a.since ? b : a)), `more than ${this.o.maxQueued} events were waiting`); continue; }
      // a closing whose opening died goes with it; one whose opening still waits, waits
      const orphan = items.find((x) => this.d.dead[this.openingOf(x.e)]);
      if (orphan) { this.dead(route, orphan, "its question was never delivered"); continue; }
      const waiting = (x) => { const o = this.openingOf(x.e); return (!!o && !!q[o]) || this.allow(x.e, route) === null; };
      // the one tried longest ago first (so one event a bot keeps refusing can't starve the rest), then questions and
      // failures before finishes, then by age
      const due = items.filter((x) => (x.notBefore || 0) <= now && !waiting(x))
        .sort((a, b) => (a.lastTry || 0) - (b.lastTry || 0) || perishable(a.e) - perishable(b.e) || a.since - b.since);
      if (hold > now || !due.length) {
        const next = Math.max(hold, Math.min(...items.filter((x) => !waiting(x)).map((x) => x.notBefore || 0), ...items.map((x) => x.since + (perishable(x.e) ? this.o.staleRunEndMs : this.o.retryForMs) + 1)));
        return this.kick(route, next - now);
      }
      const item = due[0], { e } = item;
      item.rounds++; item.lastTry = now;
      // saved before the try: if threadhook is stopped in the middle of it, the bot may have the event
      const before = !!item.maybe; item.maybe = true; try { this.save(); } catch (err) { this.log(`couldn't save state: ${err.message}`); }
      const r = await postOnce(bot, e, { fetch: this.fetch, now, timeoutMs: this.o.timeoutMs, rateLimitMs: this.o.rateLimitMs });
      const at = this.clock();
      if (!q[e.eventId]) continue; // settled meanwhile
      const what = `${e.event} ${short(e.eventId)} to ${route}`;
      if (r.ok) {
        delete q[e.eventId]; this.d.delivered[e.eventId] = at; this.d.lastDelivered[route] = { eventId: e.eventId, at };
        delete this.d.downUntil[route];
        this.save(); this.journal("acknowledged", route, e, { status: r.status }); this.log(`acknowledged: ${what} -> HTTP ${r.status}${item.rounds > 1 ? ` (try ${item.rounds})` : ""}`); continue;
      }
      if (!(r.timedOut || !r.status || r.status >= 500)) item.maybe = before; // a plain refusal: this try wasn't taken
      this.journal("failed-try", route, e, { status: r.status });
      this.log(`not delivered: ${what} -> ${r.status ? `HTTP ${r.status}` : r.why}${r.status === 401 || r.status === 403 ? " (check this bot's secret and auth style)" : ""} (try ${item.rounds})`);
      if (r.pauseMs) { this.d.pausedUntil[route] = at + r.pauseMs; this.log(`route ${route} is rate limited; nothing is sent to it for ${Math.round(r.pauseMs / 60000)} min`); }
      if (r.timedOut) {
        item.timeouts = (item.timeouts || 0) + 1;
        if (item.timeouts >= this.o.maxTimeouts) {
          if (perishable(e)) { this.dead(route, item, `no answer in time ${item.timeouts} times (it may have arrived)`, r.status); continue; }
          if (at - item.since >= this.o.retryForMs) { this.dead(route, item, "not delivered in 24 hours", r.status); continue; }
          item.notBefore = at + this.o.slowRetryMs; this.save(); continue;
        }
      }
      if (!r.retryable) item.refusals = (item.refusals || 0) + 1; // only refusals count toward the 10, not network errors or 5xx
      if (r.retryable ? at - item.since >= this.o.retryForMs : item.refusals >= this.o.max4xx) {
        this.dead(route, item, r.retryable ? "not delivered in 24 hours" : `refused ${item.refusals} times (HTTP ${r.status})`, r.status); continue;
      }
      item.notBefore = Math.max(at + this.backoff(item.rounds), this.d.pausedUntil[route] || 0);
      // no answer or a 5xx: the bot's end is down, so the other events wait too rather than each timing out in turn
      if (!r.status || r.status >= 500) this.d.downUntil[route] = item.notBefore;
      this.save();
    }
  }
}

module.exports = { Deliverer, postOnce, rateLimitPause, DEFAULTS };
