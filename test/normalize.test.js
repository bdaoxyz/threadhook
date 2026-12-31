"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const N = require("../src/normalize");

const load = (name) => JSON.parse(JSON.stringify(require(`./fixtures/${name}.json`)));
const ctx = (extra = {}) => ({ machine: "test-mac", projectTitle: (id) => (id ? "Sample project" : null), now: Date.parse("2027-01-01T00:00:00Z"), home: "/Users/sample", ...extra });
const end = (name, extra) => { const f = load(name); return N.runEnd(f.after, f.projection, f.runId, ctx(extra)); };

test("finished, started by a bot over MCP", () => {
  const f = load("finished-started-by-agent"), { e } = N.runEnd(f.after, f.projection, f.runId, ctx());
  assert.equal(e.event, "thread.finished"); assert.equal(e.kind, "thread-finished"); assert.equal(e.eventKind, "finished");
  assert.equal(e.threadId, f.after.id); assert.equal(e.title, f.after.title); assert.equal(e.projectId, f.after.projectId); assert.equal(e.project, "Sample project");
  assert.equal(e.runId, f.runId); assert.equal(e.machine, "test-mac");
  // the run also has a steer message; the one that started it wins
  assert.deepEqual(e.startedBy, { createdBy: "agent", creationSource: "mcp", inputIntent: "turn_start" });
  assert.equal(e.route, null); assert.equal(e.relayVersion, N.RELAY_VERSION);
  assert.equal(e.eventId, crypto.createHash("sha256").update(`thread.finished|${f.runId}`).digest("hex").slice(0, 16));
  assert.match(e.text, /^T3 thread ".+" \(Sample project\) on test-mac finished at /);
  assert.equal(typeof e.lastReply, "string");
});

test("finished, typed by a person in the T3 app", () => {
  const { e } = end("finished-started-by-user");
  assert.equal(e.eventKind, "finished");
  assert.deepEqual(e.startedBy, { createdBy: "user", creationSource: "web", inputIntent: "turn_start" });
});

test("cancelled (interrupted run)", () => {
  const { e } = end("cancelled");
  assert.equal(e.event, "thread.cancelled"); assert.equal(e.eventKind, "canceled");
});

test("failed carries the error", () => {
  const { e } = end("failed");
  assert.equal(e.event, "thread.failed"); assert.equal(e.eventKind, "failed");
  assert.equal(e.error, "Sample error message for the fixture.");
});

test("a finish whose thread goes on with its queued next message is not an end", () => {
  assert.match(end("queued-next").skip, /going on with its next queued message/);
});

test("a failure counts even when the thread has a queued next message", () => {
  const f = load("failed"); f.after.status = "queued";
  assert.equal(N.runEnd(f.after, f.projection, f.runId, ctx()).e.eventKind, "failed");
});

test("context, reply and error come from the run itself, never from another run", () => {
  const q = load("question"), it = q.projection.turnItems.find((i) => i.type === "user_input_request"), at = q.projection.turnItems.indexOf(it), open = () => N.requestOpened(q.after, q.projection, q.projection.runtimeRequests[0], ctx()).e;
  q.projection.turnItems.splice(at, 0, { type: "assistant_message", runId: "run:other", text: "words from another run" });
  assert.ok(!JSON.stringify(open()).includes("another run")); assert.match(open().context, /^Task: /);
  q.projection.turnItems.splice(at, 0, { type: "assistant_message", runId: it.runId, text: "words from this run" });
  assert.equal(open().context, "words from this run");
  delete it.runId; assert.equal(open().context, undefined);
  const f = load("failed"); for (const i of f.projection.turnItems) if (i.type === "assistant_message") i.runId = "run:other";
  assert.equal(N.runEnd(f.after, f.projection, f.runId, ctx()).e.lastReply, null);
  assert.equal(N.runEnd({ ...f.after, latestRunId: "run:newer" }, f.projection, f.runId, ctx()).e.error, undefined);
});

