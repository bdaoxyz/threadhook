"use strict";
// A live run end to end: T3 stream values (made-up fixtures) -> watcher -> saved state -> signed delivery to a local mock webhook.
// Each "process" is a fresh Watcher + Store + Deliverer over the same state folder, the way a restart is.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Watcher } = require("../src/watch");
const { Store } = require("../src/state");
const { parseRoutes } = require("../src/routes");
const { cutoffsFor, liveParts } = require("../src/live");
const S = require("../src/secrets");
const { privateDir, mockServer, botsSetup } = require("./helpers");

const load = (name) => JSON.parse(JSON.stringify(require(`./fixtures/${name}.json`)));
const snap = (threads) => ({ kind: "snapshot", snapshot: { threads, projects: [{ id: threads[0] && threads[0].projectId, title: "Sample project" }] } });
const upd = (thread) => ({ kind: "thread.updated", thread });
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 5)); } };
const gb = (f, title = "[GB] Sample thread") => { for (const k of ["before", "after"]) f[k].title = title; return f; };
const setReply = (f, text) => { f.projection.turnItems.filter((i) => i.type === "assistant_message").at(-1).text = text; return f; };
const MIN = 60000;
const routesFor = (f, live = true) => parseRoutes({ version: 1, titlePrefix: "[GB]", routes: { sw: { match: [{ project: f.after.projectId }], live } } });

// one threadhook process. at: the fake "now" when it starts (the clock then runs on in real time)
function proc(dir, botsFile, { at, routes, reads, fetch }) {
  const offset = at - Date.now(), clock = () => Date.now() + offset;
  const store = new Store(path.join(dir, "state"), { now: at });
  const { deliverer, markLive, onKept, attach, history, outage } = liveParts({ store, bots: S.loadBots(botsFile).bots, clock, deliverOpts: { firstRetryMs: 5, retryMs: 5, maxRetryMs: 10, timeoutMs: 500, ...(fetch ? { fetch } : {}) } });
  markLive(routes);
  let skew = 0; // moves this process's clock forward, for reconnects after a while
  const out = [], logs = [], timers = [];
  const readThread = async (id) => (reads[id] ? JSON.parse(JSON.stringify(reads[id])) : null);
  const w = new Watcher({ readThread, emit: (e) => { out.push(e); history(e); }, log: (m) => logs.push(m), machine: "test-mac", startedAt: at, clock, sleep: async () => {}, home: "/Users/sample",
    timer: (fn, ms) => { timers.push({ fn, ms }); }, titlePrefix: routes.titlePrefix, routes, store, cutoffs: cutoffsFor(store.meta, at, store.fresh), recut: () => cutoffsFor(store.meta, clock() + skew, false), onKept });
  attach(w); deliverer.start(); store.save();
  const alive = (t) => { store.meta.lastAlive = t; store.save(); };
  const fire = async (ms) => { const i = timers.findIndex((t) => t.ms === ms); const [t] = timers.splice(i, 1); t.fn(); await w.chain; };
  const stop = async () => { await w.chain; await new Promise((r) => setTimeout(r, 20)); await deliverer.settled(); deliverer.stop(); };
  const outboxEmpty = () => Object.values(deliverer.d.outbox).every((q) => !Object.keys(q).length);
  return { store, w, out, logs, timers, deliverer, alive, fire, stop, clock, outboxEmpty, outage, later: (ms) => { skew = ms; } };
}
async function setup(t) {
  const mock = await mockServer(); t.after(mock.close);
  const dir = privateDir(), { botsFile } = botsSetup(dir, mock);
  return { mock, dir, botsFile };
}
const endOf = (f) => Date.parse(f.projection.runs[0].completedAt);

test("live: a kept [GB] finish reaches its bot once, signed, with its route; the decision line says queued", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done, PR merged.");
  const p = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f), reads: { [f.after.id]: f.projection } });
  await p.w.push(snap([f.before]), true); await p.w.push(upd(f.after));
  await until(() => mock.processed.length === 1); await p.stop();
  assert.equal(mock.requests.length, 1); assert.equal(mock.requests[0].ok, true);
  const body = mock.processed[0].event;
  assert.equal(body.route, "sw"); assert.equal(body.runId, f.runId); assert.equal(body.event, "thread.finished"); assert.equal(typeof body.text, "string");
  assert.equal(p.out[0].delivery, "queued");
  assert.equal(require("fs").statSync(path.join(dir, "state", "history.jsonl")).mode & 0o777, 0o600);
});

