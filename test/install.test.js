"use strict";
// install / uninstall / status against a pretend Mac (test/fake-mac.js): the real launchctl and t3 are never reachable from here.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const { fakeMac, until, PROJECT, SECRETS } = require("./fake-mac");
const { mockServer, writePrivate } = require("./helpers");

const mac = { skip: process.platform !== "darwin" && "macOS only", concurrency: true };
const setup = async (t) => { const mock = await mockServer(); t.after(mock.close); return { mock, m: await fakeMac(t, mock) }; };
const load = (name) => JSON.parse(JSON.stringify(require(`./fixtures/${name}.json`)));
const mode = (f) => (fs.statSync(f).mode & 0o777).toString(8);

test("install, end to end", mac, async (t) => {
  const { mock, m } = await setup(t);
  const before = m.tree();
  let r = await m.cli("install", "--dry-run");
  assert.equal(r.status, 0, r.out);
  for (const x of [/get threadhook its own T3 login \(there is none yet\)/, /copy the program/, /launchctl bootstrap gui\/\d+ ~\/Library\/LaunchAgents/, /<key>KeepAlive<\/key><true\/>/, /nothing was changed/]) assert.match(r.out, x);
  assert.deepEqual(m.changes(), [], "a dry run calls nothing that changes anything");
  const after = m.tree(); delete after["stand-ins/calls.log"]; assert.deepEqual(after, before, "and writes nothing");

  r = await m.cli("install");
  assert.equal(r.status, 0, r.out + (fs.existsSync(m.log) ? fs.readFileSync(m.log, "utf8") : ""));
  assert.match(r.out, /service: +running \(pid \d+\)/); assert.match(r.out, /T3: +connected/); assert.match(r.out, /route: +sw: live; nothing acknowledged yet; 0 queued, 0 retrying, 0 dead-lettered/); assert.match(r.out, /T3 login: +read-only, good until .*(89|90) days left/);
  assert.deepEqual(m.changes().map((c) => c.replace(/gui\/\d+/, "gui/N").replace(m.home, "~")), [
    "t3 auth session issue --scope orchestration:read --ttl 90d --label threadhook --token-only", "launchctl bootstrap gui/N ~/Library/LaunchAgents/io.threadhook.agent.plist"]);
  // the plist: valid, points at the copy (not this checkout), holds no secret
  execFileSync("/usr/bin/plutil", ["-lint", m.plist]);
  const p = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", m.plist], { encoding: "utf8" }));
  assert.deepEqual(p.ProgramArguments.slice(1), [path.join(m.base, "app", "bin", "threadhook"), "run", "--service"]);
  assert.deepEqual([p.KeepAlive, p.RunAtLoad, p.ThrottleInterval, p.Umask], [true, true, 30, 0o077]);
  assert.deepEqual(Object.keys(p.EnvironmentVariables), ["THREADHOOK_T3_BIN"]);
  const token = path.join(m.base, "secrets", "t3-token");
  for (const f of [token, `${token}.json`, m.log, m.log.replace(/log$/, "err.log"), path.join(m.base, "state", "service.json")]) assert.equal(mode(f), "600", f);
  assert.equal(mode(path.dirname(m.log)), "700");

  // again: nothing to do, the same process keeps running
  const pid = m.agent().pid, n = m.changes().length; m.env = { T3CODE_HOME: path.join(m.home, ".t3") }; // as inside a T3 thread
  r = await m.cli("install"); assert.equal(r.status, 0, r.out); assert.match(r.out, /nothing to change/);
  assert.equal(m.agent().pid, pid); assert.equal(m.changes().length, n);

  // a real event goes all the way through, once
  const f = load("finished-started-by-agent"), now = new Date().toISOString();
  for (const row of [f.before, f.after]) row.projectId = PROJECT;
  f.projection.runs[0].completedAt = now; m.server.projections[f.after.id] = f.projection;
  m.server.send({ kind: "thread.updated", thread: f.before }); m.server.send({ kind: "thread.updated", thread: f.after });
  await until(() => mock.processed.length, "the event"); assert.equal(mock.processed[0].event.eventKind, "finished");

  // killed (both ways): back by itself, connected, and nothing sent twice
  for (const sig of ["SIGTERM", "SIGKILL"]) {
    const old = m.agent().pid; process.kill(old, sig);
    await until(() => m.agent() && m.agent().pid !== old, "a restart");
    await until(async () => (await m.cli("status")).status === 0, `a good status after ${sig}`);
  }
  assert.equal(mock.requests.length, 1);
  r = await m.cli("status"); assert.match(r.out, /last acknowledged less than a minute ago/);

  // a changed secret or bots.json restarts it on the next install, with the same login
  const old = m.agent().pid, bots = path.join(m.base, "bots.json"); { const s = fs.statSync(bots), text = fs.readFileSync(bots); fs.unlinkSync(bots); writePrivate(bots, text); fs.utimesSync(bots, s.atime, s.mtime); } // put back with its old date
  r = await m.cli("install"); assert.equal(r.status, 0, r.out); assert.match(r.out, /bots.json or a secret changed/); assert.notEqual(m.agent().pid, old);
  assert.equal(m.sessions().length, 2, "no second T3 login");

  // no secret, URL or token outside the files meant for them
  const loginToken = fs.readFileSync(token, "utf8").trim(), mine = /^(Library\/Application Support\/threadhook\/(secrets\/|bots\.json)|stand-ins\/)/;
  for (const [file, text] of Object.entries(m.tree())) if (!mine.test(file)) for (const v of [loginToken, ...Object.values(SECRETS), mock.url("standard-webhooks")]) assert.ok(!text.includes(v), `leak in ${file}`);
  for (const v of [loginToken, ...Object.values(SECRETS), mock.url("standard-webhooks")]) assert.ok(!m.calls().join("\n").includes(v), "a secret on a command line");

  // uninstall keeps settings, secrets and state; again is fine; then --purge takes the rest and only threadhook's own login
  r = await m.cli("uninstall"); assert.equal(r.status, 0, r.out); assert.equal(m.agent(), null);
  assert.ok(!fs.existsSync(m.plist) && !fs.existsSync(path.join(m.base, "app"))); for (const x of ["routes.json", "bots.json", "secrets/sw", "secrets/t3-token", "state/state.json"]) assert.ok(fs.existsSync(path.join(m.base, x)), x);
  assert.match(r.out, /kept: settings, secrets, saved state and dead letters .*T3 accepts until \d{4}-/);
  r = await m.cli("uninstall"); assert.equal(r.status, 0); assert.match(r.out, /nothing to do/);
  r = await m.cli("status"); assert.equal(r.status, 1); assert.match(r.out, /service: +not installed/);
  const kept = [writePrivate(path.join(m.base, "secrets", "not-ours"), "x"), writePrivate(path.join(m.base, "state", "state.json.backup"), "x")];
  // a bot taken out of bots.json since, copies of older settings, and a bot's unclaimed files
  { const f = path.join(m.base, "bots.json"), o = JSON.parse(fs.readFileSync(f, "utf8")); delete o.bots.gh; writePrivate(f, JSON.stringify(o)); }
  const more = ["bots.json.before-x", "incoming/late.secret"].map((x) => writePrivate(path.join(m.base, x), "x"));
  r = await m.cli("uninstall", "--purge", "--dry-run"); assert.match(r.out, /would be LEFT BEHIND[^]*older settings[^]*bots\.json\.before-x[^]*bots copied in[^]*late\.secret[^]*not-ours/); assert.ok(fs.existsSync(token)); assert.match(r.out, /nothing was changed/);
  r = await m.cli("uninstall", "--purge"); assert.equal(r.status, 0, r.out); assert.match(r.out, /ended: T3 no longer accepts it/); assert.match(r.out, /LEFT BEHIND[^]*bots\.json\.before-x[^]*late\.secret[^]*not-ours[^]*state\.json\.backup/);
  for (const f of more) { assert.ok(fs.existsSync(f)); fs.unlinkSync(f); } fs.rmdirSync(path.join(m.base, "incoming"));
  assert.deepEqual(Object.keys(m.tree()).filter((x) => /threadhook/.test(x) && !/stand-ins/.test(x)), ["Library/Application Support/threadhook/", "Library/Application Support/threadhook/secrets/", "Library/Application Support/threadhook/secrets/not-ours", "Library/Application Support/threadhook/state/", "Library/Application Support/threadhook/state/state.json.backup"]);
  assert.ok(kept.every((f) => fs.existsSync(f))); assert.deepEqual(m.sessions().map((s) => s.sessionId), ["other-tool"]);
});

