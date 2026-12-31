"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { decide, stillWorking, starter } = require("../src/filter");
const { parseRoutes, matchRoute, loadRoutes } = require("../src/routes");

// made-up events shaped like normalize's output
const BOT = { createdBy: "agent", creationSource: "mcp", inputIntent: "turn_start" };
const ev = (event, extra = {}) => ({ event, eventKind: { "thread.finished": "finished", "thread.failed": "failed", "thread.cancelled": "canceled", "request.opened": "question", "request.resolved": "resolved", test: "test" }[event],
  title: "[GB] Sample thread", threadId: "thread-1", projectId: "project-a", startedBy: BOT, ...extra });
const GB = { titlePrefix: "[GB]" };
const fin = (reply, extra = {}, info = {}) => decide(ev("thread.finished", extra), { ...GB, reply, ...info });

// ---------- rule 1: only [GB] titles ----------
test("title: only threads whose title starts with [GB]", () => {
  assert.deepEqual(fin("All done.", { title: "Sample thread" }), { keep: false, reason: "no-prefix" });
  assert.equal(fin("All done.").keep, true);
  assert.equal(fin("All done.", { title: "  [GB] leading spaces" }).keep, true);
  assert.equal(fin("All done.", { title: "Sample [GB] in the middle" }).reason, "no-prefix");
  assert.equal(fin("All done.", { title: "[gb] lower case" }).reason, "no-prefix"); // the prefix is matched exactly
  assert.equal(fin("All done.", { title: null }).reason, "no-prefix");
});
test("title: only the title now counts, the event's and the newest one known", () => {
  assert.equal(fin("All done.", { title: "Renamed by T3" }, { rememberedThread: true }).reason, "no-prefix");
  assert.equal(fin("All done.", {}, { titleNow: "Renamed by T3" }).reason, "no-prefix");
  assert.equal(fin("All done.", {}, { titleNow: "[GB] Another name" }).keep, true);
});
test("still working, unsure -> let through: something went wrong, or a sentence it doesn't recognise", () => {
  for (const bad of ["The migration timed out.", "There was a timeout.", "The time-out was hit.", "The deploy was rejected.", "The job was cancelled.", "The job was canceled.", "The run was aborted.", "It crashed twice.", "The rollout was unsuccessful.",
    "The tests did not pass.", "The build didn't finish.", "The build fails on Linux.", "I reverted the change.", "There are merge conflicts.", "The server is down."])
    for (const reply of [`Waiting for CI. ${bad}`, `${bad}\nWaiting on CI now.`, `Waiting on CI, but ${bad}`]) assert.equal(fin(reply).reason, "unsure-blocked", reply);
  for (const reply of ["Waiting for CI. We ran out of credits.", "Waiting on CI. Only half of the rows were copied.", "The table is empty now.\nMonitoring the rollout.", "Waiting on CI because the main server went away.", "Waiting on CI (the second one hangs).", "Pushed the branch without the tests. Waiting on CI."])
    assert.equal(fin(reply).reason, "unsure-unclear", reply);
  for (const reply of ["Pushed the branch and started the export.\nWaiting on CI now.", "Checks are running. I'll check back in 10 minutes.", "No errors so far. Monitoring the rollout.", "Waiting on CI. It hasn't finished yet."]) assert.equal(fin(reply).reason, "still-working", reply);
});
test("title: prefix off (not set) lets every title through", () => {
  assert.equal(decide(ev("thread.finished", { title: "Sample thread" }), { reply: "All done." }).keep, true);
});
test("title: applies to failures, cancels and questions too, but never to tests", () => {
  for (const event of ["thread.failed", "thread.cancelled", "request.opened"]) assert.equal(decide(ev(event, { title: "Sample thread" }), GB).reason, "no-prefix", event);
  assert.deepEqual(decide({ event: "test", eventKind: "test", title: "threadhook test" }, GB), { keep: true, reason: "test" });
});