test("a reconnect catches up from the saved checkpoint: a failure sent, a finish over 30 minutes old counted as too late, nothing twice", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done."), run = f.projection.runs[0];
  f.projection.runs = [{ ...run, id: "run:a", ordinal: 8, status: "failed" }, { ...run, id: "run:c", ordinal: 9, status: "cancelled" }, { ...run, ordinal: 10 }];
  const p = proc(dir, botsFile, { at: endOf(f) - 10 * MIN, routes: routesFor(f), reads: { [f.after.id]: f.projection } });
  await p.w.push(snap([{ ...f.after, latestRunId: "run:older" }]), true); p.alive(endOf(f) - 5 * MIN); // then the connection dropped
  p.later(60 * MIN); await p.w.push(snap([f.after]), true);
  await until(() => mock.processed.length === 2); await p.w.push(snap([f.after]), true); await p.stop();
  assert.deepEqual(mock.processed.map((x) => x.event.eventKind).sort(), ["canceled", "failed"]); assert.deepEqual(p.out.map((x) => x.reason), ["failed", "canceled", "too-late"]);
  assert.equal(mock.requests.length, 2);
});

test("a run whose record isn't whole when threadhook stops is picked up by the next start, even past the 30 minutes; after a day it is a dead letter", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done."), whole = f.projection;
  const early = { ...whole, runs: [{ ...whole.runs[0], completedAt: null }] }, reads = { [f.after.id]: early };
  const a = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f), reads });
  await a.w.push(snap([f.before]), true); await a.w.push(upd(f.after)); a.alive(endOf(f) + 50 * MIN); await a.stop();
  assert.equal(a.out.length, 0); assert.ok(a.store.data.watch.pendingEnds[f.runId]);
  reads[f.after.id] = whole;
  const b = proc(dir, botsFile, { at: endOf(f) + 55 * MIN, routes: routesFor(f), reads }); await b.w.push(snap([f.after]), true);
  await until(() => mock.processed.length === 1); await b.stop(); assert.equal(b.w.pendingEnds.size, 0);
  // never whole: given up on after a day, visibly
  const two = await setup(t); reads[f.after.id] = early;
  const c = proc(two.dir, two.botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f), reads }); await c.w.push(snap([f.before]), true); await c.w.push(upd(f.after)); c.alive(endOf(f)); await c.stop();
  const d = proc(two.dir, two.botsFile, { at: endOf(f) + 25 * 60 * MIN, routes: routesFor(f), reads }); await d.w.push(snap([f.after]), true); await d.stop();
  const dead = require("../src/state").readDead(d.store.deadFile); assert.equal(dead.length, 1); assert.match(dead[0].reason, /never gave a whole record/); assert.equal(dead[0].route, "sw"); assert.ok(d.logs.some((l) => l.startsWith("T3_RECORD_INCOMPLETE")));
  assert.equal(d.w.pendingEnds.size, 0);
});

test("renamed while the bot was down or threadhook was off: what was waiting is withdrawn, never sent", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = gb(load("failed")), reads = { [f.after.id]: f.projection }; mock.reject.add(require("../src/normalize").eventIdOf({ event: "thread.failed", runId: f.runId }));
  const a = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f), reads }); await a.w.push(snap([f.before]), true); await a.w.push(upd(f.after));
  await until(() => mock.requests.length >= 1); a.alive(endOf(f) + MIN); a.deliverer.stop(); await a.stop(); mock.reject.clear(); const n = mock.requests.length;
  const b = proc(dir, botsFile, { at: endOf(f) + 2 * MIN, routes: routesFor(f), reads }); await new Promise((r) => setTimeout(r, 60));
  assert.equal(mock.requests.length, n, "nothing goes out before T3 has said what the title is now");
  await b.w.push(snap([{ ...f.after, title: "Private chat" }]), true); await until(b.outboxEmpty); await b.stop();
  assert.equal(mock.requests.length, n); assert.equal(require("../src/state").readDead(b.store.deadFile).length, 0);
});

test("state saved by an older version is used as it is (nothing lost, nothing sent twice), and what this version saves can be read by it", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done."), q = gb(load("question")), N = require("../src/normalize"), at = endOf(f) + 5 * MIN;
  const old = { meta: { version: 1, firstStartedAt: endOf(f) - 60 * MIN, lastAlive: endOf(f) - MIN, liveSince: { sw: 1 } },
    watch: { prefixed: { [f.after.id]: at }, threadRoutes: { [f.after.id]: "sw" }, reported: { [f.runId]: at }, emitted: {}, opened: { [q.requestId]: { threadId: q.after.id } }, keptOpenings: { [q.requestId]: { route: "sw", by: "project", live: true, sent: true } }, held: {} },
    delivery: { outbox: {}, delivered: {}, dead: {}, pausedUntil: {}, lastDelivered: { sw: { eventId: "x", at } } } };
  require("./helpers").writePrivate(path.join(dir, "state", "state.json"), JSON.stringify(old));
  const p = proc(dir, botsFile, { at, routes: routesFor(f), reads: { [f.after.id]: f.projection } }); assert.equal(p.store.fresh, false);
  await p.w.push(snap([f.after]), true); await until(() => mock.processed.length === 1); await p.stop();
  assert.deepEqual(mock.processed.map((x) => x.event.event), ["request.resolved"]); // its thread is gone; the finish had been handled
  const now = JSON.parse(require("fs").readFileSync(p.store.file, "utf8")); assert.equal(now.meta.version, 1); assert.ok(now.watch.reported[f.runId] && now.delivery.delivered[N.eventIdOf({ event: "request.resolved", requestId: q.requestId })]);
});

