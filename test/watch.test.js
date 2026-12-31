"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Watcher } = require("../src/watch");
const { connect } = require("../src/t3");

const load = (name) => JSON.parse(JSON.stringify(require(`./fixtures/${name}.json`)));
const snap = (threads) => ({ kind: "snapshot", snapshot: { threads, projects: [{ id: threads[0] && threads[0].projectId, title: "Sample project" }] } });
const upd = (thread) => ({ kind: "thread.updated", thread });

// a watcher fed by fixture projections; `reads` maps thread id -> projection (changeable during the test)
// reads[id] may be a function, to fail or change per call; timers collects re-looks so a test can fire them
function harness(startedAt, reads) {
  const out = [], logs = [], timers = []; let stopped = null;
  const readThread = async (id) => { const r = typeof reads[id] === "function" ? await reads[id]() : reads[id]; return r ? JSON.parse(JSON.stringify(r)) : null; };
  const w = new Watcher({ readThread, emit: (e) => out.push(e), log: (m) => logs.push(m),
    machine: "test-mac", startedAt, sleep: async () => {}, home: "/Users/sample", onStop: (w) => { stopped = w; }, timer: (fn) => { timers.push(fn); } });
  const fire = async () => { const fn = timers.shift(); fn(); await w.chain; };
  return { w, out, logs, timers, fire, stopped: () => stopped };
}
const startOf = (f) => Date.parse(f.projection.runs[0].startedAt); // a start time before the run ended

test("first snapshot is a baseline: nothing from before the start is reported", async () => {
  const f = load("finished-started-by-agent"), q = load("question");
  const { w, out } = harness(Date.now(), { [f.after.id]: f.projection, [q.after.id]: q.projection });
  // a run going and a question open when threadhook starts
  await w.push(snap([f.before, q.after]), true);
  assert.equal(out.length, 0);
  // the run ended (before the start, per its completedAt); the old question goes away
  await w.push(upd(f.after));
  await w.push(upd({ ...q.after, pendingRuntimeRequest: null }));
  assert.equal(out.length, 0, JSON.stringify(out.map((e) => e.event)));
});

test("a run that ends after the start is reported once", async () => {
  const f = load("finished-started-by-agent");
  const { w, out } = harness(startOf(f), { [f.after.id]: f.projection });
  await w.push(snap([f.before]), true);
  await w.push(upd(f.before));
  assert.equal(out.length, 0);
  await w.push(upd(f.after));
  await w.push(upd(f.after));
  assert.equal(out.length, 1); assert.equal(out[0].eventKind, "finished"); assert.equal(out[0].runId, f.runId);
  assert.equal(out[0].startedBy.createdBy, "agent");
});

test("a run never seen running is still reported: a new thread's first update, or started and ended in one update", async () => {
  const f = load("failed"), other = load("cancelled");
  const { w, out } = harness(startOf(f), { [f.after.id]: f.projection });
  await w.push(snap([other.after]), true);
  await w.push(upd(f.after)); await w.push(upd(f.after));
  assert.deepEqual(out.map((e) => e.eventKind), ["failed"]);
  const r = harness(startOf(f), { [f.after.id]: f.projection });
  await r.w.push(snap([{ ...f.after, status: "completed", latestRunId: "run:older" }]), true);
  await r.w.push(upd(f.after)); // idle before, idle after
  assert.deepEqual(r.out.map((e) => e.eventKind), ["failed"]);
  // one that ended before the start isn't
  const old = harness(Date.now(), { [f.after.id]: f.projection });
  await old.w.push(snap([other.after]), true); await old.w.push(upd(f.after));
  assert.equal(old.out.length, 0);
});

test("question opened after the start, then answered", async () => {
  const q = load("question"), reads = { [q.after.id]: q.projection };
  const { w, out } = harness(startOf(q), reads);
  await w.push(snap([q.before]), true);
  await w.push(upd(q.after));
  assert.equal(out.length, 1); assert.equal(out[0].eventKind, "question"); assert.equal(out[0].requestId, q.requestId);
  await w.push(upd(q.after)); // same question again: nothing new
  assert.equal(out.length, 1);
  const done = JSON.parse(JSON.stringify(q.projection)); done.runtimeRequests[0].status = "resolved"; done.runtimeRequests[0].answers = { a: "Yes" }; reads[q.after.id] = done;
  await w.push(upd({ ...q.after, pendingRuntimeRequest: null }));
  assert.equal(out.length, 2); assert.equal(out[1].event, "request.resolved"); assert.equal(out[1].status, "resolved");
});

