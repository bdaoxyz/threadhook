"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const V = require("../src/service"), L = require("../src/login");
const { privateDir, writePrivate } = require("./helpers");
const DAY = 864e5;

test("logs roll over: at most 4 older files by default, newest first; the crash log is made private and copied aside when big", () => {
  const f = path.join(privateDir(), "logs", "threadhook.log"), l = new V.RotatingLog(f, { max: 1000 });
  for (let i = 0; i < 300; i++) l.write(`line ${i} ${"x".repeat(40)}\n`);
  assert.deepEqual(fs.readdirSync(path.dirname(f)).sort(), ["threadhook.log", ...[1, 2, 3, 4].map((i) => `threadhook.log.${i}`)]);
  const first = (x) => +/line (\d+)/.exec(fs.readFileSync(x, "utf8"))[1]; assert.ok(first(f) > first(`${f}.1`) && first(`${f}.1`) > first(`${f}.4`)); for (const n of fs.readdirSync(path.dirname(f))) assert.equal(fs.statSync(path.join(path.dirname(f), n)).mode & 0o777, 0o600);
  const e = path.join(path.dirname(f), "err.log"); fs.writeFileSync(e, "boom", { mode: 0o644 }); fs.chmodSync(e, 0o644); V.trimErrLog(e); assert.equal(fs.statSync(e).mode & 0o777, 0o600); assert.equal(fs.readFileSync(e, "utf8"), "boom");
  fs.writeFileSync(e, "y".repeat(300 * 1024)); V.trimErrLog(e); assert.equal(fs.statSync(e).size, 0); assert.equal(fs.statSync(`${e}.1`).size, 300 * 1024); assert.equal(fs.statSync(`${e}.1`).mode & 0o777, 0o600);
});
test("the log rolls over once: never much over its limit, one older file, private", () => {
  const f = path.join(privateDir(), "logs", "threadhook.log"), l = new V.RotatingLog(f, { max: 1000, keep: 1 });
  for (let i = 0; i < 100; i++) l.write(`line ${i} ${"x".repeat(40)}\n`);
  assert.ok(fs.statSync(f).size <= 1000 && fs.statSync(`${f}.1`).size <= 1000);
  assert.match(fs.readFileSync(f, "utf8"), /line 99 /); assert.deepEqual(fs.readdirSync(path.dirname(f)).sort(), ["threadhook.log", "threadhook.log.1"]);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600); assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700);
  assert.equal(new V.RotatingLog(f, { max: 1000 }).size, fs.statSync(f).size, "carries on from an existing file");
});

test("restarts are spaced out after 3 quick stops: 1, 2, 4, 8, then 15 minutes; a normal stop or 10 good minutes clears it", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 50].map((n) => V.waitFor(n) / 60000), [0, 0, 0, 1, 2, 4, 8, 15, 15]);
  const f = path.join(privateDir(), "service.json");
  for (let i = 0; i < 3; i++) assert.equal(new V.RunRecord(f).wait, 0);
  let r = new V.RunRecord(f); assert.equal(r.wait, 60000); assert.ok(r.data.waitUntil > Date.now());
  r.stopped(); assert.equal(new V.RunRecord(f).wait, 0);
  for (let i = 0; i < 4; i++) r = new V.RunRecord(f); r.healthy(); assert.equal(new V.RunRecord(f).wait, 0);
  fs.writeFileSync(f, "not json"); assert.equal(new V.RunRecord(f).wait, 0);
});

test("the plist escapes what XML needs escaped", () => {
  const x = V.plistText({ node: "/a&b/node", program: "/x <y>/threadhook", env: { THREADHOOK_DIR: "/d&d" }, workDir: "/w", errLog: "/e" });
  assert.match(x, /<string>\/a&amp;b\/node<\/string><string>\/x &lt;y&gt;\/threadhook<\/string><string>run<\/string><string>--service<\/string>/); assert.match(x, /\/d&amp;d/);
});

const ok = async () => "ok", seq = (...a) => async () => a.shift(); // what T3 says about a token, in order
// a t3 command that hands out tokens; sessions already there belong to others
function t3(fail = false) {
  const calls = [], ours = { client: { label: "threadhook" }, scopes: ["orchestration:read"] }, list = [{ sessionId: "other", client: { label: "x" }, scopes: ["orchestration:read"] }, { sessionId: "mine-old", ...ours }]; let n = 0;
  const run = async (cmd, a) => { calls.push(a.slice(2).join(" "));
    if (a[2] === "list") return { ok: true, out: JSON.stringify(list), err: "" };
    if (a[2] === "revoke") return { ok: true, out: "", err: "" };
    if (fail) return { ok: false, out: "", err: "nope" };
    n++; list.push({ sessionId: `s${n}`, client: { label: "threadhook" }, scopes: ["orchestration:read"], expiresAt: new Date(Date.now() + 90 * DAY).toISOString() }); return { ok: true, out: `made-up-token-number-${n}\n`, err: "" }; };
  return { run, calls, count: (w) => calls.filter((c) => c.startsWith(w)).length };
}
const login = (days, extra = {}) => { const f = writePrivate(path.join(privateDir(), "secrets", "t3-token"), "old-made-up-token-000\n"); writePrivate(L.recordFile(f), JSON.stringify({ version: 1, scope: L.SCOPE, expiresAt: new Date(Date.now() + days * DAY).toISOString(), sessionId: "mine-old", ...extra })); return f; };

