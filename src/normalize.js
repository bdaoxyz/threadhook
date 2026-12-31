// Turns T3's thread data into threadhook events. Pure functions: no network, no clock unless passed in.
// Event shape, run-end rules, request details and the summary text are ported from T3 Tots v1.5.1
// tools/t3listen (MIT, Copyright (c) 2026 Deepusleepy). See NOTICE.
// New here: eventKind, startedBy, route, relayVersion, and the shape checks.
"use strict";
const crypto = require("crypto");
const { clean, cleanEvent, trim } = require("./redact");

const RELAY_VERSION = require("../package.json").version;
const SKIP_KINDS = new Set(["dynamic_tool_call", "auth_refresh"]); // never reported (same as T3 Tots)
const END = { completed: "thread.finished", failed: "thread.failed", error: "thread.failed", cancelled: "thread.cancelled", interrupted: "thread.cancelled" };
const END_WORD = { "thread.finished": "finished", "thread.failed": "failed", "thread.cancelled": "was cancelled" };
const DELEGATED = "thread:delegated-task:", ACTIVE = new Set(["running", "starting"]);
// eventKind: one plain word per event, on top of T3 Tots' own `event` and `kind` fields (kept unchanged for routine prompts)
const RUN_KIND = { "thread.finished": "finished", "thread.failed": "failed", "thread.cancelled": "canceled" };
const STEERS = new Set(["steer", "promoted_queued_to_steer"]); // messages added to a run already going; they didn't start it

const END_EVENTS = new Set(Object.values(END));
const isActive = (t) => !!(t && (t.activeRunId || ACTIVE.has(t.status)));
const isBusy = (t) => isActive(t) || (t && t.status === "queued"); // a queued message is about to start
const txt = (x) => x.text ?? x.content ?? (x.message && x.message.text);
const byOrdinal = (a, b) => (a.ordinal || 0) - (b.ordinal || 0);

// "Oct 21, 7:16 PM IST"; same as T3 Tots
const tzName = (d) => { let fb = "";
  for (const l of [undefined, "en-IN", "en-GB", "en-AU", "en-US"]) { try { const n = (new Intl.DateTimeFormat(l, { timeZoneName: "short" }).formatToParts(d).find((x) => x.type === "timeZoneName") || {}).value || "";
    if (n && !/^(GMT|UTC)([+-]|$)/.test(n)) return n; fb = fb || n; } catch {} }
  return fb; };
const localTime = (iso) => { const d = new Date(iso); if (!iso || !Number.isFinite(d.getTime())) return iso;
  return `${d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })} ${tzName(d)}`.trim(); };

// Who sent the message that started this run. T3 puts createdBy ("user" = typed in T3's web or mobile app, "agent" = a
// bot or tool) and creationSource ("web", "mobile", "mcp", "provider", ...) on each user_message. null when T3 doesn't say.
function startedBy(p, run) {
  if (!run) return null;
  const msgs = (p.turnItems || []).filter((i) => i.type === "user_message");
  let m = run.userMessageId ? msgs.find((i) => i.messageId === run.userMessageId) : null;
  if (!m && run.userMessageId) m = (p.messages || []).find((x) => x.id === run.userMessageId) || null;
  if (!m) m = msgs.filter((i) => i.runId === run.id && !STEERS.has(i.inputIntent)).sort(byOrdinal)[0] || null;
  if (!m || typeof m.createdBy !== "string") return null;
  return { createdBy: m.createdBy, creationSource: m.creationSource || null, inputIntent: m.inputIntent || null };
}

// true when the starting message was found by the run's own userMessageId (not a best guess from the run's messages)
function starterExact(p, run) {
  if (!run || !run.userMessageId) return false;
  return (p.turnItems || []).some((i) => i.type === "user_message" && i.messageId === run.userMessageId) || (p.messages || []).some((x) => x.id === run.userMessageId);
}

