"use strict";
// Delivery end to end against a local mock webhook server (127.0.0.1 only; nothing real is ever contacted).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const { Deliverer, postOnce, rateLimitPause } = require("../src/deliver");
const { Store } = require("../src/state");
const S = require("../src/secrets");
const N = require("../src/normalize");
const { SECRETS, privateDir, writePrivate, mockServer, botsSetup } = require("./helpers");

const FAST = { firstRetryMs: 5, retryMs: 5, maxRetryMs: 10, timeoutMs: 300 };
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 5)); } };
let n = 0;
const ev = (event = "thread.finished") => ({ ...N.testEvent({ machine: "test-mac", now: Date.now() + n++ }), event, eventKind: event === "request.opened" ? "question" : "finished", route: "x" });

async function harness(mock, extra = {}, secrets) {
  const dir = privateDir(), { botsFile } = botsSetup(dir, mock, secrets ? { secrets } : {});
  const store = new Store(path.join(dir, "state")), logs = [];
  const bots = S.loadBots(botsFile).bots;
  const d = new Deliverer({ store, bots, log: (m) => logs.push(m), ...FAST, ...extra });
  return { dir, botsFile, store, bots, d, logs };
}

test("all 3 signing styles: a good signature is accepted, delivered once, with the event id as idempotency key", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const { d, store, logs } = await harness(mock);
  const sent = {};
  for (const route of ["sw", "gh", "bearer"]) { sent[route] = ev(); d.enqueue(route, sent[route]); }
  await until(() => mock.processed.length === 3); await d.settled();
  for (const r of mock.requests) { assert.equal(r.ok, true, r.style); assert.equal(r.headers["content-type"], "application/json"); }
  assert.deepEqual(new Set(mock.processed.map((p) => p.key)), new Set(Object.values(sent).map((e) => e.eventId)));
  assert.equal(mock.requests.find((r) => r.style === "standard-webhooks").headers["webhook-id"], sent.sw.eventId);
  for (const e of Object.values(sent)) assert.ok(store.data.delivery.delivered[e.eventId]);
  assert.equal(d.enqueue("sw", sent.sw), false); // already delivered: never queued again
  assert.ok(logs.some((l) => /^acknowledged: thread\.finished .* -> HTTP 200$/.test(l)), logs.join("\n"));
});

test("all 3 signing styles: a bad signature is rejected (401), retried 10 times, then dead-lettered", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const wrong = { "standard-webhooks": "whsec_" + Buffer.from("not-the-mock-key-0123456789abcd").toString("base64"), "github-hmac": "not the mock's github secret 01", bearer: "not-the-mock-bearer-token-0123456" };
  const { d, store, logs } = await harness(mock, {}, wrong);
  for (const route of ["sw", "gh", "bearer"]) d.enqueue(route, ev());
  await until(() => logs.filter((l) => l.startsWith("DEAD_LETTER")).length === 3); await d.settled();
  assert.equal(mock.processed.length, 0);
  assert.equal(mock.requests.length, 30); assert.ok(mock.requests.every((r) => !r.ok));
  assert.ok(logs.some((l) => l.includes("HTTP 401 (check this bot's secret and auth style)")));
  const dead = fs.readFileSync(store.deadFile, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(dead.length, 3); assert.ok(dead.every((x) => x.lastStatus === 401 && /refused 10 times/.test(x.reason)));
  assert.equal(fs.statSync(store.deadFile).mode & 0o777, 0o600);
  assert.deepEqual(store.data.delivery.outbox, {});
});

test("a 5xx is retried and then delivered once", async (t) => {
  const mock = await mockServer(); t.after(mock.close); mock.plan.push(500, 503);
  const { d } = await harness(mock);
  const e = ev(); d.enqueue("sw", e);
  await until(() => mock.processed.length === 1); await d.settled();
  assert.equal(mock.requests.length, 3); assert.equal(mock.processed.length, 1);
  assert.ok(mock.requests.every((r) => r.key === e.eventId && r.headers["webhook-id"] === e.eventId));
});