test("a question's answer is nowhere: not in what is sent, the state file, the history or the log", async (t) => {
  const { mock, dir, botsFile } = await setup(t), q = gb(load("question")), created = Date.parse(q.projection.runtimeRequests[0].createdAt), reads = { [q.after.id]: q.projection };
  const p = proc(dir, botsFile, { at: created - 5 * MIN, routes: routesFor(q), reads }); await p.w.push(snap([q.before]), true); await p.w.push(upd(q.after));
  const done = JSON.parse(JSON.stringify(q.projection)); Object.assign(done.runtimeRequests[0], { status: "resolved", answers: { password: "hunter2 is the pass", pin: "4821-4821" } }); reads[q.after.id] = done;
  await p.w.push(upd({ ...q.after, pendingRuntimeRequest: null })); await until(() => mock.processed.length === 2); await p.stop();
  const all = JSON.stringify(mock.requests.map((r) => r.body)) + p.logs.join("\n") + JSON.stringify(p.out) + ["state.json", "history.jsonl"].map((f) => require("fs").readFileSync(path.join(dir, "state", f), "utf8")).join("");
  assert.ok(!/hunter2|4821-4821/.test(all));
});

test("alertRoute: one threadhook.down event per outage, to that bot only; nothing when it isn't set", async (t) => {
  const { mock, dir, botsFile } = await setup(t), routes = (extra) => parseRoutes({ version: 1, titlePrefix: "[GB]", ...extra, routes: { sw: { match: [{ project: "p" }], live: true } } });
  const p = proc(dir, botsFile, { at: Date.now(), routes: routes({ alertRoute: "sw" }), reads: {} });
  p.outage("it can't reach T3 Code", "test-mac"); p.outage("T3 refuses its login", "test-mac"); await until(() => mock.processed.length === 1);
  const e = mock.processed[0].event; assert.deepEqual([e.event, e.eventKind, e.machine, e.reason], ["threadhook.down", "down", "test-mac", "it can't reach T3 Code"]); assert.match(e.text, /is down: it can't reach T3 Code/);
  p.outage(null); await new Promise((r) => setTimeout(r, 5)); p.outage("T3 refuses its login", "test-mac"); await until(() => mock.processed.length === 2); await p.stop();
  const two = await setup(t), q = proc(two.dir, two.botsFile, { at: Date.now(), routes: routes({}), reads: {} }); q.outage("it can't reach T3 Code", "test-mac"); await q.stop(); assert.equal(two.mock.requests.length, 0); assert.ok(q.store.meta.down);
});

test("shadow: a route with live false sends nothing at all", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done.");
  const p = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f, false), reads: { [f.after.id]: f.projection } });
  await p.w.push(snap([f.before]), true); await p.w.push(upd(f.after)); await p.stop();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mock.requests.length, 0); assert.equal(p.out[0].verdict, "keep"); assert.equal(p.out[0].delivery, "shadow"); assert.ok(p.outboxEmpty());
});

test("non-[GB] events and events no route owns are not sent", async (t) => {
  const { mock, dir, botsFile } = await setup(t);
  const f = setReply(gb(load("finished-started-by-agent"), "Not a bot thread"), "All done.");
  const g = setReply(gb(load("cancelled")), "Stopped."); g.projection.runs[0].completedAt = f.projection.runs[0].completedAt;
  const p = proc(dir, botsFile, { at: endOf(f) - 60 * MIN, routes: parseRoutes({ version: 1, titlePrefix: "[GB]", routes: { sw: { match: [{ project: "some-other-project" }], live: true } } }), reads: { [f.after.id]: f.projection, [g.after.id]: g.projection } });
  await p.w.push(snap([f.before, g.before]), true); await p.w.push(upd(f.after)); await p.w.push(upd(g.after)); await p.stop();
  assert.deepEqual(p.out.map((x) => x.reason), ["no-prefix", "no-route"]); assert.equal(mock.requests.length, 0); assert.ok(p.outboxEmpty());
});

