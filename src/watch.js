// Follows T3's shell stream and decides which values are new events. Network and output are passed in,
// so tests can drive it with recorded stream values.
// Run-end and question tracking ported from T3 Tots v1.5.1 tools/t3listen (MIT, Copyright (c) 2026 Deepusleepy). See NOTICE.
//
// Resume safety (new here): the first snapshot after start is a baseline. With no saved
// state (the very first start, or a dry run), nothing that ended or opened before `startedAt` is ever reported, on the first
// connect or any reconnect, and a question already open at start is never reported, nor its closing.
// Catch-up, after a restart AND after every reconnect: each thread that changed since the saved checkpoint (the last time
// threadhook was connected and up to date, minus 2 minutes) is read, and every run that ended and every question that opened
// since then is reported, oldest first, if it wasn't already. Finishes at most 30 minutes back; failures, cancels and
// questions at most a day. Every live update that changes a thread's runs reads its history the same way, so a run that was
// never seen running is reported too. The cutoffs come from recut(), worked out again for each connection. Saved run and event ids make
// sure nothing is reported twice.
// A run T3 shows as over but whose record isn't whole yet (no final status, no end time, or unreadable) is pending work: saved,
// looked at every 15 s for 10 minutes, then every 10 minutes for a day, and then written to the dead-letter file.
//
// Filters and routes: every event goes through filter.decide and routes.matchRoute at the one emit point, so
// the tracking above sees every thread whatever the filters say. What is printed: a kept event in full plus
// verdict/reason/route; a skipped one as its id, kind and one-word reason only (never its title or text). A closing
// keeps its opening's route, and only when the opening was kept.
// Open questions (with their opening's route), held "still working" finishes, unfinished run ends and the ids already decided
// are saved when a store is passed in, so a restart keeps them. No title is remembered: whether a thread may be forwarded, and
// to which bot, is always judged by its title now (mayForward), also for what is held here or waiting for delivery.
// Sending: a kept event with a route goes to onKept, which says what became of it ("queued" = saved for delivery,
// "shadow" = the route isn't live, "before-live" = it happened before the route went live). A closing is sent only when its
// opening was.
"use strict";
const N = require("./normalize");
const F = require("./filter");
const { matchRoute } = require("./routes");
const { newest } = require("./state");
const { clean } = require("./redact");

const LOOKS = 4, LOOK_MS = 1500, RELOOK_MS = 15000, RELOOKS = 40; // re-look every 15 s for up to 10 minutes, like T3 Tots
const SLOW_RELOOK_MS = 10 * 60000, GIVE_UP_MS = 864e5, DAY = 864e5; // then every 10 minutes, for a day in all
const whole = (r) => !!N.END[r.status] && Number.isFinite(Date.parse(r.completedAt));
const TITLE_LAG_MS = 30000; // a thread read can trail the stream: just after [GB] was put on, a read without it is an old one
const HOLD_MS = 2 * 60 * 60 * 1000; // a "still working" finish is sent anyway after 2 hours if its thread starts no new run