test("a question that was already open at start is never reported, nor its closing", async () => {
  const q = load("question"), reads = { [q.after.id]: q.projection };
  const { w, out } = harness(Date.now(), reads);
  await w.push(snap([q.before]), true); // baseline doesn't show it yet
  await w.push(upd(q.after)); // T3 shows it pending, but it opened before the start
  const done = JSON.parse(JSON.stringify(q.projection)); done.runtimeRequests[0].status = "resolved"; reads[q.after.id] = done;
  await w.push(upd({ ...q.after, pendingRuntimeRequest: null }));
  assert.equal(out.length, 0);
});

test("approval of an MCP elicitation is printed with its kind", async () => {
  const a = load("approval");
  const { w, out } = harness(startOf(a), { [a.after.id]: a.projection });
  await w.push(snap([a.before]), true);
  await w.push(upd(a.after));
  assert.equal(out.length, 1); assert.equal(out[0].eventKind, "approval");
});

test("archiving a thread closes a question it reported", async () => {
  const q = load("question");
  const { w, out } = harness(startOf(q), { [q.after.id]: q.projection });
  await w.push(snap([q.before]), true);
  await w.push(upd(q.after));
  await w.push({ kind: "thread.updated", location: "archive", thread: q.after });
  assert.deepEqual(out.map((e) => e.event), ["request.opened", "request.resolved"]); assert.equal(out[1].status, "archived");
});

test("reconnect: an end during the outage is reported if it came after the start", async () => {
  const f = load("finished-started-by-agent");
  const { w, out } = harness(startOf(f), { [f.after.id]: f.projection });
  await w.push(snap([f.before]), true);
  await w.push(snap([f.after]), true); // a new connection's first snapshot
  assert.equal(out.length, 1); assert.equal(out[0].eventKind, "finished");
  await w.push(snap([f.after]), true); // and again: no repeat
  assert.equal(out.length, 1);
});

test("reconnect: an end from before the start is still not reported", async () => {
  const f = load("finished-started-by-agent");
  const { w, out } = harness(Date.now(), { [f.after.id]: f.projection });
  await w.push(snap([f.before]), true);
  await w.push(snap([f.after]), true);
  assert.equal(out.length, 0);
});

test("later snapshots on the same connection only refresh project names", async () => {
  const f = load("finished-started-by-agent");
  const { w, out } = harness(startOf(f), { [f.after.id]: f.projection });
  await w.push(snap([f.before]), true);
  await w.push({ kind: "snapshot", snapshot: { threads: [f.after], projects: [{ id: f.after.projectId, title: "Renamed project" }] } }, false);
  assert.equal(out.length, 0);
  await w.push(upd(f.after));
  assert.equal(out[0].project, "Renamed project");
});

test("T3 data without the fields threadhook needs: stop, print nothing", async () => {
  const f = load("finished-started-by-agent"), t = { ...f.before }; delete t.pendingRuntimeRequest;
  const r = harness(0, {});
  await r.w.push(snap([t]), true);
  assert.deepEqual(r.stopped(), ["thread.pendingRuntimeRequest"]); assert.match(r.logs.at(-1), /^T3_SHAPE_CHANGED/);
  const g = load("finished-started-by-agent"), p = { ...g.projection, runs: null };
  const r2 = harness(startOf(g), { [g.after.id]: p });
  await r2.w.push(snap([g.before]), true);
  await r2.w.push(upd(g.after));
  assert.deepEqual(r2.stopped(), ["projection.runs"]); assert.equal(r2.out.length, 0);
});

test("a question that opened after the start but before the first snapshot is reported", async () => {
  const q = load("question");
  const { w, out } = harness(startOf(q), { [q.after.id]: q.projection });
  await w.push(snap([q.after]), true);
  assert.equal(out.length, 1); assert.equal(out[0].eventKind, "question");
});

test("reconnect: a run that started and ended during the outage is reported", async () => {
  const f = load("finished-started-by-agent"), idle = { ...f.after, latestRunId: "run:older" };
  const { w, out } = harness(startOf(f), { [f.after.id]: f.projection });
  await w.push(snap([idle]), true); // idle at start, with an older run
  await w.push(snap([f.after]), true); // reconnect: a newer run, already over
  assert.equal(out.length, 1); assert.equal(out[0].runId, f.runId);
});

test("a run end whose thread can't be read is looked at again, not lost", async () => {
  const f = load("finished-started-by-agent"); let fail = true;
  const r = harness(startOf(f), { [f.after.id]: () => { if (fail) throw new Error("HTTP 500"); return f.projection; } });
  await r.w.push(snap([f.before]), true);
  await r.w.push(upd(f.after));
  assert.equal(r.out.length, 0); assert.equal(r.timers.length, 2); // its history, and this run
  fail = false; await r.fire(); await r.fire();
  assert.equal(r.out.length, 1); assert.equal(r.out[0].eventKind, "finished"); assert.equal(r.w.oldestPending(), null);
});