test("restart: the same run seen again by the next process is never sent twice", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done.");
  const reads = { [f.after.id]: f.projection }, a = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f), reads });
  await a.w.push(snap([f.before]), true); await a.w.push(upd(f.after));
  await until(() => mock.processed.length === 1); a.alive(endOf(f) + MIN); await a.stop();
  const b = proc(dir, botsFile, { at: endOf(f) + 3 * MIN, routes: routesFor(f), reads });
  assert.equal(b.store.fresh, false);
  await b.w.push(snap([f.after]), true); await b.w.push(upd(f.after)); await b.stop();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mock.requests.length, 1);
});

test("catch-up: a finish from while threadhook was down (within 30 minutes) is sent once after the restart", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done.");
  const reads = { [f.after.id]: f.projection }, a = proc(dir, botsFile, { at: endOf(f) - 20 * MIN, routes: routesFor(f), reads });
  await a.w.push(snap([f.before]), true); a.alive(endOf(f) - 10 * MIN); await a.stop(); // went down while the run was going
  const b = proc(dir, botsFile, { at: endOf(f) + 10 * MIN, routes: routesFor(f), reads });
  await b.w.push(snap([f.after]), true);
  await until(() => mock.processed.length === 1); await b.stop();
  assert.equal(mock.processed[0].event.runId, f.runId);
  const c = proc(dir, botsFile, { at: endOf(f) + 12 * MIN, routes: routesFor(f), reads }); // and once more: no repeat
  await c.w.push(snap([f.after]), true); await c.stop(); await new Promise((r) => setTimeout(r, 50));
  assert.equal(mock.requests.length, 1);
});

test("catch-up: a finish from more than 30 minutes ago is not sent; a failure from then is", async (t) => {
  for (const [name, sent] of [["finished-started-by-agent", false], ["failed", true]]) {
    const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load(name)), "All done.");
    const reads = { [f.after.id]: f.projection }, a = proc(dir, botsFile, { at: endOf(f) - 20 * MIN, routes: routesFor(f), reads });
    await a.w.push(snap([f.before]), true); a.alive(endOf(f) - 19 * MIN); await a.stop();
    const b = proc(dir, botsFile, { at: endOf(f) + 45 * MIN, routes: routesFor(f), reads });
    await b.w.push(snap([f.after]), true);
    if (sent) await until(() => mock.processed.length === 1);
    await b.stop(); await new Promise((r) => setTimeout(r, 50));
    assert.equal(mock.processed.length, sent ? 1 : 0, name);
    if (!sent) assert.ok(b.logs.some((l) => /catch-up: 1 finish\(es\) from more than 30 minutes ago not sent/.test(l)), b.logs.join("\n"));
    else assert.equal(mock.processed[0].event.event, "thread.failed");
  }
});

test("crash after the bot took it but before the save: the next process resends with the same key, the bot runs it once", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done.");
  const reads = { [f.after.id]: f.projection };
  let took = false;
  const dying = async (...args) => { await fetch(...args); took = true; return new Promise(() => {}); }; // the process "dies" holding the answer
  const a = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f), reads, fetch: dying });
  await a.w.push(snap([f.before]), true); await a.w.push(upd(f.after));
  await until(() => took); a.deliverer.stop(); a.alive(endOf(f) + MIN);
  const b = proc(dir, botsFile, { at: endOf(f) + 2 * MIN, routes: routesFor(f), reads });
  await b.w.push(snap([f.after]), true);
  await until(() => mock.requests.length === 2); await b.stop();
  assert.equal(mock.requests[0].key, mock.requests[1].key); assert.equal(mock.processed.length, 1);
  assert.deepEqual(b.store.data.delivery.outbox, {});
});

test("held 'still working' finish survives a restart and is sent when its 2 hours are up", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "Waiting on CI now.");
  const reads = { [f.after.id]: f.projection }, a = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f), reads });
  await a.w.push(snap([f.before]), true); await a.w.push(upd(f.after)); a.alive(endOf(f) + MIN); await a.stop();
  assert.equal(a.out[0].reason, "still-working"); assert.equal(mock.requests.length, 0);
  const b = proc(dir, botsFile, { at: endOf(f) + 30 * MIN, routes: routesFor(f), reads });
  assert.equal(b.timers.length, 0); // not armed before the first snapshot shows whether the thread moved on
  await b.w.push(snap([f.after]), true);
  const hold = b.timers.find((x) => x.ms > 80 * MIN && x.ms <= 90 * MIN); assert.ok(hold, `remaining hold time re-armed: ${b.timers.map((x) => x.ms)}`);
  await b.fire(hold.ms);
  await until(() => mock.processed.length === 1); await b.stop();
  assert.equal(mock.processed[0].event.runId, f.runId); assert.equal(b.out.at(-1).reason, "held-timeout");
});