class Watcher {
  constructor({ readThread, emit, log = () => {}, machine, startedAt = Date.now(), verbose = false, clock = Date.now, sleep, home, onStop = () => {}, relookMs = RELOOK_MS, timer = setTimeout,
    titlePrefix = null, routes = null, holdMs = HOLD_MS, store = null, cutoffs = null, recut = null, onKept = null, onTitles = () => {} }) {
    Object.assign(this, { readThread, emitFn: emit, log, machine, startedAt, verbose, clock, home, onStop, relookMs, timer, titlePrefix, routes, holdMs, store, onKept, recut, onTitles });
    // since: finishes; failedSince: failures and cancels; reqSince: questions. Without saved state all three are the start.
    this.cut = { since: startedAt, failedSince: startedAt, reqSince: startedAt, ...(cutoffs || {}) };
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.projects = new Map(); this.threads = new Map(); // id -> title / { title, projectId }
    this.runSeen = new Map(); // threadId -> { status, activeRunId, latestRunId } last seen
    this.pending = new Map(); // threadId -> pending request id last seen (null = none)
    this.opened = new Map(); // requestId -> { threadId } for questions/approvals this process reported
    this.ignored = new Set(); // requests that opened before start: never reported, nor their closing
    this.reported = new Map(); // run id -> when it was decided (reported, or settled as too old)
    this.emitted = new Map(); // event id -> when it was decided, so nothing goes out twice
    this.relooks = new Map(); // "end:<runId>" / "req:<requestId>" / "catchup:<threadId>" -> looks so far
    this.armed = new Set(); // the same keys, while a re-look is scheduled
    this.titles = new Map(); // thread id -> newest title T3 has sent, noted the moment it arrives (before the queue gets to it)
    this.homes = new Map(); // thread id -> its T3 project id, noted the same way
    this.left = new Map(); // thread id -> the title it had when it was seen being archived or deleted
    this.tagged = new Map(); // thread id -> when the prefix was put on its title while threadhook watched
    this.fresh = false; // titles are current: false until this connection's first snapshot, and again when it drops
    this.pendingEnds = new Map(); // run id -> { threadId, since, cut } for a run end whose record isn't whole yet (saved)
    this.keptOpenings = new Map(); // request id -> { route, by, live, sent } of a kept opening: only its closing is kept, to the same route
    this.lastEnd = new Map(); // threadId -> latest run end time seen
    this.held = new Map(); // eventId -> { e, threadId, runId, heldAt, until } for a "still working" finish waiting on the 2-hour timer
    this.baselined = false; this.stopped = false; this.chain = Promise.resolve();
    this.queued = new Map(); this.relookSince = new Map(); this.catchUpLeft = new Set(); this.unarmed = new Set();
    this.resumed = !!(store && !store.fresh && store.data.watch);
    if (this.resumed) this.restore(store.data.watch);
    if (store) store.register("watch", () => this.dump());
  }
  // ---------- saved state ----------
  dump() {
    const cut = this.clock() - 14 * DAY;
    return { reported: newest(this.reported, cut), emitted: newest(this.emitted, cut), pendingEnds: Object.fromEntries(this.pendingEnds),
      opened: Object.fromEntries(this.opened), keptOpenings: Object.fromEntries(this.keptOpenings),
      held: Object.fromEntries([...this.held].map(([id, h]) => [id, { e: h.e, threadId: h.threadId, runId: h.runId, heldAt: h.heldAt, until: h.until }])) };
  }
  restore(w) {
    const m = (o) => new Map(Object.entries(o || {}));
    // (an older version also saved the threads once seen with the prefix and their routes: no longer used)
    this.reported = m(w.reported); this.emitted = m(w.emitted); this.pendingEnds = m(w.pendingEnds);
    this.opened = m(w.opened); this.keptOpenings = m(w.keptOpenings);
    // restored holds are armed only after the first snapshot has shown whether their thread moved on (see baseline)
    for (const [id, h] of Object.entries(w.held || {})) this.held.set(id, h);
    this.unarmed = new Set(this.held.keys());
    this.log(`resumed saved state: ${this.held.size} held finish(es), ${this.opened.size} open question(s), ${this.pendingEnds.size} unfinished run end(s)`);
  }
  persist() { this.dirty = false; if (this.store) this.store.save(); }
  ctx() { return { machine: this.machine, projectTitle: (id) => this.projects.get(id), now: this.clock(), home: this.home }; }
  note(msg) { if (this.verbose) this.log(msg); }
  // every stream value and every re-look goes through this one queue, in arrival order
  enqueue(fn) {
    const tok = {}; this.queued.set(tok, this.clock());
    const p = this.chain.then(fn).finally(() => this.queued.delete(tok)); this.chain = p.catch((err) => this.log(`error: ${err.message}`)); return p;
  }
  // The catch-up watermark may only move up to the oldest stream value or re-look not yet dealt with, and not at all while a
  // catch-up thread read is still to be retried. -> a time (ms), or null when nothing is outstanding; Infinity-safe.
  oldestPending() {
    if (this.catchUpLeft.size) return -Infinity;
    // an unfinished run end is saved by itself, so it doesn't hold the watermark back
    const times = [...this.queued.values(), ...[...this.relookSince].filter(([k]) => !(k.startsWith("end:") && this.pendingEnds.has(k.slice(4)))).map(([, at]) => at)];
    return times.length ? Math.min(...times) : null;
  }
  push(v, first) { this.noteTitles(v, first); return this.enqueue(() => this.onValue(v, first)); }
  // ---------- may this thread be forwarded right now? ----------
  noteTitles(v, first = false) {
    const list = v && v.kind === "snapshot" ? (v.snapshot && Array.isArray(v.snapshot.threads) && v.snapshot.threads) || [] : null;
    const whole = !!(list && first && !N.snapshotProblems(v.snapshot).length); // only a connection's first list, in good shape, says which threads are gone
    const rows = list ? list : v && v.kind === "thread.updated" && v.thread ? [v.thread] : [], was = this.titles;
    if (whole) { this.titles = new Map(); this.homes = new Map(); this.fresh = true; } // a thread it leaves out is gone
    let changed = whole;
    for (const t of rows) {
      if (!t || typeof t.title !== "string") continue;
      const old = was.get(t.id); if (old !== t.title || this.homes.get(t.id) !== t.projectId) changed = true;
      if (old !== undefined && !F.hasPrefix(old, this.titlePrefix) && F.hasPrefix(t.title, this.titlePrefix)) this.tagged.set(t.id, this.clock());
      this.titles.set(t.id, t.title); this.homes.set(t.id, t.projectId); this.left.delete(t.id);
    }
    if (changed) this.onTitles();
  }
  // a thread read that shows the prefix gone, before the stream says so
  noteRead(id, title) {
    if (typeof title !== "string" || F.hasPrefix(title, this.titlePrefix) || !F.hasPrefix(this.titles.get(id), this.titlePrefix)) return;
    if (this.clock() - (this.tagged.get(id) ?? -Infinity) < TITLE_LAG_MS) return;
    this.titles.set(id, title); this.onTitles();
  }
  // the connection to T3 dropped: a title may change unseen, so nothing with a title or text goes out until the next snapshot
  offline() { this.fresh = false; }
  titleOf(id) { return this.titles.get(id) ?? this.left.get(id); }
  // May this event go out to this bot right now? -> true; false (the title no longer has the prefix, the thread is gone, or it
  // belongs to another bot by now); or null: not known until T3's next snapshot.
  // A closing carries no title or text and only ever follows an opening that was sent, so it always may.
  mayForward(e, route) {
    if (!this.titlePrefix || !e.threadId || e.event === "request.resolved" || e.event === "test") return true;
    if (!this.fresh) return null;
    const title = this.titleOf(e.threadId); if (!F.hasPrefix(title, this.titlePrefix)) return false;
    if (!route || !this.routes) return true;
    const owner = matchRoute({ projectId: this.homes.get(e.threadId) ?? e.projectId, title }, this.routes); return !!owner && owner.route === route;
  }
  // the event with its thread's newest title and project, redacted like everything else in it
  latest(e) {
    if (e.event === "request.resolved" || !e.threadId) return e;
    const raw = this.titleOf(e.threadId), title = raw ? clean(raw, this.home) : e.title, projectId = this.homes.get(e.threadId) ?? e.projectId;
    if (title === e.title && projectId === e.projectId) return e;
    const name = this.projects.get(projectId), b = { ...e, title, projectId, project: projectId === e.projectId ? e.project : name ? clean(name, this.home) : null };
    return { ...b, text: N.summary(b) };
  }
  // every event, kept or not, passes here once; extra.reply is a finished run's own full reply, for the filters
  emit(e, extra = {}) {
    if (this.stopped || this.emitted.has(e.eventId)) return; this.emitted.set(e.eventId, this.clock());
    e = this.latest(e);
    const d = F.decide(e, { titlePrefix: this.titlePrefix, titleNow: this.titleOf(e.threadId), reply: extra.reply,
      starterExact: extra.starterExact, openingKept: !!e.requestId && this.keptOpenings.has(e.requestId) });
    this.out(e, (d.keep || d.held) && extra.tooLate ? { keep: false, reason: "too-late" } : d); // too late now is too late in two hours
  }
  out(e, d, decidedAt) {
    // a newer end in a thread replaces an older held finish (the newer one is decided on its own); a late look at an older
    // run never replaces a newer one
    if (N.END_EVENTS.has(e.event)) {
      const at = Date.parse(e.completedAt) || 0;
      if (at > (this.lastEnd.get(e.threadId) || 0)) this.lastEnd.set(e.threadId, at);
      for (const [id, h] of [...this.held]) if (h.threadId === e.threadId && h.runId !== e.runId && (Date.parse(h.e.completedAt) || 0) <= at) { this.held.delete(id); this.note(`held finish ${id} dropped: a newer run in its thread ended`); }
      if (d.held && at < (this.lastEnd.get(e.threadId) || 0)) d = { ...d, held: false }; // older than a run already seen ending: not held
    }
    const opening = e.event === "request.resolved" ? this.keptOpenings.get(e.requestId) : undefined;
    const r = !d.keep || e.event === "test" ? null : opening !== undefined ? opening && this.live(opening) : this.routeFor(e);
    if (d.keep && this.routes && !r && e.event !== "test") d = { keep: false, reason: "no-route" }; // with routes set, an event no route owns isn't sent
    if (d.held) this.hold(e);
    if (!d.keep) {
      if (e.event === "request.resolved") this.keptOpenings.delete(e.requestId);
      const owner = e.event === "test" ? null : matchRoute(e, this.routes); // whose it would have been, for the report
      this.emitFn({ verdict: "skip", reason: d.reason, event: e.event, eventKind: e.eventKind, eventId: e.eventId, sentAt: e.sentAt, ...(owner ? { route: owner.route } : {}),
        ...(d.pattern ? { pattern: d.pattern } : {}), ...(d.held ? { held: true } : {}), ...(d.notes ? { notes: d.notes } : {}) });
      return this.persist();
    }
    if (this.routes && this.routes.finishText === "none" && N.END_EVENTS.has(e.event)) e = N.withoutReply(e); // routes.json's switch
    e.route = r ? r.route : null;
    // a closing is sent only when its opening was; anything else by its route (onKept says if it was live then)
    const delivery = !this.onKept || !r ? undefined : opening && !opening.sent ? "shadow" : this.onKept(e, r, decidedAt ?? this.decidedAt(e));
    if (e.event === "request.opened") this.keptOpenings.set(e.requestId, r && { route: r.route, by: r.by, live: r.live, sent: delivery === "queued" });
    if (e.event === "request.resolved") this.keptOpenings.delete(e.requestId);
    this.emitFn({ ...e, verdict: "keep", reason: d.reason, routeBy: r ? r.by : null, ...(r ? { routeLive: r.live } : {}), ...(delivery ? { delivery } : {}),
      ...(d.pattern ? { pattern: d.pattern } : {}), ...(d.notes ? { notes: d.notes } : {}) });
    this.persist();
  }
  // when the event happened, for the "only what happened after the route went live" rule
  decidedAt(e) { const t = Date.parse(e.completedAt || e.createdAt || e.resolvedAt); return Number.isFinite(t) ? t : this.clock(); }
  // a route's current live setting (it may have changed since an opening was routed)
  live(r) { const cur = this.routes && this.routes.routes.find((x) => x.name === r.route); return cur ? { ...r, live: cur.live } : r; }
  // project id first, else by the title as it is now
  routeFor(e) { return matchRoute(e, this.routes); }
  // "still working" finish: kept anyway after holdMs unless its thread starts a new run first
  hold(e) {
    const now = this.clock();
    this.held.set(e.eventId, { e, threadId: e.threadId, runId: e.runId, heldAt: now, until: now + this.holdMs });
    this.armHold(e.eventId, this.holdMs);
  }
  armHold(id, ms) {
    const h = this.timer(() => this.enqueue(() => {
      const held = this.held.get(id); if (!held || this.stopped) return;
      // judged by when the run ended, like any finish: one that ended before its route went live is never sent
      // and by its title now: one whose [GB] was taken off in the meantime is not sent; with T3 away, it waits
      const may = this.mayForward(held.e); if (may === null) return this.armHold(id, 60000);
      this.held.delete(id); this.out({ ...this.latest(held.e), sentAt: new Date(this.clock()).toISOString() }, may ? { keep: true, reason: "held-timeout" } : { keep: false, reason: "no-prefix" });
    }), ms);
    if (h && h.unref) h.unref();
  }
  shapeChanged(where) { if (this.stopped) return; this.stopped = true; this.log(`T3_SHAPE_CHANGED: T3's data is missing ${where.join(", ")}; stopping rather than guess`); this.onStop(where); }
  // look again in a while; fn runs in the queue. After a day it is given up on, and that is never silent. about: { t, runId?,
  // requestId? }; unlisted: T3 can be read but doesn't list it, so it is let go after the first 10 minutes (e.g. a queued
  // message that was taken back)
  later(key, fn, about, { unlisted = false } = {}) {
    if (this.armed.has(key)) return;
    const n = this.relooks.get(key) || 0, since = this.relookSince.get(key) ?? this.clock(); this.relookSince.set(key, since);
    if (unlisted && n >= RELOOKS) { this.settle(key); this.log(`T3's data never caught up on ${key.slice(0, 60)}; not looking any more`); return; }
    if (this.clock() - since >= GIVE_UP_MS) {
      try { return this.giveUp(key, about); } catch (err) { this.log(`couldn't write a dead letter (${err.code || "error"}); trying again later`); } // it stays pending
    }
    this.relooks.set(key, n + 1); this.armed.add(key);
    const h = this.timer(() => { this.armed.delete(key); return this.enqueue(fn); }, n < RELOOKS ? this.relookMs : SLOW_RELOOK_MS); if (h && h.unref) h.unref();
  }
  settle(key) {
    this.relooks.delete(key); this.relookSince.delete(key); this.catchUpLeft.delete(key);
    // not saved here: the caller saves it together with what became of the run, so no crash in between can lose it
    if (key.startsWith("end:") && this.pendingEnds.delete(key.slice(4))) this.dirty = true;
  }
  // a day of looking and T3 still has no whole record: say so, and leave a dead letter when a live bot would have got it
  giveUp(key, { t, runId = null, requestId = null }) {
    const now = this.current(t), row = { threadId: t.id, projectId: now.projectId, title: this.titleOf(t.id) ?? now.title }, r = this.routeFor(row);
    this.log(`T3_RECORD_INCOMPLETE: after a day T3 still has no whole record of ${key.slice(0, 80)}${r ? ` (${r.route})` : ""}; not sent`);
    if (this.store && r && r.live && this.mayForward(row) !== false) { // written before the run stops being pending
      const event = requestId ? "request.opened" : runId ? "thread.ended" : "thread.unreadable", ids = { event, threadId: t.id, ...(runId ? { runId } : {}), ...(requestId ? { requestId } : {}) };
      this.store.deadLetter({ at: new Date(this.clock()).toISOString(), route: r.route, reason: "T3 never gave a whole record of it", lastStatus: null, rounds: 0, eventId: N.eventIdOf({ ...ids, sentAt: t.id }), event, e: ids });
    }
    this.settle(key); if (runId) this.reported.set(runId, this.clock());
    this.persist();
  }
  // one thread read; null when the thread is gone, undefined when it couldn't be read (logged)
  async read(id) {
    try { const p = await this.readThread(id); if (p) { const bad = N.threadProblems(p); if (bad.length) { this.shapeChanged(bad); return undefined; } if (p.thread) this.noteRead(id, p.thread.title); } return p; }
    catch (err) { if (err.code === "T3_SHAPE_CHANGED") this.shapeChanged(err.where || [err.message]); else this.log(`couldn't read thread ${id.slice(0, 40)}: ${err.message}`); return undefined; }
  }