test("install refuses, and changes nothing, when something isn't right", mac, async (t) => {
  const { m } = await setup(t), b = (x) => path.join(m.base, x);
  const refuses = async (code, why) => { const r = await m.cli("install"); assert.equal(r.status, 1, why); assert.match(r.out, new RegExp(`^${code}: `, "m"), why); assert.deepEqual(m.changes(), [], why); assert.ok(!fs.existsSync(m.plist) && !fs.existsSync(b("app")), why); return r; };
  const without = async (file, code) => { const text = fs.readFileSync(b(file)); fs.unlinkSync(b(file)); await refuses(code, `no ${file}`); fs.writeFileSync(b(file), text, { mode: 0o600 }); };
  await without("routes.json", "NO_ROUTES"); await without("bots.json", "NO_BOTS"); await without("secrets/sw", "NO_SECRET");
  for (const [file, loose, tight, code] of [["secrets/gh", 0o644, 0o600, "SECRET_FILE_OPEN"], ["bots.json", 0o640, 0o600, "SECRET_FILE_OPEN"], ["secrets", 0o755, 0o700, "SECRET_DIR_OPEN"]]) { fs.chmodSync(b(file), loose); const r = await refuses(code, `loose ${file}`);
    // the fix it prints works when pasted into a shell
    const hint = r.out.match(/run: (chmod .*)$/m)[1]; assert.match(hint, /"\$HOME\/Library\//); execFileSync("/bin/sh", ["-c", hint], { env: { HOME: m.home, PATH: "/bin" } }); assert.equal(fs.statSync(b(file)).mode & 0o777, tight, hint);
  }
  m.routes({ sw: { match: [{ project: "<t3-project-id>" }], live: true } }); await refuses("BAD_ROUTES", "a placeholder left in");
  m.routes({ nobody: { match: [{ project: PROJECT }], live: true } }); await refuses("NO_BOT", "a live route without a bot");
  m.routes();
  // a bot whose "secret" would be the T3 login; a link in place of a folder; an app/ that belongs to something else
  const bots = fs.readFileSync(b("bots.json"), "utf8"), o = JSON.parse(bots); o.bots.bearer.secretFile = path.join(m.base, "secrets", "T3-token"); writePrivate(b("bots.json"), JSON.stringify(o)); await refuses("SECRET_PATH", "a bot pointed at the T3 login"); writePrivate(b("bots.json"), bots);
  const other = path.join(m.home, "other"); fs.mkdirSync(other, { mode: 0o700 }); writePrivate(path.join(other, "state.json"), "{}"); fs.symlinkSync(other, b("state")); await refuses("BAD_DIR", "a linked folder");
  let u = await m.cli("uninstall", "--purge"); assert.match(u.out, /BAD_DIR/); assert.ok(fs.existsSync(path.join(other, "state.json")) && fs.existsSync(b("routes.json"))); fs.unlinkSync(b("state"));
  m.env = { THREADHOOK_DIR: other }; const theirs = writePrivate(path.join(other, "app", "index.js"), "x"); u = await m.cli("uninstall"); assert.equal(u.status, 1); assert.match(u.out, /BAD_DIR: .*isn't threadhook's/); assert.ok(fs.existsSync(theirs)); m.env = {};
  for (const args of [["install", "--help"], ["install", "--dry-rnu"], ["uninstall", "--force"], ["install", "now"]]) { const r = await m.cli(...args); assert.equal(r.status, 1); assert.match(r.out, /USAGE: .*nothing was done/); }
  assert.deepEqual(m.calls().filter((c) => !/print/.test(c)), []);
  await m.server.close(); await refuses("T3_NOT_RUNNING", "T3 is stopped");
});

test("a project id T3 doesn't know: install says so and fails", mac, async (t) => {
  const { m } = await setup(t); m.routes({ sw: { match: [{ project: "no-such-project" }], live: true } });
  const r = await m.cli("install"); assert.equal(r.status, 1); assert.match(r.out, /PROJECT_NOT_FOUND: .*for: sw/);
  const s = await m.cli("status"); assert.equal(s.status, 1); assert.match(s.out, /problem: +T3 has no project with the id routes.json gives for sw/);
  // corrected while it runs: install waits until the running service has taken it, without a restart, and then all is well
  const pid = m.agent().pid; m.routes(); const again = await m.cli("install"); assert.equal(again.status, 0, again.out); assert.match(again.out, /uses this routes.json/); assert.equal(m.agent().pid, pid);
  m.routes({ sw: { match: [{ project: "wrong-again" }], live: true } }); const bad = await m.cli("install"); assert.equal(bad.status, 1); assert.match(bad.out, /PROJECT_NOT_FOUND/);
});

test("launchd refuses to start it: a first install leaves nothing that would start at the next login", mac, async (t) => {
  const { m } = await setup(t); fs.writeFileSync(path.join(m.bin, "refuse-bootstrap"), "");
  const r = await m.cli("install"); assert.equal(r.status, 1); assert.match(r.out, /START_FAILED: .*Input\/output error/); assert.ok(!fs.existsSync(m.plist));
});

test("a login T3 refuses is replaced by install, and one without a recorded end date too", mac, async (t) => {
  const { m } = await setup(t), token = path.join(m.base, "secrets", "t3-token"); writePrivate(token, "made-by-hand-token-0123456789\n");
  let r = await m.cli("install", "--dry-run"); assert.match(r.out, /no recorded end date/);
  writePrivate(`${token}.json`, JSON.stringify({ version: 1, scope: "orchestration:read", expiresAt: new Date(Date.now() + 60 * 864e5).toISOString(), sessionId: null }));
  r = await m.cli("install", "--dry-run"); assert.match(r.out, /T3 refuses the current one/); assert.ok(!r.out.includes("made-by-hand-token"));
  fs.writeFileSync(path.join(m.bin, "refuse-issue"), "");
  r = await m.cli("install"); assert.equal(r.status, 1); assert.match(r.out, /LOGIN_FAILED: .*database is locked/); assert.equal(fs.readFileSync(token, "utf8"), "made-by-hand-token-0123456789\n"); assert.equal(m.agent(), null);
});

test("the service renews its own login, revokes only its old one, and keeps sending", mac, async (t) => {
  const { m } = await setup(t); let r = await m.cli("install"); assert.equal(r.status, 0, r.out);
  const token = path.join(m.base, "secrets", "t3-token"), rec = JSON.parse(fs.readFileSync(`${token}.json`, "utf8")), old = fs.readFileSync(token, "utf8");
  writePrivate(`${token}.json`, JSON.stringify({ ...rec, expiresAt: new Date(Date.now() + 5 * 864e5).toISOString() }));
  process.kill(m.agent().pid, "SIGKILL"); // it looks at start, and every 6 hours
  await until(() => fs.readFileSync(token, "utf8") !== old, "a new login");
  await until(async () => (await m.cli("status")).status === 0, "a good status");
  assert.deepEqual(m.sessions().map((s) => s.sessionId), ["other-tool", "made-up-session-3"]);
  assert.match(fs.readFileSync(m.log, "utf8"), /T3 login renewed; good until/);
});

test("stopped while it is renewing its login: it stops at once; an update cut off halfway is finished by the next install", mac, async (t) => {
  const { m } = await setup(t); let r = await m.cli("install"); assert.equal(r.status, 0, r.out);
  const token = path.join(m.base, "secrets", "t3-token"), rec = JSON.parse(fs.readFileSync(`${token}.json`, "utf8"));
  // the running service started from other code than what is on disk now (as after a copy with no restart)
  const f = path.join(m.base, "state", "service.json"), run = JSON.parse(fs.readFileSync(f, "utf8")); writePrivate(f, JSON.stringify({ ...run, program: "older" }));
  const old = m.agent().pid; r = await m.cli("install"); assert.equal(r.status, 0, r.out); assert.match(r.out, /still running an older copy/); assert.notEqual(m.agent().pid, old);
  writePrivate(`${token}.json`, JSON.stringify({ ...rec, expiresAt: new Date(Date.now() + 5 * 864e5).toISOString() })); fs.writeFileSync(path.join(m.bin, "slow-t3"), "");
  const n = m.calls().length; process.kill(m.agent().pid, "SIGKILL"); await until(() => m.calls().length > n, "the renewal to begin");
  const pid = m.agent().pid, t0 = Date.now(); process.kill(pid, "SIGTERM"); await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, "a stop"); assert.ok(Date.now() - t0 < 2000);
});