test("sub-task threads: a finish isn't reported, a failure or cancel is", () => {
  assert.match(end("subtask-finished").skip, /sub-task/);
  const f = load("subtask-finished"); f.projection.runs[0].status = "failed";
  assert.equal(N.runEnd(f.after, f.projection, f.runId, ctx()).e.eventKind, "failed");
  f.projection.runs[0].status = "interrupted"; assert.equal(N.runEnd(f.after, f.projection, f.runId, ctx()).e.eventKind, "canceled");
});

test("a run that never started is not an end", () => {
  const f = load("cancelled"); f.projection.runs[0].startedAt = null;
  assert.ok(N.runEnd(f.after, f.projection, f.runId, ctx()).skip);
});

test("question", () => {
  const f = load("question"), r = f.projection.runtimeRequests[0];
  const { e } = N.requestOpened(f.after, f.projection, r, ctx());
  assert.equal(e.event, "request.opened"); assert.equal(e.eventKind, "question"); assert.equal(e.kind, "user_input");
  assert.equal(e.requestId, f.requestId); assert.equal(e.runId, f.runId); assert.equal(e.questions.length, 1);
  assert.equal(e.questions[0].options.length, 3);
  assert.deepEqual(e.startedBy, { createdBy: "user", creationSource: "web", inputIntent: "turn_start" });
  assert.equal(e.eventId, crypto.createHash("sha256").update(`request.opened|${f.requestId}`).digest("hex").slice(0, 16));
  assert.match(e.text, /^T3 question in /);
});

test("approval", () => {
  const f = load("approval"), r = f.projection.runtimeRequests[0];
  const { e } = N.requestOpened(f.after, f.projection, r, ctx());
  assert.equal(e.eventKind, "approval"); assert.equal(e.approval.requestKind, "mcp-elicitation");
  assert.ok(e.approval.options.length >= 2);
  assert.deepEqual(e.startedBy, { createdBy: "agent", creationSource: "mcp", inputIntent: "turn_start" });
});

test("tool calls, auth refreshes, closed and not-resumable requests are not reported", () => {
  const f = load("question"), r = f.projection.runtimeRequests[0];
  for (const kind of ["dynamic_tool_call", "auth_refresh"]) assert.ok(N.requestOpened(f.after, f.projection, { ...r, kind }, ctx()).skip);
  assert.ok(N.requestOpened(f.after, f.projection, { ...r, status: "resolved" }, ctx()).skip);
  assert.ok(N.requestOpened(f.after, f.projection, { ...r, responseCapability: { type: "not_resumable" } }, ctx()).skip);
});

test("request closed", () => {
  const f = load("question"), r = { ...f.projection.runtimeRequests[0], status: "resolved", resolvedAt: "2026-01-12T09:00:00.000Z", answers: { q: "Yes" } };
  const { e } = N.requestResolved(f.after, r.id, r, ctx());
  assert.equal(e.event, "request.resolved"); assert.equal(e.eventKind, "resolved"); assert.equal(e.status, "resolved");
  assert.equal(e.text, `T3 question ${r.id} in thread ${f.after.id} is closed: resolved`);
  assert.deepEqual(Object.keys(e).sort(), ["event", "eventId", "eventKind", "kind", "machine", "projectId", "relayVersion", "requestId", "resolvedAt", "route", "sentAt", "status", "text", "threadId"]);
  // one saved by an older version loses the answer before it is sent
  const old = N.bareResolved({ ...e, title: "Old title", answers: { password: "hunter2" }, text: "closed: resolved - hunter2" });
  assert.ok(!/hunter2|Old title/.test(JSON.stringify(old))); assert.equal(old.eventId, e.eventId);
  assert.equal(N.requestResolved(f.after, r.id, null, ctx(), "archived").e.status, "archived");
});