  async onValue(v, first) {
    if (this.stopped || !v) return;
    if (v.kind === "snapshot") {
      for (const p of (v.snapshot && v.snapshot.projects) || []) this.projects.set(p.id, p.title);
      if (!first) return; // later snapshots on the same connection only refresh project names
      const bad = N.snapshotProblems(v.snapshot); if (bad.length) return this.shapeChanged(bad);
      if (this.recut) this.cut = this.recut(); // each connection catches up from the saved checkpoint
      if (!this.baselined) { // first connect: remember where everything stands
        for (const t of v.snapshot.threads) { this.remember(t); this.pending.set(t.id, t.pendingRuntimeRequest ? t.pendingRuntimeRequest.id : null); }
        this.baselined = true; this.onTitles(); // titles are known now: what waited for that can go, or is withdrawn
        const iso = (ms) => new Date(ms).toISOString();
        this.log(`watching ${v.snapshot.threads.length} threads (${[...this.runSeen.values()].filter(N.isActive).length} running, ${[...this.pending.values()].filter(Boolean).length} with an open question); ` +
          (this.resumed ? `catching up on finishes since ${iso(this.cut.since)}, failures and questions since ${iso(this.cut.failedSince)}` : `nothing from before ${iso(this.startedAt)} is reported`));
        // a question that opened since the cutoff is new; older ones are dropped by their createdAt. A saved open question
        // whose thread is gone, or no longer has it open, gets its closing.
        const live = new Map(v.snapshot.threads.map((t) => [t.id, t]));
        for (const [id, s] of [...this.opened]) if (!live.has(s.threadId)) this.resolve(s.threadId, id, null, "archived-or-deleted");
        const savedOpen = new Set([...this.opened.values()].map((s) => s.threadId));
        for (const t of v.snapshot.threads) if (t.pendingRuntimeRequest || savedOpen.has(t.id)) await this.reconcile(t, t.pendingRuntimeRequest ? t.pendingRuntimeRequest.id : null);
        if (this.resumed) await this.catchUp(v.snapshot.threads);
        // run ends that weren't whole yet when it stopped
        for (const [runId, x] of [...this.pendingEnds]) { const t = live.get(x.threadId); if (t) await this.reportEnd(t, runId); else { this.settle(`end:${runId}`); this.log(`run ${runId.slice(-12)}: its thread is gone; not looking any more`); } }
        // restored holds: dropped if their thread is gone or has had a newer run since; the rest get their remaining time
        for (const id of [...this.unarmed]) {
          const h = this.held.get(id), t = live.get(h && h.threadId); this.unarmed.delete(id); if (!h) continue;
          if (!t || (t.latestRunId && t.latestRunId !== h.runId) || t.activeRunId) { this.held.delete(id); this.note(`held finish ${id} dropped: its thread moved on while threadhook was down`); continue; }
          this.armHold(id, Math.max(0, (h.until || this.clock()) - this.clock()));
        }
        this.persist();
        return;
      }
      // reconnect: everything that ended or was asked while the stream was down, in new threads too, oldest first; then the
      // same look at each thread that a live update gets
      const live = new Set(v.snapshot.threads.map((t) => t.id)), before = new Map(v.snapshot.threads.map((t) => [t.id, this.remember(t)]));
      await this.catchUp(v.snapshot.threads);
      for (const t of v.snapshot.threads) { if (this.stopped) return; await this.afterUpdate(t, before.get(t.id)); }
      for (const [id, s] of [...this.opened]) if (!live.has(s.threadId)) this.resolve(s.threadId, id, null, "archived-or-deleted");
      return;
    }
    if (v.kind === "project.updated" && v.project) { this.projects.set(v.project.id, v.project.title); return; }
    if (v.kind === "thread.updated" && v.thread) {
      const bad = N.threadRowProblems(v.thread); if (bad.length) return this.shapeChanged(bad);
      if (v.location === "archive") { this.closeAll(v.thread.id, "archived"); this.forget(v.thread.id); return; }
      return this.onThread(v.thread);
    }
    if (v.kind === "thread.removed") { this.closeAll(v.threadId, "deleted"); this.forget(v.threadId); }
  }