test("a lost answer (taken, then the connection drops): the retry has the same key, so the event runs once", async (t) => {
  const mock = await mockServer(); t.after(mock.close); mock.plan.push("drop");
  for (const route of ["sw", "gh", "bearer"]) {
    const { d } = await harness(mock);
    const e = ev(); const before = mock.requests.length; mock.plan.splice(0, mock.plan.length, "drop");
    d.enqueue(route, e);
    await until(() => mock.requests.length - before === 2); await d.settled();
    const reqs = mock.requests.slice(before);
    assert.ok(reqs.every((r) => r.ok && r.key === e.eventId), route);
    assert.equal(mock.processed.filter((p) => p.key === e.eventId).length, 1, route);
  }
});

test("timeouts: a finish goes to the dead-letter file after 3; a question is kept and tried again in an hour", async (t) => {
  const mock = await mockServer(); t.after(mock.close); mock.plan.push("hang", "hang", "hang", "hang", "hang", "hang");
  const { d, store, logs } = await harness(mock, { timeoutMs: 100 });
  const fin = ev("thread.finished"), q = ev("request.opened");
  d.enqueue("sw", fin); d.enqueue("gh", q);
  await until(() => logs.some((l) => l.startsWith("DEAD_LETTER")) && (store.data.delivery.outbox.gh || {})[q.eventId]?.timeouts === 3, 8000); await d.settled();
  assert.match(logs.find((l) => l.startsWith("DEAD_LETTER")), /no answer in time 3 times/);
  const item = store.data.delivery.outbox.gh[q.eventId];
  assert.ok(item.notBefore - Date.now() > 50 * 60000, "question waits about an hour");
  d.stop();
});

test("429: the route pauses until Retry-After (at least a minute), then the event waits", async (t) => {
  const mock = await mockServer(); t.after(mock.close); mock.plan.push(429);
  const { d, store } = await harness(mock);
  const e = ev(); d.enqueue("sw", e);
  await until(() => store.data.delivery.pausedUntil.sw); await d.settled();
  assert.ok(store.data.delivery.pausedUntil.sw - Date.now() > 55000);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mock.requests.length, 1); assert.ok(store.data.delivery.outbox.sw[e.eventId]);
  d.stop();
  assert.equal(rateLimitPause(429, "", "120", 0, 1), 120000);
  assert.equal(rateLimitPause(400, "rate limit exceeded", null, 0, 900000), 900000);
  assert.equal(rateLimitPause(500, "", null, 0, 1), 0);
});

test("restart: what wasn't delivered is sent by the next run; what was delivered never again", async (t) => {
  const mock = await mockServer(); t.after(mock.close); mock.plan.push(500);
  const a = await harness(mock, { firstRetryMs: 400 });
  const e = ev(); a.d.enqueue("sw", e);
  await until(() => mock.requests.length === 1); await a.d.settled(); a.d.stop();
  assert.equal(mock.processed.length, 0);
  // a new process over the same state folder
  const store2 = new Store(path.join(a.dir, "state")), d2 = new Deliverer({ store: store2, bots: a.bots, ...FAST });
  assert.equal(store2.fresh, false);
  // its saved wait still holds, however often it is started again
  d2.start(); d2.start(); await new Promise((r) => setTimeout(r, 100)); assert.equal(mock.requests.length, 1, "not tried before its time");
  assert.ok(store2.data.delivery.downUntil.sw > 0); await until(() => mock.processed.length === 1); await d2.settled();
  const store3 = new Store(path.join(a.dir, "state")), d3 = new Deliverer({ store: store3, bots: a.bots, ...FAST });
  d3.start(); assert.equal(d3.enqueue("sw", e), false); await d3.settled();
  assert.equal(mock.requests.length, 2); assert.equal(mock.processed.length, 1);
});

test("a finish not delivered for an hour goes to the dead-letter file instead of arriving late", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  let now = Date.now();
  const { d, logs } = await harness(mock, { clock: () => now });
  d.d.outbox.sw = { old: { e: { ...ev(), eventId: "old" }, since: now - 2 * 3600e3, rounds: 3, notBefore: 0, timeouts: 0 } };
  d.start(); await until(() => logs.some((l) => l.startsWith("DEAD_LETTER"))); await d.settled();
  assert.equal(mock.requests.length, 0);
});