test("a finish held while its route was in shadow is not sent after the route goes live", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "Waiting on CI now.");
  const reads = { [f.after.id]: f.projection }, a = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f, false), reads });
  await a.w.push(snap([f.before]), true); await a.w.push(upd(f.after)); a.alive(endOf(f) + MIN); await a.stop();
  const b = proc(dir, botsFile, { at: endOf(f) + 10 * MIN, routes: routesFor(f, true), reads }); // flipped to live
  await b.w.push(snap([f.after]), true);
  await b.fire(b.timers.find((x) => x.ms > 60 * MIN).ms); await b.stop(); await new Promise((r) => setTimeout(r, 50));
  assert.equal(b.out.at(-1).delivery, "before-live"); assert.equal(mock.requests.length, 0); assert.ok(b.outboxEmpty());
});

test("an open question survives a restart: its closing goes to the same bot, once", async (t) => {
  const { mock, dir, botsFile } = await setup(t), q = gb(load("question"));
  const created = Date.parse(q.projection.runtimeRequests[0].createdAt);
  const reads = { [q.after.id]: q.projection }, a = proc(dir, botsFile, { at: created - 5 * MIN, routes: routesFor(q), reads });
  await a.w.push(snap([q.before]), true); await a.w.push(upd(q.after));
  await until(() => mock.processed.length === 1); a.alive(created + MIN); await a.stop();
  const done = JSON.parse(JSON.stringify(q.projection)); done.runtimeRequests[0].status = "resolved"; done.runtimeRequests[0].answers = { a: "Yes" }; reads[q.after.id] = done;
  const b = proc(dir, botsFile, { at: created + 5 * MIN, routes: routesFor(q), reads });
  await b.w.push(snap([{ ...q.after, pendingRuntimeRequest: null }]), true);
  await until(() => mock.processed.length === 2); await b.stop();
  assert.deepEqual(mock.processed.map((p) => p.event.event), ["request.opened", "request.resolved"]);
  assert.ok(mock.processed.every((p) => p.event.route === "sw"));
});

test("a state file that can't be read is set aside: a fresh start, nothing old is replayed", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done.");
  require("fs").mkdirSync(path.join(dir, "state"), { mode: 0o700 }); require("fs").writeFileSync(path.join(dir, "state", "state.json"), "{not json", { mode: 0o600 });
  const logs = []; const s = new Store(path.join(dir, "state"), { log: (m) => logs.push(m) });
  assert.equal(s.fresh, true); assert.match(logs[0], /^STATE_UNREADABLE/);
  const p = proc(dir, botsFile, { at: endOf(f) + 10 * MIN, routes: routesFor(f), reads: { [f.after.id]: f.projection } });
  await p.w.push(snap([f.after]), true); await p.stop(); await new Promise((r) => setTimeout(r, 50));
  assert.equal(mock.requests.length, 0);
});

test("approvals are not sent yet, nor their closings", async (t) => {
  const { mock, dir, botsFile } = await setup(t), a = gb(load("approval"));
  const created = Date.parse(a.projection.runtimeRequests[0].createdAt), reads = { [a.after.id]: a.projection };
  const p = proc(dir, botsFile, { at: created - 5 * MIN, routes: routesFor(a), reads });
  await p.w.push(snap([a.before]), true); await p.w.push(upd(a.after));
  const done = JSON.parse(JSON.stringify(a.projection)); done.runtimeRequests[0].status = "resolved"; reads[a.after.id] = done;
  await p.w.push(upd({ ...a.after, pendingRuntimeRequest: null })); await p.stop();
  assert.deepEqual(p.out.map((x) => x.delivery), ["approvals-off", "shadow"]); assert.equal(mock.requests.length, 0); assert.ok(p.outboxEmpty());
});

test("a run that ended in shadow and is first seen after going live is never sent, even after its 2-hour hold", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "Waiting on CI now.");
  const reads = { [f.after.id]: f.projection }, a = proc(dir, botsFile, { at: endOf(f) - 20 * MIN, routes: routesFor(f, false), reads });
  await a.w.push(snap([f.before]), true); a.alive(endOf(f) - 10 * MIN); await a.stop(); // down before the run ended
  const b = proc(dir, botsFile, { at: endOf(f) + 10 * MIN, routes: routesFor(f, true), reads }); // back, and now live
  await b.w.push(snap([f.after]), true); // catch-up finds it: held
  assert.equal(b.out[0].reason, "still-working");
  await b.fire(b.timers.find((x) => x.ms >= 60 * MIN).ms); await b.stop();
  assert.equal(b.out.at(-1).delivery, "before-live"); assert.equal(mock.requests.length, 0);
});