// short context for a question: the last assistant text before it in the same run (else that run's last user prompt), redacted
// and trimmed. Never anything from another run: no run known, no context.
function contextOf(p, it) {
  if (!it || !it.runId) return null;
  const items = p.turnItems || []; let user = null;
  for (let i = items.indexOf(it) - 1; i >= 0; i--) {
    const x = items[i], role = String(x.role || x.kind || x.type || ""), text = txt(x);
    if (x.runId !== it.runId || typeof text !== "string" || !text.trim() || !/user|assistant|message/i.test(role)) continue;
    if (!/user/i.test(role)) return trim(text, 400); if (!user) user = text;
  }
  return user ? "Task: " + trim(user, 394) : null;
}
const requestItem = (p, r) => (p.turnItems || []).find((i) => i.requestId === r.id && (i.type === "user_input_request" || i.type === "approval_request"));
function requestInfo(p, r) {
  const it = requestItem(p, r);
  const o = { requestId: r.id, kind: r.kind, createdAt: r.createdAt, answerable: (r.responseCapability || {}).type !== "not_resumable" };
  try { const c = contextOf(p, it); if (c) o.context = c; } catch {}
  if (r.kind === "user_input") o.questions = ((it && it.questions) || []).map((q) => ({ id: q.id, header: q.header, question: q.question,
    options: (q.options || []).map((x) => ({ label: x.label, description: x.description, ...(x.value !== undefined ? { value: x.value } : {}) })), multiSelect: !!q.multiSelect, allowCustomAnswer: q.allowCustomAnswer !== false, required: q.required !== false }));
  else o.approval = { requestKind: (it && it.requestKind) || r.kind, prompt: (it && it.prompt) || null, reason: (it && it.reason) || null, appName: (it && it.appName) || null,
    options: (it && it.options && it.options.length ? it.options : [{ decision: "accept", label: "Allow" }, { decision: "decline", label: "Deny" }]).map((x) => ({ decision: x.decision, label: x.label, ...(x.warning ? { warning: x.warning } : {}) })) };
  return o;
}
// "question" for user_input, "approval" for the rest; null for kinds that are never reported
const requestKind = (r) => (!r || SKIP_KINDS.has(r.kind) ? null : r.kind === "user_input" ? "question" : "approval");
const resumable = (r) => (r.responseCapability || {}).type !== "not_resumable";
const isOpenRequest = (r) => !!(r && r.status === "pending" && requestKind(r) && resumable(r));

function summary(e) {
  const where = `"${e.title}"${e.project ? ` (${e.project})` : ""} on ${e.machine}`;
  if (e.event === "test") return `threadhook test from ${e.machine}`;
  if (e.event === "threadhook.down") return `threadhook on ${e.machine} is down: ${e.reason}. No T3 events reach any bot until this is fixed. On that Mac, run: threadhook status`;
  if (END_WORD[e.event]) { const d = e.durationSec, dur = d == null ? "" : ` after ${d >= 3600 ? `${Math.floor(d / 3600)}h ${Math.round((d % 3600) / 60)}m` : d >= 60 ? `${Math.round(d / 60)}m` : `${d}s`}`;
    return `T3 ${e.delegated ? "sub-task " : ""}thread ${where} ${END_WORD[e.event]} at ${e.completedAtLocal}${dur}${e.error ? `\nError: ${e.error}` : ""}${e.lastReply ? `\nLast reply: ${e.lastReply}` : ""}`; }
  if (e.event === "request.resolved") return `T3 ${e.kind === "user_input" ? "question" : "approval"} ${e.requestId} in thread ${e.threadId} is closed: ${e.status}`;
  if (e.questions) return `T3 question in ${where}:\n${e.context ? `Context: ${e.context}\n` : ""}` + e.questions.map((q) => `${q.question}${q.multiSelect ? " (pick one or more)" : ""}\n` + (q.options || []).map((x, i) => `  ${i + 1}. ${x.label}`).join("\n") + (q.allowCustomAnswer ? "\n  (or type an answer)" : "")).join("\n");
  return `T3 approval in ${where}: ${e.approval.requestKind}${e.approval.prompt ? " - " + e.approval.prompt : ""}\n` + e.approval.options.map((x) => `  - ${x.label}`).join("\n");
}