test("nothing secret leaks: no URL, secret or signature in the logs, state file or dead-letter file", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const { d, store, logs } = await harness(mock);
  const kept = { sw: ev(), gh: ev(), bearer: ev() }, gone = { sw: ev(), gh: ev(), bearer: ev() };
  for (const e of Object.values(gone)) mock.reject.add(e.eventId);
  mock.plan.push(500, "drop");
  for (const r of Object.keys(kept)) { d.enqueue(r, kept[r]); d.enqueue(r, gone[r]); }
  d.o.retryForMs = 300; // the rejected ones reach their 24 hours quickly
  await until(() => logs.filter((l) => l.startsWith("DEAD_LETTER")).length === 3 && mock.processed.length === 3, 8000); await d.settled();
  assert.equal(fs.readFileSync(store.deadFile, "utf8").trim().split("\n").length, 3);
  const files = [fs.readFileSync(store.file, "utf8"), fs.readFileSync(store.deadFile, "utf8")].join("\n") + logs.join("\n");
  const sigs = mock.requests.flatMap((r) => [r.headers["webhook-signature"], r.headers["x-hub-signature-256"], r.headers.authorization]).filter(Boolean);
  const needles = [...Object.values(SECRETS), SECRETS["standard-webhooks"].slice(6), ...["standard-webhooks", "github-hmac", "bearer"].map(mock.url), ...sigs, ...sigs.map((s) => s.replace(/^(v1,|sha256=|Bearer )/, ""))];
  for (const x of needles) assert.ok(!files.includes(x), `leaked: ${x.slice(0, 12)}...`);
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  d.stop();
});

test("postOnce never follows a redirect (a bearer secret can't be sent on to another host)", async (t) => {
  const http = require("http");
  let followed = 0;
  const target = http.createServer((q, r) => { followed++; r.end("ok"); }); await new Promise((r) => target.listen(0, "127.0.0.1", r));
  const hop = http.createServer((q, r) => { r.writeHead(307, { location: `http://127.0.0.1:${target.address().port}/` }); r.end(); }); await new Promise((r) => hop.listen(0, "127.0.0.1", r));
  t.after(() => { target.close(); hop.close(); });
  const dir = privateDir(), f = writePrivate(path.join(dir, "secrets", "b"), SECRETS.bearer);
  const b = writePrivate(path.join(dir, "bots.json"), JSON.stringify({ version: 1, allowedHosts: ["127.0.0.1"], bots: { b: { url: `http://127.0.0.1:${hop.address().port}/x`, auth: "bearer", secretFile: f } } }));
  const r = await postOnce(S.loadBots(b).bots.get("b"), ev());
  assert.equal(r.ok, false); assert.equal(followed, 0);
});

test("a route that is no longer live sends nothing more; what it had waiting goes to the dead-letter file", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  let live = true;
  const { d, store, logs } = await harness(mock, { isLive: () => live, firstRetryMs: 60000 });
  mock.plan.push(500); d.enqueue("sw", ev());
  await until(() => mock.requests.length === 1); await d.settled();
  live = false; d.kick("sw", 0); await until(() => logs.some((l) => l.includes("its route is no longer live"))); await d.settled();
  d.start(); await new Promise((r) => setTimeout(r, 30));
  assert.equal(mock.requests.length, 1); assert.deepEqual(store.data.delivery.outbox, {});
});

test("deadlines are checked before every attempt: a question waiting over 24 hours is never sent late", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const { d, logs } = await harness(mock);
  const e = ev("request.opened");
  d.d.outbox.sw = { [e.eventId]: { e, since: Date.now() - 25 * 3600e3, rounds: 50, notBefore: 0, timeouts: 0 } };
  d.start(); await until(() => logs.some((l) => /DEAD_LETTER.*not delivered in 24 hours/.test(l))); await d.settled();
  assert.equal(mock.requests.length, 0);
});