test("catch-up reads a running thread too: a failure from while it was down is sent", async (t) => {
  const { mock, dir, botsFile } = await setup(t), x = gb(load("failed"));
  const reads = { [x.after.id]: x.projection }, a = proc(dir, botsFile, { at: endOf(x) - 20 * MIN, routes: routesFor(x), reads });
  await a.w.push(snap([x.before]), true); a.alive(endOf(x) - 10 * MIN); await a.stop();
  const running = { ...x.after, status: "running", activeRunId: "run:next", latestRunId: "run:next" };
  const b = proc(dir, botsFile, { at: endOf(x) + 10 * MIN, routes: routesFor(x), reads });
  await b.w.push(snap([running]), true);
  await until(() => mock.processed.length === 1); await b.stop();
  assert.equal(mock.processed[0].event.event, "thread.failed");
});

test("a catch-up read that fails is tried again, and the watermark waits for it", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done.");
  const reads = { [f.after.id]: f.projection }, a = proc(dir, botsFile, { at: endOf(f) - 20 * MIN, routes: routesFor(f), reads });
  await a.w.push(snap([f.before]), true); a.alive(endOf(f) - 10 * MIN); await a.stop();
  const b = proc(dir, botsFile, { at: endOf(f) + 10 * MIN, routes: routesFor(f), reads: {} });
  b.w.readThread = async () => { throw new Error("HTTP 500"); };
  await b.w.push(snap([f.after]), true);
  assert.equal(b.w.oldestPending(), -Infinity); assert.equal(mock.requests.length, 0);
  b.w.readThread = async () => JSON.parse(JSON.stringify(f.projection));
  await b.fire(b.w.relookMs);
  await until(() => mock.processed.length === 1); await b.stop();
  assert.equal(b.w.oldestPending(), null);
});

test("a finish skipped because the thread went on with a queued message is not sent after a restart", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done.");
  const reads = { [f.after.id]: f.projection }, a = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f), reads });
  await a.w.push(snap([f.before]), true); await a.w.push(upd({ ...f.after, status: "queued" })); a.alive(endOf(f) + MIN); await a.stop();
  const b = proc(dir, botsFile, { at: endOf(f) + 5 * MIN, routes: routesFor(f), reads });
  await b.w.push(snap([f.after]), true); await b.stop();
  assert.equal(mock.requests.length, 0);
});

test("a restored hold whose thread had a newer run while threadhook was down is dropped, not sent", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "Waiting on CI now.");
  const reads = { [f.after.id]: f.projection }, a = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f), reads });
  await a.w.push(snap([f.before]), true); await a.w.push(upd(f.after)); a.alive(endOf(f) + MIN); await a.stop();
  const b = proc(dir, botsFile, { at: endOf(f) + 3 * 60 * MIN, routes: routesFor(f), reads }); // the hold is long overdue
  await b.w.push(snap([{ ...f.after, latestRunId: "run:newer" }]), true); await b.stop();
  assert.equal(b.w.held.size, 0); assert.equal(b.timers.filter((x) => x.ms === 0).length, 0); assert.equal(mock.requests.length, 0);
});

test("a second live copy over the same state folder refuses to start; a lock left by a stopped one is taken over", async (t) => {
  const fs = require("fs"), { spawn } = require("child_process");
  const dir = privateDir(), st = path.join(dir, "state");
  const a = new Store(st, { lock: true }); a.unlock();
  // a running process that is a threadhook holds the lock: refused
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)", "threadhook-stand-in"], { stdio: "ignore" }); t.after(() => other.kill());
  await new Promise((r) => setTimeout(r, 200));
  fs.writeFileSync(path.join(st, "lock"), String(other.pid));
  assert.throws(() => new Store(st, { lock: true }), (err) => err.code === "ALREADY_RUNNING");
  // after a reboot the old pid may be some other program: taken over
  fs.writeFileSync(path.join(st, "lock"), String(process.ppid));
  const b = new Store(st, { lock: true }); assert.equal(fs.readFileSync(path.join(st, "lock"), "utf8"), String(process.pid)); b.unlock();
  fs.writeFileSync(path.join(st, "lock"), "999999"); // a pid that isn't running
  const c = new Store(st, { lock: true }); c.unlock();
});

test("the opening's route and its outbox entry are saved together, before the first attempt", async (t) => {
  const { mock, dir, botsFile } = await setup(t), q = gb(load("question"));
  const created = Date.parse(q.projection.runtimeRequests[0].createdAt), reads = { [q.after.id]: q.projection };
  const p = proc(dir, botsFile, { at: created - 5 * MIN, routes: routesFor(q), reads });
  const saves = [], save = p.store.save.bind(p.store);
  p.store.save = () => { save(); saves.push(JSON.parse(require("fs").readFileSync(p.store.file, "utf8"))); };
  await p.w.push(snap([q.before]), true); await p.w.push(upd(q.after));
  await until(() => mock.processed.length === 1); await p.stop();
  for (const s of saves) {
    const queued = Object.values((s.delivery && s.delivery.outbox) || {}).some((o) => Object.values(o).some((x) => x.e.event === "request.opened"));
    if (queued) assert.ok(s.watch && s.watch.keptOpenings[q.requestId], "a saved outbox entry without its opening's route");
  }
  assert.ok(saves.some((s) => Object.values((s.delivery && s.delivery.outbox) || {}).some((o) => Object.keys(o).length)), "the outbox entry was saved before it was sent");
});