test("uninstall sets aside what was still waiting, so a later install never sends it late", mac, async (t) => {
  const { mock, m } = await setup(t), f = path.join(m.base, "state", "state.json");
  const e = { event: "request.opened", eventKind: "question", eventId: "ev-1", requestId: "q-1", title: "[GB] x", threadId: "t-1" };
  writePrivate(f, JSON.stringify({ meta: { version: 1, firstStartedAt: 1, lastAlive: Date.now() - 1000, liveSince: { sw: 1 } }, watch: null, delivery: { outbox: { sw: { "ev-1": { e, since: Date.now(), rounds: 2, notBefore: 0 } } } } }));
  let r = await m.cli("uninstall"); assert.equal(r.status, 0, r.out); assert.match(r.out, /1 event was still waiting/);
  const s = JSON.parse(fs.readFileSync(f, "utf8")); assert.deepEqual([s.meta.liveSince, s.delivery.outbox], [{}, {}]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(m.base, "state", "dead-letter.jsonl"), "utf8")).reason, "threadhook was uninstalled");
  r = await m.cli("install"); assert.equal(r.status, 0, r.out); assert.equal(mock.requests.length, 0); assert.match(r.out, /aside: +1 event not sent because/);
  assert.equal((await m.cli("status")).status, 0, "set aside on purpose is not a failure");
  // one that really failed makes status say so (exit 1), but doesn't make an install fail
  fs.appendFileSync(path.join(m.base, "state", "dead-letter.jsonl"), JSON.stringify({ at: new Date().toISOString(), route: "sw", reason: "not delivered in 24 hours", eventId: "ev-2", event: "thread.failed" }) + "\n");
  r = await m.cli("status"); assert.equal(r.status, 1); assert.match(r.out, /sw: live; .*1 dead-lettered/); assert.match(r.out, /problem: +1 event never reached a bot/); assert.equal((await m.cli("install")).status, 0);
  await m.cli("dead-letters", "--clear"); assert.equal((await m.cli("status")).status, 0);
});