  remember(t) {
    this.threads.set(t.id, { title: t.title, projectId: t.projectId });
    if (this.titlePrefix && !F.hasPrefix(t.title, this.titlePrefix)) for (const [id, h] of [...this.held]) if (h.threadId === t.id) { this.held.delete(id); this.log(`held finish ${id} dropped: its thread's title no longer starts with the prefix`); this.persist(); }
    // a new run actually running in a thread with a held finish: the held one is dropped (the new run reports itself).
    // A run only queued doesn't count: it may be removed before it starts.
    const running = t.activeRunId || (N.isActive(t) ? t.latestRunId : null);
    if (running) for (const [id, h] of [...this.held]) if (h.threadId === t.id && running !== h.runId) { this.held.delete(id); this.note(`held finish ${id} dropped: its thread started a new run`); this.persist(); }
    const prev = this.runSeen.get(t.id); this.runSeen.set(t.id, { status: t.status, activeRunId: t.activeRunId || null, latestRunId: t.latestRunId || null });
    return prev;
  }
  forget(id) {
    const title = this.titles.get(id); if (title !== undefined) { this.left.set(id, title); if (this.left.size > 1000) this.left.delete(this.left.keys().next().value); }
    for (const m of [this.runSeen, this.pending, this.threads, this.titles, this.homes, this.tagged]) m.delete(id);
  }
  threadOf(id) { const m = this.threads.get(id) || {}; return { id, title: m.title, projectId: m.projectId }; }