test("the catch-up watermark never goes backwards, never past unfinished work, and waits for a catch-up retry", () => {
  const { nextAlive } = require("../src/live");
  assert.equal(nextAlive(100, null, 500), 500);
  assert.equal(nextAlive(100, 300, 500), 300);
  assert.equal(nextAlive(400, 300, 500), 400);
  assert.equal(nextAlive(100, -Infinity, 500), 100);
  assert.equal(nextAlive(0, undefined, 500), 500);
});

// ---------- found by the review of the fixes themselves ----------
const down = () => { throw Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } }); };
const waiting = (p) => Object.values(p.deliverer.d.outbox).flatMap((q) => Object.values(q));
const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));
async function stuck(dir, botsFile, f, routes) { // a finish that is queued for a bot that is down
  const p = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes, reads: { [f.after.id]: f.projection }, fetch: async () => (p.up ? new Response("ok") : down()) }); p.sent = [];
  const real = p.deliverer.fetch; p.deliverer.fetch = async (u, o) => { const r = await real(u, o); p.sent.push(JSON.parse(o.body)); return r; };
  await p.w.push(snap([f.before]), true); await p.w.push(upd(f.after)); assert.equal(waiting(p).length, 1); return p;
}

test("a thread archived while threadhook was off, or whose read shows the prefix gone, gets nothing more", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done."), routes = routesFor(f), reads = { [f.after.id]: f.projection };
  const a = await stuck(dir, botsFile, f, routes); await a.stop();
  const b = proc(dir, botsFile, { at: endOf(f) + MIN, routes, reads }); await pause(); assert.equal(mock.requests.length, 0, "nothing before T3's list");
  await b.w.push(snap([{ ...f.after, id: "another" }]), true); await pause(); await b.stop(); assert.equal(waiting(b).length, 0); assert.equal(mock.requests.length, 0);
  const two = privateDir(), c = await stuck(two, botsSetup(two, mock).botsFile, f, routes);
  c.w.noteRead(f.after.id, "Private now"); await until(() => !waiting(c).length); await c.stop(); assert.equal(c.sent.length, 0);
  // archived in front of our eyes with the prefix still on: what was waiting still goes
  const three = privateDir(), d = await stuck(three, botsSetup(three, mock).botsFile, f, routes);
  await d.w.push({ ...upd(f.after), location: "archive" }); d.up = true; await until(() => d.sent.length === 1); await d.stop();
});

test("a thread renamed from one bot's prefix to another's: the first bot gets nothing more", async (t) => {
  const { dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent"), "[GB] A one"), "All done.");
  const routes = parseRoutes({ version: 1, titlePrefix: "[GB]", routes: { sw: { match: [{ titlePrefix: "[GB] A" }], live: true }, gh: { match: [{ titlePrefix: "[GB] B" }], live: true } } });
  const p = await stuck(dir, botsFile, f, routes); await p.w.push(upd({ ...f.after, title: "[GB] B one" })); p.up = true; await until(() => !waiting(p).length); await p.stop(); assert.equal(p.sent.length, 0);
  // renamed while its history was being read: goes to the new owner, under the new title
  const two = privateDir(), q = proc(two, botsSetup(two, { url: () => "http://127.0.0.1:9/x" }).botsFile, { at: endOf(f) - 5 * MIN, routes, reads: { [f.after.id]: f.projection }, fetch: down });
  await q.w.push(snap([f.before]), true); const first = q.w.push(upd(f.after)); q.w.noteTitles(upd({ ...f.after, title: "[GB] B two" })); await first;
  assert.deepEqual(Object.keys(q.deliverer.d.outbox), ["gh"]); assert.equal(waiting(q)[0].e.title, "[GB] B two"); assert.match(waiting(q)[0].e.text, /\[GB\] B two/); await q.stop();
});

test("finishText none also takes the reply out of what is already waiting, on disk too", async (t) => {
  const { dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "A private-ish reply, all done."), routes = routesFor(f);
  const p = await stuck(dir, botsFile, f, routes), disk = () => require("fs").readFileSync(p.store.file, "utf8"); assert.match(disk(), /private-ish/);
  await p.stop(); const b = proc(dir, botsFile, { at: endOf(f) + MIN, routes: { ...routes, finishText: "none" }, reads: {}, fetch: down });
  assert.ok(!disk().includes("private-ish")); assert.equal(waiting(b).length, 1); await b.stop();
});

test("a held finish keeps its redacted title when its two hours are up", async (t) => {
  const { dir, botsFile } = await setup(t), key = "sk-" + "a1B2".repeat(12), f = setReply(gb(load("finished-started-by-agent"), `[GB] use ${key}`), "Waiting on CI.");
  const p = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes: routesFor(f), reads: { [f.after.id]: f.projection }, fetch: down });
  await p.w.push(snap([f.before]), true); await p.w.push(upd(f.after)); assert.equal(p.w.held.size, 1);
  p.w.offline(); await p.fire(120 * MIN); assert.equal(p.w.held.size, 1, "with T3 away it waits"); await p.w.push(snap([f.after]), true); await p.fire(MIN);
  assert.equal(waiting(p).length, 1); assert.ok(!require("fs").readFileSync(p.store.file, "utf8").includes(key)); assert.match(waiting(p)[0].e.title, /redacted/); await p.stop();
});