test("a cancel in between two runs isn't lost when the one history read for it fails", async () => {
  const f = load("cancelled"), run = f.projection.runs[0]; let fail = false;
  f.projection.runs = [run, { ...run, id: "run:c", status: "running", completedAt: null, ordinal: 99 }];
  const r = harness(startOf(f), { [f.after.id]: () => { if (fail) throw new Error("HTTP 500"); return f.projection; } });
  await r.w.push(snap([{ ...f.before, status: "idle", activeRunId: null, latestRunId: "run:a" }]), true); fail = true;
  await r.w.push(upd({ ...f.after, status: "running", activeRunId: "run:c", latestRunId: "run:c" }));
  assert.equal(r.w.oldestPending(), -Infinity, "the checkpoint waits"); fail = false; while (r.timers.length) await r.fire();
  assert.deepEqual(r.out.map((e) => e.runId), [run.id]); assert.equal(r.w.oldestPending(), null);
});

test("one unfinished record is polled once per update, not three times; a whole one that turns up is used at once", async () => {
  const f = load("finished-started-by-agent"), done = f.projection.runs[0].completedAt; let reads = 0, naps = 0; f.projection.runs[0].completedAt = null;
  const r = harness(startOf(f), { [f.after.id]: () => { reads++; return f.projection; } }); r.w.sleep = async () => { naps++; };
  await r.w.push(snap([f.before]), true); await r.w.push(upd(f.after)); assert.equal(naps, 3); assert.equal(reads, 4); assert.equal(r.timers.length, 1);
  f.projection.runs[0].completedAt = done; await r.w.push(upd({ ...f.after, status: "queued" })); assert.equal(naps, 3);
  await r.w.push(upd(f.after)); await r.fire(); assert.equal(r.out.length + r.logs.filter((l) => /error/.test(l)).length, r.out.length); assert.equal(r.w.pendingEnds.size, 0);
});

test("a closing whose read fails, then shows the old question, is still told; an archived thread's look leaves nothing behind", async () => {
  for (const archive of [false, true]) {
    const q = load("question"), old = JSON.parse(JSON.stringify(q.projection)); let now = old;
    const r = harness(startOf(q), { [q.after.id]: () => { if (!now) throw new Error("HTTP 500"); return now; } });
    await r.w.push(snap([q.before]), true); await r.w.push(upd(q.after)); assert.equal(r.out.length, 1);
    now = null; await r.w.push(upd({ ...q.after, pendingRuntimeRequest: null })); assert.notEqual(r.w.oldestPending(), null);
    if (archive) { await r.w.push({ ...upd(q.after), location: "archive" }); while (r.timers.length) await r.fire(); assert.equal(r.w.oldestPending(), null); assert.equal(r.out.length, 2); continue; }
    now = old; await r.fire(); assert.equal(r.out.length, 1); now = JSON.parse(JSON.stringify(old)); now.runtimeRequests.forEach((x) => { x.status = "resolved"; });
    while (r.timers.length) await r.fire(); assert.equal(r.out.length, 2); assert.equal(r.out[1].event, "request.resolved"); assert.equal(r.w.oldestPending(), null);
  }
});

test("a question T3's thread data doesn't show yet is looked at again; a late look after archiving prints nothing", async () => {
  const q = load("question"), early = JSON.parse(JSON.stringify(q.projection)); early.runtimeRequests = [];
  const reads = { [q.after.id]: early };
  const r = harness(startOf(q), reads);
  await r.w.push(snap([q.before]), true);
  await r.w.push(upd(q.after));
  assert.equal(r.out.length, 0); assert.equal(r.timers.length, 1);
  reads[q.after.id] = q.projection; await r.fire();
  assert.equal(r.out.length, 1);
  // same again, but the thread is archived before the late look
  const r2 = harness(startOf(q), { [q.after.id]: early });
  await r2.w.push(snap([q.before]), true);
  await r2.w.push(upd(q.after));
  await r2.w.push({ kind: "thread.updated", location: "archive", thread: q.after });
  await r2.fire();
  assert.equal(r2.out.length, 0);
});