test("what is waiting for a thread whose title lost its prefix is withdrawn: not sent, not a dead letter; nothing goes out before titles are known", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  let may = null; const { d, store, logs } = await harness(mock, { allow: (e) => (e.event === "request.resolved" ? true : may), firstRetryMs: 20 });
  const fin = ev(), open = ev("request.opened"), asked = ev("request.opened"); for (const x of [open, asked]) x.eventId = N.eventIdOf(x);
  for (const x of [fin, open, closing(open)]) d.enqueue("sw", x);
  await new Promise((r) => setTimeout(r, 60)); assert.equal(mock.requests.length, 0, "titles not known yet: it waits");
  may = false; d.recheck(); await until(() => !Object.keys(store.data.delivery.outbox.sw || {}).length); await d.settled();
  assert.equal(mock.requests.length, 0); assert.ok(!fs.existsSync(store.deadFile)); assert.equal(logs.filter((l) => l.startsWith("withdrawn: ")).length, 3);
  // the bot may already have this question (its answer was lost): the closing still goes
  may = true; mock.plan.push("drop"); d.enqueue("sw", asked); await until(() => mock.requests.length === 1); may = false;
  d.enqueue("sw", closing(asked)); await until(() => mock.requests.length === 2); await d.settled();
  assert.equal(JSON.parse(mock.requests[1].body).event, "request.resolved"); d.stop();
});

test("stopped in the middle of sending a question: if it is withdrawn afterwards, its closing still goes", async (t) => {
  const mock = await mockServer(); t.after(mock.close); const { d, store, bots, dir } = await harness(mock, { timeoutMs: 5000 });
  const open = ev("request.opened"); open.eventId = N.eventIdOf(open); mock.plan.push("hang"); d.enqueue("sw", open); await until(() => mock.requests.length === 1); d.stop();
  const s2 = new Store(path.join(dir, "state")), d2 = new Deliverer({ store: s2, bots, ...FAST, allow: (e) => e.event === "request.resolved" });
  d2.start(); await until(() => !d2.queued("sw")); d2.enqueue("sw", closing(open)); await until(() => mock.requests.length === 2); assert.equal(JSON.parse(mock.requests[1].body).event, "request.resolved"); await d2.settled(); d2.stop();
  // a plain refusal isn't "maybe": then the closing goes with it
  let may = true; const r = await harness(mock, { allow: (e) => e.event === "request.resolved" || may }), no = ev("request.opened"); no.requestId = "q-no"; no.eventId = N.eventIdOf(no);
  mock.plan.push(400); r.d.enqueue("sw", no); await until(() => mock.requests.length === 3); may = false; r.d.recheck(); await until(() => !r.d.queued("sw")); r.d.enqueue("sw", closing(no)); await until(() => !r.d.queued("sw")); assert.equal(mock.requests.length, 3); r.d.stop();
});

test("an outbox saved by an older version with an answer in it: the answer is gone from what is sent and from the state file", async (t) => {
  const mock = await mockServer(); t.after(mock.close); const { store, bots } = await harness(mock);
  const old = { ...closing(ev("request.opened")), answers: { password: "hunter2 is the pass" }, text: "is closed: resolved - hunter2 is the pass", title: "[GB] x" };
  store.data.delivery = { outbox: { sw: { [old.eventId]: { e: old, since: Date.now(), rounds: 0, notBefore: 0 } } }, delivered: {}, dead: {} };
  const d = new Deliverer({ store, bots, ...FAST }); store.save(); assert.ok(!fs.readFileSync(store.file, "utf8").includes("hunter2"));
  d.start(); await until(() => mock.requests.length === 1); await d.settled(); assert.ok(!mock.requests[0].body.includes("hunter2"));
});