test("after a restart, a thread at rest whose history still shows its last run going is looked at until it is whole", async (t) => {
  const { mock, dir, botsFile } = await setup(t), f = gb(load("cancelled")), routes = routesFor(f), run = f.projection.runs[0], whole = { ...run };
  const a = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes, reads: {} }); await a.w.push(snap([f.before]), true); a.alive(endOf(f) - MIN); await a.stop();
  Object.assign(run, { status: "running", completedAt: null });
  const b = proc(dir, botsFile, { at: Date.parse(whole.completedAt) + MIN, routes, reads: { [f.after.id]: f.projection } }); await b.w.push(snap([{ ...f.after, updatedAt: whole.completedAt }]), true);
  assert.equal(b.w.pendingEnds.size, 1); Object.assign(run, whole); await b.fire(15000); await until(() => mock.processed.length === 1); await b.stop(); assert.equal(mock.processed[0].event.event, "thread.cancelled");
});

test("no saved state in between ever shows a run as neither pending nor decided", async (t) => {
  const { dir, botsFile } = await setup(t), f = gb(load("cancelled")), run = f.projection.runs[0], done = run.completedAt; run.completedAt = null;
  const p = proc(dir, botsFile, { at: Date.parse(done) - 5 * MIN, routes: routesFor(f), reads: { [f.after.id]: f.projection }, fetch: down });
  await p.w.push(snap([f.before]), true); await p.w.push(upd(f.after)); assert.equal(p.w.pendingEnds.size, 1);
  const save = p.store.save.bind(p.store); let n = 0;
  p.store.save = () => { save(); n++; const s = JSON.parse(require("fs").readFileSync(p.store.file, "utf8")); assert.ok(s.watch.pendingEnds[run.id] || Object.keys(s.delivery.outbox.sw || {}).length, "lost in between"); };
  run.completedAt = done; await p.fire(15000); assert.ok(n > 0); assert.equal(p.w.pendingEnds.size, 0); assert.ok(!p.logs.some((l) => /error/.test(l)), p.logs.join()); await p.stop();
});

test("while T3 is away nothing with a title goes out; the next list decides", async (t) => {
  const { dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done.");
  const p = await stuck(dir, botsFile, f, routesFor(f)); p.w.offline(); p.up = true; await pause(); assert.equal(p.sent.length, 0);
  await p.w.push(snap([f.after]), true); await until(() => p.sent.length === 1); await p.stop();
});

test("a later, partial or broken thread list on the same connection withdraws nothing", async (t) => {
  const { dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "All done.");
  const p = await stuck(dir, botsFile, f, routesFor(f)); await p.w.push({ kind: "snapshot", snapshot: { threads: [], projects: [] } }, false); await pause(); assert.equal(waiting(p).length, 1);
  p.w.offline(); p.w.push({ kind: "snapshot", snapshot: { threads: [{ id: "x" }], projects: [] } }, true); await pause(); assert.equal(waiting(p).length, 1); assert.equal(p.sent.length, 0); await p.stop();
});

test("a still-working finish that is too old isn't held for two hours either", async (t) => {
  const { dir, botsFile } = await setup(t), f = setReply(gb(load("finished-started-by-agent")), "Waiting on CI."), routes = routesFor(f);
  const a = proc(dir, botsFile, { at: endOf(f) - 5 * MIN, routes, reads: {} }); await a.w.push(snap([f.before]), true); a.alive(endOf(f) - MIN); await a.stop();
  const b = proc(dir, botsFile, { at: endOf(f) + 60 * MIN, routes, reads: { [f.after.id]: f.projection } }); await b.w.push(snap([{ ...f.after, updatedAt: f.projection.runs[0].completedAt }]), true); await b.stop();
  assert.equal(b.w.held.size, 0); assert.equal(b.out.at(-1).reason, "too-late");
});