test("a run with no end time, or no final status yet, is looked at again until T3's record is whole (never a stand-in time)", async () => {
  for (const early of [{ completedAt: null }, { status: "running", completedAt: null }, { status: "running" }]) {
    const f = load("failed"), reads = { [f.after.id]: { ...f.projection, runs: [{ ...f.projection.runs[0], ...early }] } };
    const { w, out, timers, fire } = harness(startOf(f), reads);
    await w.push(snap([f.before]), true); await w.push(upd(f.after));
    assert.equal(out.length, 0); assert.equal(timers.length, 1);
    await w.push(upd({ ...f.after, itemCount: 9 })); await fire(); assert.equal(out.length, 0); assert.equal(timers.length, 1, "one look scheduled at a time");
    reads[f.after.id] = f.projection; await fire();
    assert.deepEqual(out.map((e) => [e.eventKind, e.completedAt]), [["failed", f.projection.runs[0].completedAt]]); assert.equal(timers.length, 0); assert.equal(w.oldestPending(), null);
  }
});
test("a message taken back from the queue (T3 never lists its run) is let go after 10 minutes, with a line", async () => {
  const f = load("finished-started-by-agent"), r = harness(startOf(f), { [f.after.id]: f.projection });
  await r.w.push(snap([f.after]), true); await r.w.push(upd({ ...f.after, latestRunId: "run:taken-back" }));
  let n = 0; while (r.timers.length) { await r.fire(); n++; }
  assert.equal(n, 40); assert.match(r.logs.at(-1), /never caught up on end:run:taken-back/); assert.equal(r.w.pendingEnds.size, 0);
});

test("a live update or a thread read without the expected fields stops it", async () => {
  const f = load("finished-started-by-agent"), t = { ...f.after }; delete t.status;
  const r = harness(0, { [f.after.id]: f.projection });
  await r.w.push(snap([f.before]), true);
  await r.w.push(upd(t));
  assert.deepEqual(r.stopped(), ["thread.status"]); assert.equal(r.out.length, 0);
  const shapeErr = Object.assign(new Error("no projection"), { code: "T3_SHAPE_CHANGED", where: ["threadRead.projection"] });
  const r2 = harness(0, { [f.after.id]: () => { throw shapeErr; } });
  await r2.w.push(snap([f.before]), true);
  await r2.w.push(upd(f.after));
  assert.deepEqual(r2.stopped(), ["threadRead.projection"]); assert.equal(r2.out.length, 0);
});

// ---------- filters and routes at the emit point ----------
const { parseRoutes } = require("../src/routes");
function harness2(startedAt, reads, opts = {}) {
  const out = [], logs = [], timers = [];
  const readThread = async (id) => { const r = typeof reads[id] === "function" ? await reads[id]() : reads[id]; return r ? JSON.parse(JSON.stringify(r)) : null; };
  const w = new Watcher({ readThread, emit: (e) => out.push(e), log: (m) => logs.push(m), machine: "test-mac", startedAt, sleep: async () => {}, home: "/Users/sample",
    timer: (fn, ms) => { timers.push({ fn, ms }); }, titlePrefix: "[GB]", ...opts });
  const fire = async (ms) => { const i = timers.findIndex((t) => ms === undefined || t.ms === ms); const [t] = timers.splice(i, 1); t.fn(); await w.chain; };
  return { w, out, logs, timers, fire };
}
const gb = (f, title = "[GB] Sample thread") => { for (const k of ["before", "after"]) f[k].title = title; return f; };
const setReply = (f, text) => { f.projection.turnItems.filter((i) => i.type === "assistant_message").at(-1).text = text; return f; };
const finish = async (f, opts) => { const r = harness2(startOf(f), { [f.after.id]: f.projection }, opts); await r.w.push(snap([f.before]), true); await r.w.push(upd(f.after)); return r; };