// ---------- rule 2: turns typed in the T3 app ----------
test("typed in the app: user + web or mobile is skipped", () => {
  assert.deepEqual(fin("All done.", { startedBy: { createdBy: "user", creationSource: "web" } }), { keep: false, reason: "typed-by-user" });
  assert.equal(fin("All done.", { startedBy: { createdBy: "user", creationSource: "mobile" } }).reason, "typed-by-user");
});
test("typed in the app: bots, tools and anything unclear go through", () => {
  assert.equal(fin("All done.", { startedBy: BOT }).reason, "finished");
  assert.equal(fin("All done.", { startedBy: { createdBy: "agent", creationSource: "provider" } }).reason, "finished");
  for (const startedBy of [null, undefined, {}, { createdBy: "user", creationSource: "mcp" }, { createdBy: "user", creationSource: null }, { createdBy: "user", creationSource: "something-new" }]) {
    const d = fin("All done.", { startedBy });
    assert.equal(d.keep, true, JSON.stringify(startedBy)); assert.deepEqual(d.notes, ["starter-unknown"]);
  }
  assert.equal(starter({ createdBy: "user", creationSource: "web" }), "user");
  assert.equal(starter({ createdBy: "server", creationSource: "server" }), "other");
});

// ---------- rule 3: "still working" finishes ----------
const STILL_REPLIES = {
  waiting: "Pushed the branch.\nWaiting on CI now.",
  "check-back": "Kicked off the migration dry run. I'll check back in 10 minutes.",
  "report-back": "Started the export.\nI'll report back when it finishes.",
  watching: "Watching the PR for review comments.",
  monitoring: "Rollout started.\nMonitoring the rollout dashboards.",
};
test("still working: each clear pattern is skipped (and held for the 2-hour timer)", () => {
  for (const [pattern, reply] of Object.entries(STILL_REPLIES)) assert.deepEqual(fin(reply), { keep: false, reason: "still-working", pattern, held: true }, reply);
  assert.equal(fin("Waiting for the build to finish.").reason, "still-working");
  assert.equal(fin("I\u2019ll check back shortly.").reason, "still-working"); // curly apostrophe
  // an outcome word inside "when ... / once ..." is the future, not an outcome
  assert.equal(fin("Waiting on CI. I'll report back once it's merged.").reason, "still-working");
  assert.equal(fin("Waiting on checks; will report back when they're done.").reason, "still-working");
});
test("still working, unsure -> let through: the reply also names an outcome", () => {
  for (const reply of ["PR opened (#12). Waiting on CI checks now.", "Merged.\nMonitoring the deploy.", "Fixed the bug and pushed. Waiting on review.", "Done. I'll check back on the nightly run tomorrow."]) {
    const d = fin(reply); assert.equal(d.keep, true, reply); assert.equal(d.reason, "unsure-outcome", reply);
  }
});
test("still working, unsure -> let through: it asks something", () => {
  for (const reply of ["Waiting on review. Should I merge anyway?", "Waiting on CI.\nWant me to rerun the flaky test?", "Waiting on your review before I merge.", "Waiting for checks, let me know if you want it sooner.", "I'll check back after Sam's review."]) {
    assert.equal(fin(reply).reason, "unsure-question", reply);
  }
});
test("still working, unsure -> let through: it says it's blocked or something failed", () => {
  for (const reply of ["Waiting on CI credentials; blocked until someone adds them.", "Waiting on CI. I have no access and am blocked.", "Waiting on CI, but the lint step failed.", "Waiting on deploy; I can't reach the staging host."]) {
    assert.equal(fin(reply).reason, "unsure-blocked", reply);
  }
});
test("still working, unsure -> let through: negated, only in a middle line, or not a clear pattern", () => {
  assert.equal(fin("Not waiting on CI anymore, all good.").reason, "finished");
  assert.equal(fin("No longer monitoring the job.").reason, "finished");
  assert.equal(fin("Summary of the change.\nWaiting on CI was the slow part earlier.\nThat's the full report.").reason, "finished"); // middle line only
  assert.equal(fin("Added monitoring dashboards for the API.").reason, "finished"); // "monitoring" as a thing, not an activity
  assert.equal(fin("Checks are running.").reason, "finished"); // not one of the clear patterns
});
test("still working, unsure -> let through: no reply at all", () => {
  for (const reply of [null, undefined, "", "   \n  "]) assert.equal(fin(reply).reason, "no-reply", JSON.stringify(reply));
});
test("rules 2 and 3 never touch failures, cancels, questions, approvals, closings or tests", () => {
  const typed = { createdBy: "user", creationSource: "web" }, still = "Waiting on CI now.";
  assert.deepEqual(decide(ev("thread.failed", { startedBy: typed }), { ...GB, reply: still }), { keep: true, reason: "failed" });
  assert.deepEqual(decide(ev("thread.cancelled", { startedBy: typed }), { ...GB, reply: still }), { keep: true, reason: "canceled" });
  assert.deepEqual(decide(ev("request.opened", { startedBy: typed }), { ...GB, reply: still }), { keep: true, reason: "question" });
  assert.deepEqual(decide(ev("request.opened", { eventKind: "approval", startedBy: typed }), GB), { keep: true, reason: "approval" });
  assert.deepEqual(decide(ev("request.resolved", { requestId: "r1" }), { ...GB, openingKept: true }), { keep: true, reason: "resolved" });
  assert.deepEqual(decide({ event: "test", eventKind: "test" }, { ...GB, reply: still }), { keep: true, reason: "test" });
});
test("a closing follows its opening, whatever its title says now", () => {
  assert.equal(decide(ev("request.resolved", { title: "Renamed" }), { ...GB, openingKept: true }).keep, true);
  assert.deepEqual(decide(ev("request.resolved"), { ...GB, openingKept: false }), { keep: false, reason: "opening-not-sent" });
});
test("stillWorking reports which pattern it saw", () => {
  assert.deepEqual(stillWorking("Waiting on CI."), { still: true, pattern: "waiting" });
  assert.deepEqual(stillWorking("All done."), { still: false });
});