  async onThread(t) {
    const prev = this.remember(t);
    if (this.baselined) await this.afterUpdate(t, prev);
  }
  async afterUpdate(t, prev) {
    // its runs changed: read its history, so nothing that ended in between is missed, whatever the updates showed or skipped
    if (!prev || ["status", "activeRunId", "latestRunId"].some((k) => (prev[k] || null) !== (t[k] || null))) {
      const p = await this.read(t.id); if (this.stopped) return;
      if (p) await this.runsIn(t, p); else if (p === undefined) this.catchUpLater(t);
    }
    // then the run this update is about, when the history doesn't show its end yet
    await this.checkFinish(t, prev);
    if (t.latestRunId && !N.isBusy(t) && (!prev || (t.latestRunId !== prev.latestRunId && t.latestRunId !== prev.activeRunId))) await this.reportEnd(t, t.latestRunId);
    const now = t.pendingRuntimeRequest ? t.pendingRuntimeRequest.id : null, before = this.pending.has(t.id) ? this.pending.get(t.id) : null;
    this.pending.set(t.id, now);
    const tracked = [...this.opened.values()].filter((s) => s.threadId === t.id).length;
    if (now !== before || tracked > 1 || (tracked === 1 && !now)) await this.reconcile(t, now);
  }

  // ---------- run ends ----------
  async checkFinish(t, prev) {
    if (!prev || !N.isActive(prev)) return; // only a run we saw running or starting
    const now = t.activeRunId || null;
    if (prev.activeRunId && prev.activeRunId === now) return; // same run still going
    if (!prev.activeRunId && N.isBusy(t)) return; // still starting
    await this.reportEnd(t, prev.activeRunId);
  }
  // after a restart or a reconnect: every run that ended and every question that opened in a thread updated since the failure
  // cutoff, oldest first, if not decided already
  async catchUp(threads) {
    let late = 0; const undated = threads.filter((t) => !Number.isFinite(Date.parse(t.updatedAt))).length;
    if (undated) this.log(`T3 sent ${undated} thread(s) without a usable updatedAt; they are read as if they had changed`);
    for (const t of threads) if (!(Date.parse(t.updatedAt) < this.cut.failedSince)) { if (this.stopped) return; late += await this.catchUpThread(t); }
    if (late) { this.log(`catch-up: ${late} finish(es) from more than ${Math.round((this.clock() - this.cut.since) / 60000)} minutes ago not sent`); this.persist(); }
  }
  // one thread: a running one too (an earlier run may have failed while threadhook was down; its own end is reported live).
  // A read that fails is tried again later, and until it works the catch-up watermark doesn't move. -> how many were too old
  async catchUpThread(t) {
    const p = await this.read(t.id); if (this.stopped) return 0;
    if (p === undefined) { this.catchUpLater(t); return 0; }
    let late = 0;
    if (p) {
      late = await this.runsIn(t, p); if (this.stopped) return late;
      // the list shows the thread at rest while its history doesn't show how its latest run ended: T3's record is behind
      const r = t.latestRunId && (p.runs || []).find((x) => x.id === t.latestRunId);
      if (t.latestRunId && !N.isBusy(t) && !this.reported.has(t.latestRunId) && (!r || (r.startedAt && !N.END[r.status])) && (await this.reportEnd(this.current(t), t.latestRunId, p)) === "late") late++;
      if (this.stopped) return late;
      // any other run that isn't the one going now and shows no end is pending too, as when the live path sees the active run
      // change: it ended while threadhook was away. Only one started since a day before the failure cutoff.
      const now = this.current(t), going = now.activeRunId || (N.isBusy(now) ? t.latestRunId : null);
      for (const x of p.runs || []) {
        if (x.id === going || !x.startedAt || N.END[x.status] || this.reported.has(x.id) || this.pendingEnds.has(x.id) || !(Date.parse(x.startedAt) >= this.cut.failedSince - DAY)) continue;
        if ((await this.reportEnd(this.current(t), x.id, p)) === "late") late++;
        if (this.stopped) return late;
      }
      this.requestsIn(t, p);
    }
    this.settle(`catchup:${t.id}`); // only now: until then the watermark stays put
    return late;
  }
  // the thread couldn't be read: read its history later, and hold the watermark until that worked
  catchUpLater(t) {
    const key = `catchup:${t.id}`; this.catchUpLeft.add(key);
    this.later(key, () => this.catchUpThread(this.current(t)).then((n) => { if (n) this.log(`catch-up: ${n} finish(es) too old to send`); }), { t });
  }
  // every run in this history that ended since the cutoff and wasn't decided yet, oldest first. -> how many were too old
  async runsIn(t, p) {
    let late = 0;
    // ended since the cutoff; or over with no end time yet, when it started recently enough to have been running since then
    const since = this.cut.failedSince, recent = (r) => Date.parse(r.startedAt) >= (r.id === t.latestRunId ? since - DAY : since);
    const ended = (p.runs || []).filter((r) => r.startedAt && !this.reported.has(r.id) && (this.pendingEnds.has(r.id) || (N.END[r.status] && (whole(r) ? Date.parse(r.completedAt) >= since : recent(r)))))
      .sort((a, b) => (a.ordinal || 0) - (b.ordinal || 0));
    for (const r of ended) { if (await this.reportEnd(this.current(t), r.id, p) === "late") late++; if (this.stopped) return late; }
    return late;
  }
  // T3 shows this run as over but its record can't be read or isn't whole yet: saved as unfinished, and looked at again
  notYet(t, runId, why, opts) {
    const key = `end:${runId || t.id}`;
    if (runId && !this.pendingEnds.has(runId)) { this.pendingEnds.set(runId, { threadId: t.id, since: this.clock(), cut: { since: this.cut.since, failedSince: this.cut.failedSince } }); this.persist(); }
    if (runId && !this.relookSince.has(key)) this.relookSince.set(key, this.pendingEnds.get(runId).since);
    this.note(`run ${String(runId).slice(-12)} in ${t.id.slice(0, 40)}: ${why}; looking again shortly`);
    this.later(key, () => this.reportEnd(this.current(t), runId), { t, runId }, opts);
  }
  // -> "late" when it ended too long ago to be sent. What became of the run is saved in one go: its decision, its place in the
  // outbox, and that it is no longer pending
  async reportEnd(t, runId, snap) { try { return await this.endOf(t, runId, snap); } finally { if (this.dirty) this.persist(); } }
  async endOf(t, runId, snap) {
    const key = `end:${runId || t.id}`;
    if (runId && this.reported.has(runId)) return this.settle(key);
    if (runId && (this.runSeen.get(t.id) || {}).activeRunId === runId) return this.settle(key); // T3 has it running (again): its end will come
    let p, run;
    if (this.armed.has(key)) { // a look is already planned: only a whole record is news
      const r = snap && (snap.runs || []).find((x) => x.id === runId); if (!r || (r.startedAt && !whole(r))) return;
    }
    for (let i = 0; i < LOOKS; i++) { // the thread read can trail the stream by a moment, or fail once
      p = snap || await this.read(t.id); snap = null; if (this.stopped) return;
      if (p === null) { this.settle(key); return this.note(`run end not reported: thread ${t.id.slice(0, 40)} is gone`); }
      run = p && runId && (p.runs || []).find((x) => x.id === runId);
      if (p && (!runId || (run && (!run.startedAt || whole(run))))) break;
      if (i < LOOKS - 1) await this.sleep(LOOK_MS);
    }
    if (!p) return this.notYet(t, runId, "not readable yet"); // look again later rather than lose it
    if (runId && !run) return this.notYet(t, runId, "not listed yet", { unlisted: true });
    const { e, skip, final, incomplete, runId: which, reply, starterExact } = N.runEnd(t, p, runId, this.ctx());
    if (incomplete) { if (this.reported.has(which)) return this.settle(key); if (which !== runId) this.settle(key); return this.notYet(t, which, skip); }
    const cut = (this.pendingEnds.get(e ? e.runId : runId) || {}).cut || this.cut; // judged as it would have been when it was first seen
    this.settle(key);
    if (!e) { if (final && runId) { this.reported.set(runId, this.clock()); this.persist(); } return this.note(`run end in ${t.id.slice(0, 40)} not reported: ${skip}`); }
    if (this.reported.has(e.runId)) return;
    const ended = Date.parse(e.completedAt), cutoff = e.event === "thread.finished" ? cut.since : cut.failedSince;
    this.reported.set(e.runId, this.clock());
    if (ended >= cutoff) { this.emit(e, { reply, starterExact, p }); return; }
    if (this.store && ended >= cut.failedSince) { this.emit(e, { reply, starterExact, p, tooLate: true }); return "late"; } // a line and a count, never silence
    this.note(`run ${e.runId.slice(-12)} ended before the catch-up window; not reported`);
  }
  // the thread row as last seen (a re-look shouldn't use the row from when it was scheduled)
  current(t) { const m = this.threads.get(t.id), r = this.runSeen.get(t.id); return m ? { ...t, ...m, status: r ? r.status : t.status, activeRunId: r ? r.activeRunId : t.activeRunId } : t; }