test("filters: a [GB] bot finish is kept in full with its reason", async () => {
  const { out } = await finish(setReply(gb(load("finished-started-by-agent")), "All done, PR merged."));
  assert.equal(out.length, 1); assert.equal(out[0].verdict, "keep"); assert.equal(out[0].reason, "finished");
  assert.equal(out[0].eventKind, "finished"); assert.equal(typeof out[0].text, "string"); assert.equal(out[0].route, null);
});
test("filters: a skip line carries the id, kind and reason only, never the title or text", async () => {
  const f = gb(load("finished-started-by-agent"), "Sample thread without the prefix");
  const { out } = await finish(f);
  assert.equal(out.length, 1);
  assert.deepEqual(Object.keys(out[0]).sort(), ["event", "eventId", "eventKind", "reason", "sentAt", "verdict"]);
  assert.equal(out[0].verdict, "skip"); assert.equal(out[0].reason, "no-prefix");
  assert.ok(!JSON.stringify(out[0]).includes(f.after.title));
});
test("taking [GB] off a title stops the thread at once: runs, questions, a rename only T3's thread data knows of, and held finishes", async () => {
  for (const name of ["finished-started-by-agent", "failed", "cancelled"]) {
    const f = gb(load(name)); f.after.title = "Private chat";
    const { out } = await finish(f); assert.deepEqual(out.map((e) => e.reason), ["no-prefix"], name); assert.ok(!JSON.stringify(out).includes("Private chat"));
  }
  const f = gb(load("failed")); f.projection.thread = { title: "Private chat" };
  assert.equal((await finish(f)).out[0].reason, "no-prefix");
  // put back: it counts again
  const g = gb(load("failed")), r = harness2(startOf(g), { [g.after.id]: g.projection });
  await r.w.push(snap([g.before]), true); await r.w.push(upd({ ...g.before, title: "Private chat" })); await r.w.push(upd(g.before)); await r.w.push(upd(g.after));
  assert.equal(r.out[0].reason, "failed");
  // held: dropped as soon as the title changes, and checked again when its time is up
  const h = await finish(setReply(gb(load("finished-started-by-agent")), "Waiting on CI now.")); assert.equal(h.w.held.size, 1);
  await h.w.push(upd({ ...gb(load("finished-started-by-agent")).after, title: "Private chat" })); assert.equal(h.w.held.size, 0);
  await h.fire(2 * 60 * 60 * 1000); assert.equal(h.out.length, 1);
  const k = await finish(setReply(gb(load("finished-started-by-agent")), "Waiting on CI now.")); k.w.titles.set(k.out[0].threadId || load("finished-started-by-agent").after.id, "Private chat");
  await k.fire(2 * 60 * 60 * 1000); assert.deepEqual(k.out.map((e) => e.reason), ["still-working", "no-prefix"]);
});
test("a question sent before the rename is still closed, with ids and status only: no title, answer or decision", async () => {
  const q = gb(load("question")), reads = { [q.after.id]: q.projection }, r = harness2(startOf(q), reads);
  await r.w.push(snap([q.before]), true); await r.w.push(upd(q.after));
  const done = JSON.parse(JSON.stringify(q.projection)); Object.assign(done.runtimeRequests[0], { status: "resolved", answers: { password: "hunter2 is the pass", pin: 4821 }, decision: "accept" }); reads[q.after.id] = done;
  await r.w.push(upd({ ...q.after, title: "Private chat", pendingRuntimeRequest: null }));
  assert.deepEqual(r.out.map((e) => e.reason), ["question", "resolved"]);
  const c = r.out[1]; assert.equal(c.requestId, q.requestId); assert.equal(c.threadId, q.after.id); assert.equal(c.status, "resolved");
  assert.ok(!/hunter2|4821|accept|Private|Sample/.test(JSON.stringify(c)), JSON.stringify(c));
  for (const k of ["title", "project", "answers", "decision"]) assert.ok(!(k in c), k);
});
test("a reconnect catches up on everything that ended meanwhile, oldest first: earlier runs, new threads, and a thread now running", async () => {
  const f = gb(load("finished-started-by-agent")), x = gb(load("failed")), run = f.projection.runs[0], at = (min) => new Date(Date.parse(run.completedAt) + min * 60000).toISOString();
  // idle before; during the outage one run failed and a later one finished
  const p = { ...f.projection, runs: [{ ...run, id: "run:a", ordinal: 8, status: "failed", completedAt: at(-1) }, { ...run, ordinal: 9 }] };
  x.projection.runs[0].id = "run:made"; const made = { ...x.after, id: "thread-made-meanwhile", latestRunId: "run:made" }, start = Math.min(startOf(f), startOf(x)) - 3600e3;
  const reads = { [f.after.id]: p, [made.id]: x.projection }, r = harness2(start, reads);
  await r.w.push(snap([{ ...f.after, latestRunId: "run:older" }]), true);
  await r.w.push(snap([f.after, made]), true);
  assert.deepEqual(r.out.map((e) => [e.eventKind, e.runId]), [["failed", "run:a"], ["finished", f.runId], ["failed", "run:made"]]);
  await r.w.push(snap([f.after, made]), true); assert.equal(r.out.length, 3, "no repeats on the next reconnect");
  // a failure before a run that is still going
  const s = harness2(start, { [f.after.id]: p }); await s.w.push(snap([{ ...f.after, latestRunId: "run:older" }]), true);
  await s.w.push(snap([{ ...f.after, status: "running", activeRunId: "run:c", latestRunId: "run:c" }]), true);
  assert.equal(s.out[0].eventKind, "failed");
});
test("a thread row without updatedAt is read as changed, and said so", async () => {
  const f = gb(load("failed")), t = { ...f.after }; delete t.updatedAt;
  const r = harness2(startOf(f), { [f.after.id]: f.projection }); await r.w.push(snap([]), true); await r.w.push(snap([t]), true);
  assert.equal(r.out[0].eventKind, "failed"); assert.ok(r.logs.some((l) => /1 thread\(s\) without a usable updatedAt/.test(l)));
});
test("cancels are always reported: with a message queued behind, with the next run going, and in sub-task threads", async () => {
  for (const after of [{ status: "queued" }, { status: "running", activeRunId: "run:next", latestRunId: "run:next" }]) {
    const c = gb(load("cancelled")); Object.assign(c.after, after);
    assert.equal((await finish(c)).out[0].reason, "canceled", JSON.stringify(after));
  }
  const c = gb(load("cancelled")); c.before.id = c.after.id = "thread:delegated-task:1";
  assert.equal((await finish(c)).out[0].reason, "canceled");
});
test("a question already closed, or no longer answerable, when first seen gets its opening and its closing", async () => {
  for (const [patch, status] of [[{ status: "resolved", answers: { a: "secret answer" } }, "resolved"], [{ responseCapability: { type: "not_resumable" } }, "not_resumable"]]) {
    const q = gb(load("question")); Object.assign(q.projection.runtimeRequests[0], patch);
    const r = harness2(startOf(q), { [q.after.id]: q.projection });
    await r.w.push(snap([q.before]), true); await r.w.push(upd(q.after));
    assert.deepEqual(r.out.map((e) => [e.event, e.verdict]), [["request.opened", "keep"], ["request.resolved", "keep"]]);
    assert.equal(r.out[0].answerable, false); assert.ok(r.out[0].note); assert.equal(r.out[1].status, status); assert.ok(!JSON.stringify(r.out).includes("secret answer"));
    await r.w.push(upd({ ...q.after, pendingRuntimeRequest: null })); assert.equal(r.out.length, 2);
  }
  // one that opened and closed entirely while disconnected
  const q = gb(load("question")); q.projection.runtimeRequests[0].status = "resolved"; const r = harness2(startOf(q), { [q.after.id]: q.projection });
  await r.w.push(snap([q.before]), true); await r.w.push(snap([{ ...q.after, pendingRuntimeRequest: null }]), true);
  assert.deepEqual(r.out.filter((e) => e.requestId).map((e) => e.event), ["request.opened", "request.resolved"]);
});
test("finishText: none takes the reply out of finishes; a failure keeps its error; the default keeps up to 600 characters", async () => {
  const routes = (o) => parseRoutes({ version: 1, titlePrefix: "[GB]", ...o, routes: { a: { match: [{ titlePrefix: "[GB]" }] } } });
  const f = () => setReply(gb(load("finished-started-by-agent")), "A private-ish reply, all done.");
  assert.match((await finish(f(), { routes: routes({}) })).out[0].text, /private-ish/);
  const { out } = await finish(f(), { routes: routes({ finishText: "none" }) }); assert.equal(out[0].reason, "finished"); assert.equal(out[0].lastReply, null); assert.ok(!JSON.stringify(out).includes("private-ish"));
  const x = (await finish(setReply(gb(load("failed")), "A private-ish reply."), { routes: routes({ finishText: "none" }) })).out[0]; assert.ok(x.error); assert.ok(!JSON.stringify(x).includes("private-ish"));
  assert.throws(() => routes({ finishText: "some" }), /finishText must be/); assert.throws(() => routes({ alertRoute: "nobody" }), /alertRoute must be/);
});
test("filters: a finish somebody typed in the T3 app is skipped; their cancels and failures are not", async () => {
  assert.equal((await finish(gb(load("finished-started-by-user")))).out[0].reason, "typed-by-user");
  const c = gb(load("cancelled")); for (const i of c.projection.turnItems) if (i.type === "user_message") { i.createdBy = "user"; i.creationSource = "mobile"; }
  assert.deepEqual([(await finish(c)).out[0].verdict, (await finish(c)).out[0].reason], ["keep", "canceled"]);
  const x = gb(load("failed")); for (const i of x.projection.turnItems) if (i.type === "user_message") { i.createdBy = "user"; i.creationSource = "web"; }
  assert.equal((await finish(x)).out[0].reason, "failed");
});
test("filters: the 'still working' check reads the run's own full reply, not the trimmed lastReply", async () => {
  // the 'still going' line is past lastReply's 600-character cut
  const f = setReply(gb(load("finished-started-by-agent")), "Started the first job. " + "Started another job. ".repeat(40) + "\nWaiting on CI now.");
  const { out } = await finish(f);
  assert.equal(out[0].reason, "still-working"); assert.equal(out[0].held, true);
  // a run that left no reply of its own is kept, even if an older run's reply said 'waiting'
  const g = gb(load("finished-started-by-agent")); const a = g.projection.turnItems.find((i) => i.type === "assistant_message"); a.runId = "run:older"; a.text = "Waiting on CI now.";
  assert.equal((await finish(g)).out[0].reason, "no-reply");
});
test("filters: a held 'still working' finish is kept after 2 hours if its thread starts no new run", async () => {
  const f = setReply(gb(load("finished-started-by-agent")), "Waiting on CI now.");
  const r = await finish(f);
  assert.equal(r.out[0].reason, "still-working");
  const hold = r.timers.find((t) => t.ms === 2 * 60 * 60 * 1000); assert.ok(hold);
  await r.fire(hold.ms);
  assert.equal(r.out.length, 2); assert.equal(r.out[1].verdict, "keep"); assert.equal(r.out[1].reason, "held-timeout"); assert.equal(r.out[1].eventId, r.out[0].eventId);
});
test("filters: a held finish is dropped when its thread starts a new run", async () => {
  const f = setReply(gb(load("finished-started-by-agent")), "Waiting on CI now.");
  const r = await finish(f);
  await r.w.push(upd({ ...f.after, status: "running", activeRunId: "run:next", latestRunId: "run:next" }));
  await r.fire(2 * 60 * 60 * 1000);
  assert.equal(r.out.length, 1);
});
test("filters: a [GB] question and its closing are kept; a non-[GB] question and its closing are not", async () => {
  for (const [title, want] of [["[GB] Sample", ["keep", "keep"]], ["Sample", ["skip", "skip"]]]) {
    const q = gb(load("question"), title), reads = { [q.after.id]: q.projection };
    const r = harness2(startOf(q), reads);
    await r.w.push(snap([q.before]), true);
    await r.w.push(upd(q.after));
    const done = JSON.parse(JSON.stringify(q.projection)); done.runtimeRequests[0].status = "resolved"; reads[q.after.id] = done;
    await r.w.push(upd({ ...q.after, pendingRuntimeRequest: null }));
    assert.deepEqual(r.out.map((e) => e.verdict), want, title);
    assert.deepEqual(r.out.map((e) => e.reason), want[0] === "keep" ? ["question", "resolved"] : ["no-prefix", "opening-not-sent"]);
  }
});
test("routes: a kept event gets its route; project id wins over title prefix; no route means not sent", async () => {
  const f = setReply(gb(load("finished-started-by-agent"), "[GB] Docs sample"), "All done.");
  const routes = parseRoutes({ version: 1, routes: { "my-bot": { match: [{ project: f.after.projectId }] }, other: { match: [{ titlePrefix: "[GB] Docs" }], live: true } } });
  let { out } = await finish(f, { routes });
  assert.equal(out[0].route, "my-bot"); assert.equal(out[0].routeBy, "project"); assert.equal(out[0].routeLive, false);
  const g = setReply(gb(load("finished-started-by-agent"), "[GB] Elsewhere"), "All done."); g.after.projectId = g.before.projectId = "project-other";
  ({ out } = await finish(g, { routes }));
  assert.deepEqual([out[0].verdict, out[0].reason], ["skip", "no-route"]);
});
test("routes: a project match never lets a non-[GB] thread through", async () => {
  const f = setReply(gb(load("finished-started-by-agent"), "Sample thread without the prefix"), "All done.");
  const routes = parseRoutes({ version: 1, routes: { "my-bot": { match: [{ project: f.after.projectId }] } } });
  const { out } = await finish(f, { routes });
  assert.equal(out[0].reason, "no-prefix");
});