// eventId: sha256 of event type + request id or run id, first 16 hex characters (same as T3 Tots, so both name an event alike)
const eventIdOf = (e) => crypto.createHash("sha256").update(`${e.event}|${String(e.requestId || e.runId || "") || e.sentAt}`).digest("hex").slice(0, 16);
function stamp(e, ctx) {
  cleanEvent(e, "", ctx.home);
  e.text = summary(e);
  e.sentAt = new Date(ctx.now ?? Date.now()).toISOString();
  e.eventId = eventIdOf(e);
  e.route = null; // set by the watcher once a route owns the event
  e.relayVersion = RELAY_VERSION;
  return e;
}
const baseOf = (t, ctx) => ({ machine: ctx.machine, threadId: t.id, title: t.title || t.id, project: (ctx.projectTitle && ctx.projectTitle(t.projectId)) || null, projectId: t.projectId || null });

// A run ended: t is the thread as the shell stream shows it now, p the thread read from /api/orchestration/threads/<id>.
// -> { e } or { skip: reason, final?: true (decided for good), incomplete?: true (T3's record isn't whole yet: look again) }.
// Rules from T3 Tots, for finishes only: finished only when the thread is left idle (a queued next message is not an end), and
// not for sub-task threads. Failures and cancels are always reported.
function runEnd(t, p, runId, ctx) {
  const runs = p.runs || [];
  const ended = runs.filter((r) => r.startedAt && END[r.status]).sort(byOrdinal);
  const run = (runId && runs.find((r) => r.id === runId)) || ended.at(-1);
  if (!run) return { skip: "no run" };
  if (!run.startedAt) return { skip: "run never started (removed from the queue)" };
  const event = END[run.status]; if (!event) return { skip: `run status ${run.status}`, incomplete: true, runId: run.id };
  if (!Number.isFinite(Date.parse(run.completedAt))) return { skip: "run has no end time yet", incomplete: true, runId: run.id }; // never a stand-in time
  const delegated = t.id.startsWith(DELEGATED);
  // final: the run has ended and this is the decision for good (a later look, or catch-up after a restart, must not send it)
  if (event === "thread.finished" && delegated) return { skip: "sub-task thread that finished", final: true };
  if (event === "thread.finished" && isBusy(t)) return { skip: "thread is going on with its next queued message", final: true };
  const items = p.turnItems || [];
  // only this run's own words: never an older run's reply or error
  const own = items.filter((x) => x.type === "assistant_message" && x.runId === run.id && typeof txt(x) === "string" && txt(x).trim()).at(-1);
  const errItem = items.filter((x) => x.type === "error" && x.runId === run.id).at(-1);
  const errText = errItem ? (txt(errItem) || errItem.message || errItem.title) : t.lastError && t.latestRunId === run.id ? (t.lastError.message || "error") : null;
  const done = run.completedAt;
  const e = { event, kind: event.replace(".", "-"), eventKind: RUN_KIND[event], ...baseOf(t, ctx),
    delegated, runId: run.id, status: run.status, threadStatus: t.status || null, startedAt: run.startedAt, completedAt: done, completedAtLocal: localTime(done),
    durationSec: Math.max(0, Math.round((Date.parse(done) - Date.parse(run.startedAt)) / 1000)),
    startedBy: startedBy(p, run),
    lastReply: own ? trim(txt(own), 600, ctx.home) : null, ...(event === "thread.failed" && errText ? { error: trim(String(errText), 300, ctx.home) } : {}) };
  // reply: this run's own last reply, redacted but not trimmed (lastReply is cut short), for the filters
  return { e: stamp(e, ctx), reply: own ? clean(txt(own), ctx.home) : null, starterExact: starterExact(p, run) };
}

// the same event without the agent's reply (routes.json "finishText": "none"); a failure keeps its error line
const withoutReply = (e) => { const b = { ...e, lastReply: null }; return { ...b, text: summary(b) }; };