// ---------- routes ----------
const CFG = parseRoutes({ version: 1, titlePrefix: "[GB]", routes: {
  "my-bot": { match: [{ project: "project-a" }], live: false },
  other: { match: [{ titlePrefix: "[GB] Docs" }], live: true },
  wide: { match: [{ titlePrefix: "[GB]" }] },
} });
test("routes: the project id is matched first, then the title prefix", () => {
  assert.deepEqual(matchRoute({ projectId: "project-a", title: "[GB] Docs thing" }, CFG), { route: "my-bot", by: "project", live: false }); // project beats a title match
  assert.deepEqual(matchRoute({ projectId: "project-z", title: "[GB] Docs thing" }, CFG), { route: "other", by: "title", live: true }); // longest prefix
  assert.deepEqual(matchRoute({ projectId: "project-z", title: "[GB] Something" }, CFG), { route: "wide", by: "title", live: false });
  assert.equal(matchRoute({ projectId: "project-z", title: "Something" }, CFG), null);
  assert.equal(matchRoute({ projectId: "project-a" }, null), null);
  assert.equal(CFG.titlePrefix, "[GB]");
});
test("routes: one route per event, and no URLs or secrets in the file", () => {
  const base = (routes) => ({ version: 1, routes });
  assert.throws(() => parseRoutes(base({ a: { match: [{ project: "p" }] }, b: { match: [{ project: "p" }] } })), /already belongs to route "a"/);
  assert.throws(() => parseRoutes(base({ a: { match: [{ titlePrefix: "[X]" }] }, b: { match: [{ titlePrefix: "[X]" }] } })), /already belongs/);
  for (const k of ["url", "secret", "token", "headers"]) assert.throws(() => parseRoutes(base({ a: { match: [{ project: "p" }], [k]: "x" } })), /don't go in routes.json/, k);
  assert.throws(() => parseRoutes({ version: 2, routes: {} }), /version must be 1/);
  assert.throws(() => parseRoutes(base({ a: { match: [] } })), /at least one/);
  assert.throws(() => parseRoutes(base({ a: { match: [{ project: "p", titlePrefix: "x" }] } })), /exactly one/);
  assert.throws(() => parseRoutes(base({ a: { match: [{ project: "p" }], live: "yes" } })), /live must be true or false/);
  assert.deepEqual(parseRoutes({ ...base({ a: { match: [{ project: "p" }], later: 1 } }), events: { approvals: false } }).ignored, [".routes.a.later"]);
  assert.equal(parseRoutes(base({})).titlePrefix, null);
});
test("routes: a missing file is fine unless asked for; the example file parses", () => {
  assert.equal(loadRoutes("/nonexistent/routes.json"), null);
  assert.throws(() => loadRoutes("/nonexistent/routes.json", { required: true }), /can't read/);
  const ex = loadRoutes(require("path").join(__dirname, "..", "docs", "routes.example.json"), { required: true });
  assert.deepEqual(ex.routes.map((r) => [r.name, r.live]), [["my-bot", false]]);
});

// ---------- false "still working" and missed guards ----------
test("still working: finished work that mentions waiting or monitoring is not 'still working'", () => {
  for (const reply of ["Removed the wait for CI from the release script.", "Monitoring is now enabled for all services.", "Set up monitoring for the API.", "The waiting on review step was removed."]) {
    assert.equal(fin(reply).keep, true, reply);
  }
  assert.equal(fin("Pushed the branch and waiting on CI.").reason, "still-working");
  assert.equal(fin("Waiting on CI. I am not blocked.").reason, "still-working"); // "not blocked" isn't a blocker
  assert.equal(fin("Waiting on CI; the PR isn't merged yet.").reason, "still-working"); // "isn't merged" isn't an outcome
});
test("still working, unsure -> let through: questions mid-line and outcomes after 'after'", () => {
  assert.equal(fin("Should we roll back? Waiting on CI.").reason, "unsure-question");
  assert.equal(fin("After two retries the PR merged.\nMonitoring the deploy.").reason, "unsure-outcome");
});
test("typed in the app: only when the starting message is the run's own, never a best guess", () => {
  const typed = { createdBy: "user", creationSource: "mobile" };
  assert.equal(fin("All done.", { startedBy: typed }, { starterExact: true }).reason, "typed-by-user");
  const d = fin("All done.", { startedBy: typed }, { starterExact: false });
  assert.equal(d.keep, true); assert.deepEqual(d.notes, ["starter-unknown"]);
});
test("routes: secret-looking keys anywhere, and URL or secret values, are refused without repeating the value", () => {
  const base = (extra) => ({ version: 1, routes: { a: { match: [{ project: "p" }] } }, ...extra });
  assert.throws(() => parseRoutes({ version: 1, routes: { a: { match: [{ project: "p" }], webhookUrl: "x" } } }), /don't go in routes.json/);
  assert.throws(() => parseRoutes({ version: 1, routes: { a: { match: [{ project: "p" }], signingSecret: "x" } } }), /don't go in routes.json/);
  assert.throws(() => parseRoutes(base({ events: { token: "x" } })), /don't go in routes.json/);
  const url = "https://example.test/hook/abc";
  assert.throws(() => parseRoutes(base({ titlePrefix: url })), (err) => /looks like a URL or a secret/.test(err.message) && !err.message.includes(url));
  assert.throws(() => parseRoutes({ version: 1, routes: { a: { match: [{ titlePrefix: "sk-ant-" + "C".repeat(30) }] } } }), /looks like a URL or a secret/);
});