// ---------- closings, approvals and late looks ----------
test("routes: a question's closing goes to its opening's route even after a rename", async () => {
  const q = gb(load("question"), "[GB] Docs sample"), reads = { [q.after.id]: q.projection };
  const routes = parseRoutes({ version: 1, routes: { a: { match: [{ titlePrefix: "[GB] Docs" }] }, b: { match: [{ titlePrefix: "[GB] Other" }] } } });
  const r = harness2(startOf(q), reads, { routes });
  await r.w.push(snap([q.before]), true);
  await r.w.push(upd(q.after));
  const done = JSON.parse(JSON.stringify(q.projection)); done.runtimeRequests[0].status = "resolved"; reads[q.after.id] = done;
  await r.w.push(upd({ ...q.after, title: "[GB] Other name", pendingRuntimeRequest: null }));
  assert.deepEqual(r.out.map((e) => [e.verdict, e.route]), [["keep", "a"], ["keep", "a"]]);
});
test("filters: an approval's closing says it is closed, never what was decided", async () => {
  const a = gb(load("approval")), reads = { [a.after.id]: a.projection };
  const r = harness2(startOf(a), reads);
  await r.w.push(snap([a.before]), true);
  await r.w.push(upd(a.after));
  const done = JSON.parse(JSON.stringify(a.projection)); done.runtimeRequests[0].status = "resolved"; done.runtimeRequests[0].decision = "decline"; reads[a.after.id] = done;
  await r.w.push(upd({ ...a.after, pendingRuntimeRequest: null }));
  assert.equal(r.out[1].event, "request.resolved"); assert.ok(!JSON.stringify(r.out[1]).includes("decline")); assert.equal(r.out[1].verdict, "keep"); assert.match(r.out[1].text, /^T3 approval /);
});
test("filters: a late look at an older run never replaces a newer held finish", async () => {
  const f = setReply(gb(load("finished-started-by-agent")), "Waiting on CI now.");
  const r = await finish(f); // run B held
  const older = { ...r.out[0] };
  // an older run of the same thread, read late, also says 'waiting'
  const p = JSON.parse(JSON.stringify(f.projection)), run = p.runs[0];
  p.runs.unshift({ ...run, id: "run:older", ordinal: (run.ordinal || 0) - 1, startedAt: run.startedAt, completedAt: new Date(Date.parse(run.completedAt) - 60000).toISOString() });
  p.turnItems.push({ ...p.turnItems.find((i) => i.type === "assistant_message"), runId: "run:older", text: "Waiting on review." });
  r.w.readThread = async () => JSON.parse(JSON.stringify(p));
  await r.w.reportEnd(f.after, "run:older");
  assert.equal(r.out.length, 2); assert.equal(r.out[1].reason, "still-working");
  const hold = 2 * 60 * 60 * 1000;
  while (r.timers.some((t) => t.ms === hold)) await r.fire(hold);
  const late = r.out.slice(2);
  assert.deepEqual(late.map((e) => [e.reason, e.eventId]), [["held-timeout", older.eventId]]); // the newer one, B, is still sent
});
test("filters: a run only queued in the thread doesn't drop a held finish", async () => {
  const f = setReply(gb(load("finished-started-by-agent")), "Waiting on CI now.");
  const r = await finish(f);
  await r.w.push(upd({ ...f.after, status: "queued", activeRunId: null, latestRunId: "run:queued" }));
  await r.w.push(upd({ ...f.after })); // the queued run was removed
  await r.fire(2 * 60 * 60 * 1000);
  assert.equal(r.out.at(-1).reason, "held-timeout");
});