test("who started the run: steers and missing data", () => {
  const f = load("finished-started-by-agent"), run = f.projection.runs[0];
  // a person steering a bot's run doesn't make it theirs
  const steer = f.projection.turnItems.find((i) => i.inputIntent === "steer"); steer.createdBy = "user"; steer.creationSource = "mobile";
  assert.equal(N.startedBy(f.projection, run).createdBy, "agent");
  // no userMessageId: the first non-steer message of the run
  assert.equal(N.startedBy(f.projection, { ...run, userMessageId: null }).createdBy, "agent");
  // only the messages list has it
  const p2 = { ...f.projection, turnItems: [] };
  assert.equal(N.startedBy(p2, run).createdBy, "agent");
  // T3 didn't say
  assert.equal(N.startedBy({ turnItems: [], messages: [] }, run), null);
  const p3 = load("finished-started-by-agent").projection; for (const i of p3.turnItems) delete i.createdBy; p3.messages = [];
  assert.equal(N.startedBy(p3, p3.runs[0]), null);
});

test("text is redacted; ids are kept", () => {
  const f = load("finished-started-by-agent");
  const said = f.projection.turnItems.filter((i) => i.type === "assistant_message").at(-1);
  const fakeKey = "sk-ant-" + "A".repeat(30);
  said.text = `Done. Used ${fakeKey} from /Users/sample/Projects/x and token: hunter2hunter2`;
  const { e } = N.runEnd(f.after, f.projection, f.runId, ctx());
  assert.ok(!e.lastReply.includes(fakeKey) && !e.text.includes(fakeKey));
  assert.ok(!e.lastReply.includes("/Users/sample") && e.lastReply.includes("~/Projects/x"));
  assert.ok(!e.lastReply.includes("hunter2"));
  assert.equal(e.threadId, f.after.id);
});

test("eventId is the same on every try", () => {
  const a = end("finished-started-by-agent", { now: 1 }).e, b = end("finished-started-by-agent", { now: 2 }).e;
  assert.equal(a.eventId, b.eventId); assert.notEqual(a.sentAt, b.sentAt);
});

test("test event", () => {
  const e = N.testEvent(ctx());
  assert.equal(e.event, "test"); assert.equal(e.eventKind, "test"); assert.equal(e.machine, "test-mac"); assert.equal(e.route, null);
});

test("shape checks name what's missing", () => {
  const f = load("finished-started-by-agent");
  assert.deepEqual(N.snapshotProblems({ threads: [f.after], projects: [{ id: "p", title: "P" }] }), []);
  const t = { ...f.after }; delete t.activeRunId;
  assert.deepEqual(N.snapshotProblems({ threads: [t], projects: [] }), ["thread.activeRunId"]);
  assert.deepEqual(N.snapshotProblems({}), ["snapshot.threads/projects"]);
  assert.deepEqual(N.threadProblems(f.projection), []);
  assert.deepEqual(N.threadProblems({ ...f.projection, runs: undefined }), ["projection.runs"]);
  const p = load("question").projection; delete p.runtimeRequests[0].createdAt;
  assert.deepEqual(N.threadProblems(p), ["runtimeRequest.createdAt"]);
});

test("key=value secrets with a prefixed key, and secrets under id-like keys, are redacted", () => {
  const f = load("finished-started-by-agent");
  const said = f.projection.turnItems.filter((i) => i.type === "assistant_message").at(-1);
  said.text = "Callback was https://x.test/cb?access_token=opaqueValue123456 and db_password: s3cretpass";
  const { e } = N.runEnd(f.after, f.projection, f.runId, ctx());
  assert.ok(!e.lastReply.includes("opaqueValue123456") && !e.lastReply.includes("s3cretpass"), e.lastReply);
  const { cleanEvent } = require("../src/redact");
  const fakeKey = "sk-ant-" + "B".repeat(30);
  const out = cleanEvent({ answers: { accountId: fakeKey }, threadId: "thread-1" }, "", "/Users/sample");
  assert.equal(out.answers.accountId, "[redacted]"); assert.equal(out.threadId, "thread-1");
});
