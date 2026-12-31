// The parts of a live run that tie saved state, routes and delivery together, kept here so tests drive the same code
// the command does.
//   cutoffs: the catch-up window after a restart (none on the very first start: nothing from before it is reported).
//   onKept:  what becomes of a kept event: "queued" (saved for delivery to its bot; "acknowledged" comes later, from the bot's
//            2xx), "shadow" (its route isn't live), "before-live" (it
//            happened before its route went live: nothing decided while a route was in shadow is ever sent) or
//            "approvals-off" (approvals are not sent yet; their closings then follow as not sent).
//   markLive: notes when each route went live; a route set back to shadow forgets it, so the next flip starts fresh.
//   attach:  ties the watcher in, so a title that loses its prefix stops what is still waiting too.
//   history: writes a watcher decision into the history that `threadhook report` reads.
"use strict";
const { Deliverer } = require("./deliver");
const { downEvent, withoutReply, END_EVENTS } = require("./normalize");

const MIN = 60000;
const CATCH_UP_MIN = 30, FAILURE_CATCH_UP_MIN = 1440, ALIVE_SLACK_MIN = 2;

// from the last time it was connected (minus 2 minutes), never before the first start; finishes at most 30 minutes back,
// failures, cancels and questions at most a day
function cutoffsFor(meta, startedAt, fresh) {
  if (fresh) return null;
  const base = Math.max((meta.lastAlive || meta.firstStartedAt) - ALIVE_SLACK_MIN * MIN, meta.firstStartedAt);
  const failedSince = Math.max(base, startedAt - FAILURE_CATCH_UP_MIN * MIN);
  return { since: Math.max(base, startedAt - CATCH_UP_MIN * MIN), failedSince, reqSince: failedSince };
}

function liveParts({ store, bots, log = () => {}, clock = Date.now, deliverOpts = {} }) {
  const m = store.meta;
  let current = null; // the routes in force now
  const isLive = (name) => !!(current && current.routes.some((r) => r.name === name && r.live));
  const deliverer = new Deliverer({ store, bots: bots || new Map(), log, clock, isLive, ...deliverOpts });
  const markLive = (routes) => {
    current = routes;
    for (const r of routes.routes) { if (r.live) m.liveSince[r.name] = m.liveSince[r.name] || clock(); else delete m.liveSince[r.name]; }
    for (const name of Object.keys(m.liveSince)) if (!routes.routes.some((r) => r.name === name)) delete m.liveSince[name]; // removed
    // finishText "none" also counts for what was already waiting
    if (routes.finishText === "none") deliverer.rewrite((e) => (END_EVENTS.has(e.event) && e.lastReply ? withoutReply(e) : e));
    for (const name of Object.keys(deliverer.d.outbox)) if (!isLive(name)) deliverer.kick(name, 0); // what a disabled route still had waiting is set aside
  };
  const onKept = (e, r, at) => {
    if (!r.live || !isLive(r.route)) return "shadow";
    if (!(at >= (m.liveSince[r.route] || Infinity))) return "before-live";
    if (e.eventKind === "approval") return "approvals-off";
    deliverer.enqueue(r.route, JSON.parse(JSON.stringify(e)), { save: false }); // the watcher saves it with the opening's route, before the attempt
    return "queued";
  };
  const attach = (w) => { deliverer.allow = (e, route) => w.mayForward(e, route); w.onTitles = () => deliverer.recheck(); };
  const history = (x) => store.journal({ at: clock(), what: x.verdict === "skip" ? "skipped" : x.delivery === "queued" ? "queued" : "not-sent", route: x.route || null, reason: x.verdict === "skip" ? x.reason : x.delivery || null, event: x.event, eventId: x.eventId });
  // threadhook is cut off (or, with ok, has been fine for a while): one threadhook.down event per outage to routes.json's
  // alertRoute, when that is set and live. It waits in the same outbox as everything else, so it survives a restart.
  const outage = (why, machine) => {
    if (why === null) { if (m.down) { delete m.down; store.save(); } return; }
    if (m.down) return;
    m.down = { since: clock(), why }; const to = current && current.alertRoute;
    if (to && isLive(to)) { const e = downEvent({ machine, now: clock() }, m.down.since, why); e.route = to; deliverer.enqueue(to, e, { save: false }); store.journal({ at: clock(), what: "queued", route: to, event: e.event, eventId: e.eventId }); }
    store.save(); log(`DOWN: ${why}${to ? ` (telling ${to})` : ""}`);
  };
  return { deliverer, markLive, onKept, attach, history, outage };
}

// the next catch-up watermark: never backwards, never past the oldest thing not yet dealt with (pending: a time, null for
// nothing outstanding, -Infinity while a catch-up read is still to be retried: then it doesn't move)
function nextAlive(lastAlive, pending, now) {
  if (pending === -Infinity) return lastAlive || 0;
  return Math.max(lastAlive || 0, pending === null || pending === undefined ? now : Math.min(now, pending));
}

module.exports = { cutoffsFor, liveParts, nextAlive, CATCH_UP_MIN };