test("the socket closing marks titles stale at once, not after the queued work", async (t) => {
  const f = load("finished-started-by-agent");
  let release; const gate = new Promise((r) => { release = r; });
  const { w } = harness(startOf(f), { [f.after.id]: async () => { await gate; return f.projection; } });
  w.titlePrefix = "[GB]";
  let ws; class WS { constructor() { ws = this; } send() {} close() {} }
  const done = connect({ base: "http://127.0.0.1:1", H: {}, WS, log: () => {}, onValue: (v, first) => w.push(v, first), onClose: () => w.offline() });
  const chunk = (...values) => ws.onmessage({ data: JSON.stringify([{ _tag: "Chunk", requestId: "1", values }]) });
  t.after(() => ws.onclose()); // so a failed assert doesn't leave connect's ping timer running
  const gb = (x) => ({ ...x, title: "[GB] Sample" }), event = { event: "thread.finished", threadId: f.after.id };
  chunk(snap([gb(f.before)]), upd(gb(f.after))); // the run's end is now queued behind a thread read that hasn't answered
  assert.equal(w.mayForward(event), true);
  ws.onclose();
  assert.equal(w.mayForward(event), null, "not known until T3's next list");
  release(); await done;
});

test("reconnect: an earlier run that failed behind a newer one, with T3's record still showing it going, is looked at until it is whole", async () => {
  const f = load("failed"), [run] = f.projection.runs, whole = { ...run };
  const newer = { ...run, id: "run:newer", ordinal: 2, status: "running", startedAt: run.completedAt, completedAt: null };
  const reads = { [f.after.id]: f.projection };
  const { w, out, fire } = harness(startOf(f), reads);
  await w.push(snap([{ ...f.after, status: "completed", latestRunId: "run:older" }]), true);
  Object.assign(run, { status: "running", completedAt: null }); f.projection.runs.push(newer);
  await w.push(snap([{ ...f.after, status: "running", activeRunId: newer.id, latestRunId: newer.id }]), true); // reconnect
  assert.deepEqual([...w.pendingEnds.keys()], [run.id]); assert.equal(out.length, 0);
  Object.assign(run, whole); await fire();
  assert.deepEqual(out.map((e) => [e.eventKind, e.runId]), [["failed", run.id]]); assert.equal(w.pendingEnds.size, 0);
});