// A question or approval opened (r: one of p.runtimeRequests). -> { e } or { skip: reason }
// missed: true for one that was already closed, or that T3 can no longer take an answer for, when threadhook first saw it. It is
// reported all the same, marked as not answerable; its closing follows right behind.
function requestOpened(t, p, r, ctx, { missed = false } = {}) {
  if (!requestKind(r) || (!missed && !isOpenRequest(r))) return { skip: `request ${r && r.kind}/${r && r.status} is not reported` };
  const it = requestItem(p, r), runId = (it && it.runId) || null, run = runId && (p.runs || []).find((x) => x.id === runId);
  const e = { event: "request.opened", eventKind: requestKind(r), ...baseOf(t, ctx), ...requestInfo(p, r), runId, startedBy: startedBy(p, run) };
  if (e.questions && !e.questions.length) e.note = "question details not readable; answer it in T3";
  if (missed) { e.answerable = false; e.note = r.status === "pending" ? "T3 can't take an answer to this one any more" : "already closed when threadhook saw it"; }
  return { e: stamp(e, ctx) };
}

// A question or approval threadhook reported is no longer open. r is the request if T3 still lists it; gone says why when it doesn't.
// Status and ids only: never the answer or decision, and never the title or project name (the thread may have been renamed since
// because it became private).
function requestResolved(t, requestId, r, ctx, gone, kind) {
  const status = gone || (!r ? "gone" : r.status === "pending" ? "not_resumable" : r.status);
  const e = { event: "request.resolved", eventKind: "resolved", machine: ctx.machine, threadId: t.id, projectId: t.projectId || null, requestId, kind: r ? r.kind : kind || "user_input", status,
    resolvedAt: (r && r.resolvedAt) || new Date(ctx.now ?? Date.now()).toISOString() };
  return { e: stamp(e, ctx) };
}
// A closing saved by an older threadhook may still hold the answer and the title: only the fields above are kept.
const RESOLVED_KEYS = ["event", "eventKind", "machine", "threadId", "projectId", "requestId", "kind", "status", "resolvedAt", "sentAt", "eventId", "route", "relayVersion"];
function bareResolved(e) {
  if (!e || e.event !== "request.resolved") return e;
  const b = Object.fromEntries(Object.entries(e).filter(([k]) => RESOLVED_KEYS.includes(k)));
  return { ...b, text: summary(b) };
}

// threadhook itself is cut off (routes.json "alertRoute"): why is one of threadhook's own sentences, since is when it began
function downEvent(ctx, since, why) {
  const e = stamp({ event: "threadhook.down", kind: "threadhook-down", eventKind: "down", machine: ctx.machine, reason: why, downSince: new Date(since).toISOString() }, ctx);
  e.eventId = eventIdOf({ event: e.event, runId: `${ctx.machine}|${since}` }); return e; // one per outage
}

function testEvent(ctx) {
  const now = ctx.now ?? Date.now();
  return stamp({ event: "test", kind: "test", eventKind: "test", machine: ctx.machine, threadId: "test", title: "threadhook test", project: null, projectId: null, requestId: "test-" + now }, ctx);
}

// ---------- shape checks: T3's stream is internal, so say so and stop rather than guess ----------
const missing = (o, keys, where) => keys.filter((k) => !o || typeof o !== "object" || !(k in o)).map((k) => `${where}.${k}`);
function snapshotProblems(s) {
  if (!s || !Array.isArray(s.threads) || !Array.isArray(s.projects)) return ["snapshot.threads/projects"];
  const out = [];
  for (const t of s.threads) out.push(...threadRowProblems(t));
  for (const p of s.projects) out.push(...missing(p, ["id", "title"], "project"));
  return [...new Set(out)];
}
const threadRowProblems = (t) => missing(t, ["id", "title", "projectId", "status", "activeRunId", "pendingRuntimeRequest"], "thread");
function threadProblems(p) {
  if (!p || typeof p !== "object") return ["projection"];
  const out = ["runs", "turnItems", "runtimeRequests"].filter((k) => !Array.isArray(p[k])).map((k) => `projection.${k}`);
  for (const r of p.runs || []) out.push(...missing(r, ["id", "status", "startedAt", "completedAt"], "run"));
  for (const r of p.runtimeRequests || []) out.push(...missing(r, ["id", "kind", "status", "createdAt"], "runtimeRequest"));
  return [...new Set(out)];
}

module.exports = { RELAY_VERSION, END, END_EVENTS, isActive, isBusy, startedBy, starterExact, requestKind, isOpenRequest, runEnd, requestOpened, requestResolved, bareResolved, withoutReply, downEvent, testEvent, summary, eventIdOf, snapshotProblems, threadRowProblems, threadProblems, localTime };