test("disk use is capped: dead letters by age and size, waiting events and remembered ids by number", async (t) => {
  const mock = await mockServer(); t.after(mock.close); const { newest, readDead } = require("../src/state");
  const { d, store, dir } = await harness(mock, { maxQueued: 2, allow: () => null });
  for (let i = 0; i < 4; i++) d.enqueue("sw", ev()); await until(() => readDead(store.deadFile).length === 2); await d.settled(); d.stop();
  assert.equal(d.queued("sw"), 2); assert.match(readDead(store.deadFile)[0].reason, /more than 2 events were waiting/);
  const row = (days, text) => JSON.stringify({ at: new Date(Date.now() - days * 864e5).toISOString(), route: "sw", reason: "x", e: { text } }) + "\n";
  fs.writeFileSync(store.deadFile, row(31, "too old") + row(2, "a".repeat(700000)) + row(1, "b".repeat(700000)), { mode: 0o600 }); fs.writeFileSync(path.join(dir, "state", `state.json.bad-${Date.now() - 40 * 864e5}`), "x");
  const logs = [], s = new Store(path.join(dir, "state"), { lock: true, log: (m) => logs.push(m) }); s.unlock();
  const text = fs.readFileSync(store.deadFile, "utf8"); assert.ok(!/too old|aaa/.test(text) && /bbb/.test(text)); assert.match(logs[0], /trimmed: 2 old entries/); assert.equal(fs.statSync(store.deadFile).mode & 0o777, 0o600);
  assert.ok(!fs.readdirSync(path.join(dir, "state")).some((n) => n.includes(".bad-")));
  assert.equal(Object.keys(newest(Array.from({ length: 25000 }, (_, i) => [`e${i}`, 5]), 1)).length, 20000); assert.deepEqual(newest([["a", 1], ["b", 9]], 5), { b: 9 });
});

const closing = (open) => ({ ...open, event: "request.resolved", eventKind: "resolved", eventId: require("../src/normalize").eventIdOf({ event: "request.resolved", requestId: open.requestId }) });
test("a question's closing waits for its opening; if the opening dies, so does the closing", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const { d, logs } = await harness(mock, { firstRetryMs: 40 });
  const open = ev("request.opened"); open.eventId = require("../src/normalize").eventIdOf(open);
  mock.plan.push(500); d.enqueue("sw", open); d.enqueue("sw", closing(open));
  await until(() => mock.processed.length === 2); await d.settled();
  assert.deepEqual(mock.requests.map((r) => JSON.parse(r.body).event), ["request.opened", "request.opened", "request.resolved"]);
  // the opening is refused for good: its closing is set aside without being sent
  const { d: d2, logs: logs2 } = await harness(mock, { max4xx: 1 });
  const open2 = ev("request.opened"); open2.eventId = require("../src/normalize").eventIdOf(open2);
  const before = mock.requests.length; mock.plan.push(400);
  d2.enqueue("sw", open2); d2.enqueue("sw", closing(open2));
  await until(() => logs2.filter((l) => l.startsWith("DEAD_LETTER")).length === 2); await d2.settled();
  assert.equal(mock.requests.length - before, 1); assert.match(logs2.at(-1), /its question was never delivered/);
});

test("only refusals count toward the 10: nine 5xx then one 4xx don't dead-letter an event", async (t) => {
  const mock = await mockServer(); t.after(mock.close); mock.plan.push(500, 500, 500, 500, 500, 500, 500, 500, 500, 400);
  const { d, logs } = await harness(mock);
  d.enqueue("sw", ev("request.opened"));
  await until(() => mock.processed.length === 1, 8000); await d.settled();
  assert.ok(!logs.some((l) => l.startsWith("DEAD_LETTER")));
});

test("one event a bot keeps refusing doesn't hold up the others", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const { d } = await harness(mock);
  const bad = ev("request.opened"), good = ev("thread.finished"); mock.reject.add(bad.eventId);
  d.enqueue("sw", bad); d.enqueue("sw", good);
  await until(() => mock.processed.some((p) => p.key === good.eventId)); d.stop(); await d.settled();
});

test("if the dead-letter file can't be written, the event stays queued (never lost)", async (t) => {
  const mock = await mockServer(); t.after(mock.close); mock.plan.push(400);
  const { d, store } = await harness(mock, { max4xx: 1 });
  fs.mkdirSync(store.deadFile); // a folder where the file should be: appending fails
  const e = ev(); d.enqueue("sw", e);
  await until(() => mock.requests.length === 1); await d.settled(); d.stop();
  assert.ok(store.data.delivery.outbox.sw[e.eventId] || JSON.parse(fs.readFileSync(store.file, "utf8")).delivery.outbox.sw[e.eventId]);
});