test("it keeps stopping: status says why, in plain words", mac, async (t) => {
  const { m } = await setup(t); let r = await m.cli("install"); assert.equal(r.status, 0, r.out);
  fs.chmodSync(path.join(m.base, "bots.json"), 0o644); process.kill(m.agent().pid, "SIGKILL");
  r = await until(async () => { const s = await m.cli("status"); return /waiting \d+ minute/.test(s.out) && s; }, "the wait between tries", 20000);
  assert.equal(r.status, 1); assert.match(r.out, /problem: +it keeps stopping/); assert.match(r.out, /last stop, .*SECRET_FILE_OPEN: .*must be mode 600/);
  fs.chmodSync(path.join(m.base, "bots.json"), 0o600); r = await m.cli("install"); assert.equal(r.status, 0, r.out); // install doesn't wait it out
});

test("purge says plainly when T3 didn't confirm that the login ended", mac, async (t) => {
  const { m } = await setup(t); let r = await m.cli("install"); assert.equal(r.status, 0, r.out);
  const f = path.join(m.base, "secrets", "t3-token.json"); writePrivate(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), sessionId: null }));
  r = await m.cli("uninstall", "--purge"); assert.equal(r.status, 0, r.out); assert.match(r.out, /NOT ended: .*until \d{4}-\d\d-\d\d/); assert.ok(!/ {5}ended: T3/.test(r.out)); assert.match(r.out, /uninstalled, and its files deleted/);
});

test("status is not well when T3 is away or its address isn't this Mac", mac, async (t) => {
  const { m } = await setup(t); let r = await m.cli("install"); assert.equal(r.status, 0, r.out);
  const rt = path.join(m.home, ".t3", "userdata", "server-runtime.json"); writePrivate(rt, JSON.stringify({ host: "192.0.2.1", port: m.server.port })); await m.server.close();
  r = await until(async () => { const s = await m.cli("status"); return s.status === 1 && s; }, "a bad status"); assert.match(r.out, /T3: +not connected/); assert.match(r.out, /problem: +T3's runtime file names an address that isn't this Mac/);
  r = await m.cli("install"); assert.equal(r.status, 1); assert.match(r.out, /T3_NOT_LOCAL/);
});