test("login: renewed at 14 days left, not before; the old session is revoked only after the new one is saved", async () => {
  let c = t3(), f = login(20); assert.equal(await L.renewIfDue({ check: ok, t3: "t3", tokenFile: f, run: c.run }), null); assert.deepEqual(c.calls, []);
  f = login(13); assert.equal(await L.renewIfDue({ check: ok, t3: "t3", tokenFile: f, run: c.run }), "made-up-token-number-1");
  assert.equal(fs.readFileSync(f, "utf8"), "made-up-token-number-1\n"); assert.equal(fs.statSync(f).mode & 0o777, 0o600); assert.equal(L.readLogin(f).sessionId, "s1");
  assert.equal(c.calls.at(-1), "revoke mine-old"); assert.equal(c.count("revoke"), 1);
  assert.equal(c.calls.find((x) => x.startsWith("issue")), "issue --scope orchestration:read --ttl 90d --label threadhook --token-only");
});

test("login: a failed renewal keeps the old one and isn't tried again for 6 hours, even after restarts; no log line holds a token", async () => {
  const c = t3(true), f = login(3), logs = [], go = (now) => L.renewIfDue({ check: ok, t3: "t3", tokenFile: f, run: c.run, log: (m) => logs.push(m), now });
  assert.equal(await go(), null); assert.equal(await go(), null); assert.equal(c.count("issue"), 1); assert.match(logs[0], /LOGIN_RENEW_FAILED: .*nope.*trying again in 6 hours/);
  assert.equal(await go(Date.now() + 7 * 3600e3), null); assert.equal(c.count("issue"), 2); assert.equal(fs.readFileSync(f, "utf8"), "old-made-up-token-000\n");
  const d = t3(), g = login(3); assert.equal(await L.renewIfDue({ t3: "t3", tokenFile: g, run: d.run, check: seq("ok", "refused"), log: (m) => logs.push(m) }), null);
  assert.equal(fs.readFileSync(g, "utf8"), "old-made-up-token-000\n"); assert.equal(d.calls.at(-1), "revoke s1", "the new one T3 turned down is given back, the old one stays"); assert.ok(!logs.join().includes("made-up-token"));
});

test("login: nothing is replaced unless T3 really accepts the new one; T3 away means later, with no session made", async () => {
  const c = t3(), f = login(3); assert.equal(await L.renewIfDue({ check: seq("unknown"), t3: "t3", tokenFile: f, run: c.run }), null); assert.deepEqual(c.calls, []); assert.equal(L.readLogin(f).lastTry, undefined);
  assert.equal(await L.renewIfDue({ check: seq("ok", "unknown"), t3: "t3", tokenFile: f, run: c.run }), null);
  assert.equal(fs.readFileSync(f, "utf8"), "old-made-up-token-000\n"); assert.equal(c.calls.at(-1), "revoke s1"); assert.ok(!c.calls.includes("revoke mine-old"));
});

test("login: one somebody ended early is not brought back by the service, even once its date has passed; accepted again, it is", async () => {
  const c = t3(), f = login(3), go = (check, now) => L.renewIfDue({ check, t3: "t3", tokenFile: f, run: c.run, now });
  assert.equal(await go(seq("refused")), null); assert.equal(L.readLogin(f).revoked, true); assert.equal(await go(ok, Date.now() + 10 * DAY), null); assert.deepEqual(c.calls, []);
  L.markAccepted(f); assert.equal(await go(ok), "made-up-token-number-1");
  const g = login(-1); assert.equal(await L.renewIfDue({ check: seq("refused", "ok"), t3: "t3", tokenFile: g, run: t3().run }), "made-up-token-number-1", "one that simply ran out is renewed");
});

test("login: a record naming another tool's session never ends it; a second change at the same time is refused", async () => {
  const c = t3(), f = login(3, { sessionId: "other" }); await L.renewIfDue({ check: ok, t3: "t3", tokenFile: f, run: c.run }); assert.equal(c.count("issue"), 1); assert.equal(c.count("revoke"), 0);
  const g = login(3), d = t3(); fs.writeFileSync(`${g}.lock`, "1"); await assert.rejects(L.issue({ check: ok, t3: "t3", tokenFile: g, run: d.run }), { code: "LOGIN_BUSY" }); assert.deepEqual(d.calls, []);
});

test("login: if the new one can't be saved whole, the old pair stays and the new session is ended", async () => {
  const c = t3(), f = login(3), rec = L.recordFile(f); fs.unlinkSync(rec); fs.mkdirSync(rec); // the record can't be written
  await assert.rejects(L.issue({ check: ok, t3: "t3", tokenFile: f, run: c.run }), { code: "LOGIN_FAILED" });
  assert.equal(fs.readFileSync(f, "utf8"), "old-made-up-token-000\n"); assert.equal(c.calls.at(-1), "revoke s1");
});