  // ---------- questions and approvals ----------
  async reconcile(t, expect, relook = false) {
    const key = `req:${expect || t.id}`; // no question expected: one that was open is gone, and its closing must still be told
    if (relook && !this.threads.has(t.id)) return this.settle(key); // archived or deleted since
    if (relook && !expect && this.pending.get(t.id)) return this.settle(key); // a newer question took over: that update looked already
    let p;
    for (let i = 0; i < LOOKS; i++) {
      p = await this.read(t.id); if (this.stopped) return;
      if (p === null || (p && (!expect || (p.runtimeRequests || []).some((r) => r.id === expect)))) break;
      if (i < LOOKS - 1) await this.sleep(LOOK_MS);
    }
    if (p === undefined || (p && expect && !(p.runtimeRequests || []).some((r) => r.id === expect))) {
      // couldn't read it, or T3's thread data doesn't show the request yet: look again later
      this.note(`request ${String(expect).slice(-12)} in ${t.id.slice(0, 40)} not readable yet; looking again shortly`);
      return this.later(key, () => this.reconcile(this.current(t), expect, true), { t, requestId: expect }, { unlisted: p !== undefined });
    }
    // the stream says nothing is open any more, but the thread's data still shows it open: T3's record is behind
    if (p && !expect && (p.runtimeRequests || []).some((r) => N.isOpenRequest(r) && (this.opened.get(r.id) || {}).threadId === t.id))
      this.later(key, () => this.reconcile(this.current(t), expect, true), { t, requestId: expect }, { unlisted: true });
    else this.settle(key);
    if (p === null) return this.closeAll(t.id, "deleted");
    this.requestsIn(t, p);
  }
  // everything T3 lists for this thread since the cutoff that wasn't reported yet, oldest first: open ones, and ones that were
  // already closed (or can't be answered any more) when first seen, which get their opening and closing together. Then the
  // closings of those reported before.
  requestsIn(t, p) {
    const all = p.runtimeRequests || [], open = all.filter(N.isOpenRequest);
    for (const r of all.filter(N.requestKind).sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0))) {
      if (this.opened.has(r.id) || this.ignored.has(r.id) || this.emitted.has(N.eventIdOf({ event: "request.opened", requestId: r.id }))) continue;
      if (!(Date.parse(r.createdAt) >= this.cut.reqSince)) { this.ignored.add(r.id); this.note(`request ${r.id.slice(-12)} opened before the catch-up window; not reported`); continue; }
      const { e } = N.requestOpened(t, p, r, this.ctx(), { missed: !open.includes(r) });
      this.opened.set(r.id, { threadId: t.id, kind: r.kind }); this.emit(e, { p });
    }
    for (const [id, s] of [...this.opened]) if (s.threadId === t.id && !open.some((r) => r.id === id)) this.resolve(t.id, id, all.find((x) => x.id === id) || null);
  }
  resolve(threadId, requestId, r, gone) {
    const t = this.threadOf(threadId);
    const { e } = N.requestResolved(t, requestId, r, this.ctx(), gone, (this.opened.get(requestId) || {}).kind);
    this.opened.delete(requestId); this.emit(e);
  }
  closeAll(threadId, why) { for (const [id, s] of [...this.opened]) if (s.threadId === threadId) this.resolve(threadId, id, null, why); }
}

module.exports = { Watcher };
