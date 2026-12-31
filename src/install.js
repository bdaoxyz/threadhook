// `threadhook install`, `uninstall` and `status`: a per-user LaunchAgent, no sudo, nothing outside this user's Library.
//
// Both install and uninstall are a list of steps worked out first ({ text, act }). --dry-run prints the texts; a real run prints
// each and does it. One list, so the two can't drift apart. Working the list out only reads.
// Everything that touches launchd or the t3 command goes through ctx.run (tests pass stand-ins; nothing here defaults to it).
//
// ctx: { p: paths(), run, log, node, toolDir, uid, platform, env, t3, http: { reachable, check(token) }, waitMs, sleep, now }
"use strict";
const fs = require("fs"), path = require("path");
const R = require("./routes"), S = require("./secrets"), L = require("./login");
const { loadLiveBots, placeholderProblem } = require("./config");
const { LABEL, plistText, writeAtomic, makeErrLog, readRecord, programFiles, programPrint, filesPrint, routesPrint, textPrint } = require("./service");
const { Store, isThreadhook, readDead } = require("./state");
const { clean, chmodCmd } = require("./redact");

const fail = (code, msg) => { throw Object.assign(new Error(msg), { code }); };
const MIN = 60000, DAY = 864e5;
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return null; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const real = (f) => { try { return fs.realpathSync(f); } catch { return path.resolve(f); } };
const tilde = (f, home) => (f === home || f.startsWith(home + "/") ? "~" + f.slice(home.length) : f);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ago = (ms) => { const m = Math.floor(ms / MIN); return m < 1 ? "less than a minute ago" : m < 120 ? `${plural(m, "minute")} ago` : m < 2880 ? `${Math.floor(m / 60)} hours ago` : `${Math.floor(m / 1440)} days ago`; };

// ---------- launchd ----------
const target = (ctx) => `gui/${ctx.uid}/${LABEL}`;
async function agent(ctx) { // -> { loaded, pid } as launchd sees it now
  const r = await ctx.run("launchctl", ["print", target(ctx)]), m = r.ok && r.out.match(/^\s*pid = (\d+)/m);
  return { loaded: r.ok, pid: m ? +m[1] : null };
}
async function stopAgent(ctx) { // bootout answers before the process is gone: wait until launchd no longer knows it
  await ctx.run("launchctl", ["bootout", target(ctx)]);
  for (let i = 0; i < 50; i++) { if (!(await agent(ctx)).loaded) return; await ctx.sleep(500); }
  fail("STILL_RUNNING", "launchd didn't stop the running copy within 25 seconds; nothing else was changed. Try again");
}
async function startAgent(ctx) {
  let r; for (let i = 0; i < 3; i++) { r = await ctx.run("launchctl", ["bootstrap", `gui/${ctx.uid}`, ctx.p.plist]); if (r.ok) return; await ctx.sleep(1000); }
  fail("START_FAILED", `launchd wouldn't start it: ${clean(r.err || r.out).trim().split("\n")[0].slice(0, 200)}`);
}
// a copy somebody started by hand (holds the lock, and isn't launchd's)
function handRun(ctx, pid) { const p = +(read(ctx.p.lock) || 0); return p && p !== pid && isThreadhook(p) ? p : null; }

// ---------- the program ----------
const isOurApp = (dir) => (readJson(path.join(dir, "package.json")) || {}).name === "threadhook" && fs.existsSync(path.join(dir, "bin", "threadhook"));
function copyProgram(files, app) { // built beside it, then swapped in whole
  const [next, old] = ["next", "previous"].map((x) => path.join(path.dirname(app), `.threadhook-app-${x}`));
  for (const d of [next, old]) fs.rmSync(d, { recursive: true, force: true });
  for (const [rel, data] of files) { const f = path.join(next, rel); fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, data, { mode: rel.startsWith("bin") ? 0o700 : 0o600 }); }
  if (fs.existsSync(app)) fs.renameSync(app, old);
  fs.renameSync(next, app); fs.rmSync(old, { recursive: true, force: true });
}
// process.execPath is a versioned folder that an upgrade deletes; use a fixed link to the same node when there is one
function stableNode(execPath, home) {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  const links = [m && `${m[1]}/opt/${m[2]}/bin/node`, path.join(home, ".local", "bin", "node"), "/opt/homebrew/bin/node", "/usr/local/bin/node"];
  return links.find((l) => l && fs.existsSync(l) && real(l) === real(execPath)) || execPath;
}

function guard(ctx) { // before anything else, for install and uninstall alike
  if (ctx.platform !== "darwin") fail("NOT_A_MAC", "this only works on macOS");
  if (ctx.uid === 0) fail("NO_SUDO", "run it as yourself, without sudo: it installs for one user only");
  const b = ctx.p.base;
  if (!path.isAbsolute(b) || real(b) === real(ctx.p.home) || path.dirname(b) === b) fail("BAD_DIR", "THREADHOOK_DIR must be a full path to a folder of its own (not the home folder)");
  // never through a link into some other folder, and never over an app/ that isn't ours
  const { p } = ctx, link = [p.base, p.secrets, p.state, p.logs, p.app].find((d) => { try { return fs.lstatSync(d).isSymbolicLink(); } catch { return false; } });
  if (link) fail("BAD_DIR", `${tilde(link, p.home)} is a link to another folder; threadhook needs real folders of its own`);
  if (fs.existsSync(p.app) && !isOurApp(p.app)) fail("BAD_DIR", `${tilde(p.app, p.home)} isn't threadhook's; it is left alone. Is THREADHOOK_DIR right?`);
}

// ---------- install ----------
async function checkSettings(ctx) { // everything `run` checks, plus what only matters before cutting over
  const { p } = ctx;
  if (!fs.existsSync(p.routes)) fail("NO_ROUTES", `no ${tilde(p.routes, p.home)} (see docs/routes.example.json)`);
  const routes = R.loadRoutes(p.routes, { required: true });
  if (!routes.routes.length) fail("NO_ROUTES", "routes.json has no routes");
  const ph = placeholderProblem(routes); if (ph) fail(ph.code, ph.message);
  const bots = loadLiveBots({ routes, titlePrefix: routes.titlePrefix, botsFile: p.bots, required: true });
  if (!bots.bots.size) fail("NO_BOTS", "bots.json has no bots");
  return { routes, bots };
}

async function planInstall(ctx) {
  guard(ctx);
  const { p } = ctx, steps = [], add = (text, act) => steps.push({ text, act }), show = (f) => tilde(f, p.home);
  const { routes, bots } = await checkSettings(ctx);
  if (!ctx.t3) fail("NO_T3_COMMAND", "can't find the t3 command (looked in ~/.local/bin and PATH)");
  const odd = ctx.http.problem && ctx.http.problem(); if (odd) fail("T3_NOT_LOCAL", odd);
  if (!(await ctx.http.reachable())) fail("T3_NOT_RUNNING", "T3 Code isn't running on this Mac; start it, then try again");
  const now = await agent(ctx), other = handRun(ctx, now.pid);
  if (other) fail("ALREADY_RUNNING", `a copy started by hand is running (pid ${other}); stop it first`);

  // folders
  const wantDirs = [p.secrets, p.state, p.logs].filter((d) => !fs.existsSync(d));
  for (const d of [p.base, p.secrets, p.state, p.logs]) if (fs.existsSync(d) && fs.statSync(d).mode & 0o077) fail("DIR_OPEN", `${show(d)} must be mode 700; run: ${chmodCmd(700, d)}`);
  if (wantDirs.length) add(`make the private folder(s) ${wantDirs.map(show).join(", ")}`, () => { for (const d of wantDirs) fs.mkdirSync(d, { recursive: true, mode: 0o700 }); });

  // the T3 login
  let why = null;
  if (!fs.existsSync(p.token)) why = "there is none yet";
  else {
    S.checkPrivate(p.token, "the T3 login"); const rec = L.readLogin(p.token);
    if (!rec) why = "the current one has no recorded end date";
    else if (rec.scope !== L.SCOPE) why = "the current one isn't recorded as read-only";
    else if (L.isDue(rec, ctx.now())) why = "the current one runs out within 14 days";
    else if ((await ctx.http.check(read(p.token).trim())) === "refused") why = "T3 refuses the current one";
  }
  if (why) add(`get threadhook its own T3 login (${why}): ${show(ctx.t3)} auth session issue --scope ${L.SCOPE} --ttl ${L.TTL_DAYS}d --label threadhook --token-only\n     saved to ${show(p.token)} (only you can read it), never shown; it renews itself ${L.RENEW_DAYS} days before it runs out`,
    () => L.issue({ t3: ctx.t3, tokenFile: p.token, run: ctx.run, check: ctx.http.check, now: ctx.now(), log: ctx.log }));

  // the program: a copy of its own, so switching branches or deleting a worktree never changes what runs
  const files = programFiles(ctx.toolDir), copy = real(ctx.toolDir) !== real(p.app) && programPrint(files) !== programPrint(programFiles(p.app));
  if (copy) add(`copy the program (${files.size} files) from ${show(ctx.toolDir)} to ${show(p.app)}`, () => copyProgram(files, p.app));

  // the LaunchAgent
  // a T3 thread's shell sets T3CODE_HOME to T3's usual folder: leaving that out keeps the file the same wherever install is run
  const env = { THREADHOOK_T3_BIN: ctx.t3 }, usual = path.join(p.home, ".t3");
  for (const k of ["THREADHOOK_DIR", "T3_HOME", "T3CODE_HOME"]) if (ctx.env[k] && path.resolve(ctx.env[k]) !== usual) env[k] = ctx.env[k];
  const plist = plistText({ node: ctx.node, program: path.join(p.app, "bin", "threadhook"), env, workDir: p.base, errLog: p.errLog });
  const first = !fs.existsSync(p.plist), plistChanged = read(p.plist) !== plist;
  if (plistChanged) add(`write ${show(p.plist)}`, () => { fs.mkdirSync(path.dirname(p.plist), { recursive: true }); writeAtomic(p.plist, plist, 0o644); });

  // (re)start only when there is a reason to: what runs isn't what is on disk, or it isn't running well
  const rec = readRecord(p.record), settings = filesPrint(settingsFiles(p, bots));
  const reason = !now.loaded ? "it isn't loaded" : steps.length ? "something above changed" : !now.pid || rec.pid !== now.pid || !rec.connected ? "it isn't connected to T3"
    : rec.program !== programPrint(files) || rec.plist !== textPrint(p.plist) ? "it is still running an older copy" : rec.settings !== settings ? "bots.json or a secret changed" : null;
  ctx.startedAt = rec.startedAt || 0; ctx.routesPrint = routesPrint(routes);
  if (reason) {
    if (now.loaded) add(`stop the copy that is running (${reason}): launchctl bootout ${target(ctx)}`, () => stopAgent(ctx));
    add(`start it now and at every login: launchctl bootstrap gui/${ctx.uid} ${show(p.plist)}`, async () => {
      try { fs.unlinkSync(p.record); } catch {} // a fresh count of failed starts
      ctx.startedAt = ctx.now(); makeErrLog(p.errLog); // before launchd would make it, readable by others
      try { await startAgent(ctx); } catch (err) { if (first) { try { fs.unlinkSync(p.plist); } catch {} } throw err; } // a first install that failed must not start by itself later
    });
  }
  if (reason || rec.routes !== ctx.routesPrint || (rec.lostRoutes || []).length) add("wait until it is connected to T3, uses this routes.json, and has found each live route's project", () => waitConnected(ctx));
  return { steps, plist, plistChanged, routes, bots };
}

const settingsFiles = (p, bots) => [p.bots, ...[...bots.bots.values()].map((b) => b.secretFile)];

async function waitConnected(ctx) {
  const end = ctx.now() + ctx.waitMs, notReady = "It is still running, so if another tool sends the same T3 events, bots may get them twice; run uninstall to stop it";
  for (;;) {
    const r = readRecord(ctx.p.record);
    if (r.startedAt >= ctx.startedAt) {
      if (!r.connected && r.lastError && r.lastError.at >= ctx.startedAt) fail(r.lastError.code, `it started but then stopped: ${r.lastError.message}. ${notReady}`);
      if (r.connected && r.routes === ctx.routesPrint) {
        if ((r.lostRoutes || []).length) fail("PROJECT_NOT_FOUND", `T3 has no project with the id routes.json gives for: ${r.lostRoutes.join(", ")}. Nothing would be sent for it. ${notReady}`);
        return;
      }
    }
    if (ctx.now() >= end) fail("NOT_CONNECTED", `it was started but ${r.connected ? "hasn't taken this routes.json" : "hasn't connected to T3 yet"}; look in ${tilde(ctx.p.log, ctx.p.home)}. ${notReady}`);
    await ctx.sleep(300);
  }
}

// ---------- uninstall ----------
// Whatever was still waiting goes to the dead-letter file and every route forgets that it was live, so a later install never
// sends old events that something else may have covered in between.
function standDown(ctx) {
  const store = new Store(ctx.p.state, { log: ctx.log, now: ctx.now(), lock: true });
  try {
    const d = store.data.delivery, at = ctx.now(); let n = 0;
    for (const [route, q] of Object.entries((d && d.outbox) || {})) {
      for (const [id, item] of Object.entries(q)) { store.deadLetter({ at: new Date(at).toISOString(), route, reason: "threadhook was uninstalled", aside: true, lastStatus: null, rounds: item.rounds, eventId: item.e.eventId, event: item.e.event, e: item.e }); d.dead = d.dead || {}; d.dead[item.e.eventId] = at; delete q[id]; n++; store.save(); } // saved one by one: a failure halfway repeats nothing
      delete d.outbox[route];
    }
    store.meta.liveSince = {}; store.save(); return n;
  } finally { store.unlock(); }
}
const waitingIn = (state) => Object.values((state && state.delivery && state.delivery.outbox) || {}).reduce((n, q) => n + Object.keys(q).length, 0);

const names = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
// the files --purge deletes: only names threadhook itself makes, including the secret of every bot it ever stored one for
// (secrets/bots.list), also when that bot is no longer in bots.json; anything else in those folders stays, and is reported
function purgeFiles(p) {
  const list = (dir, re) => names(dir).filter((n) => re.test(n)).map((n) => path.join(dir, n));
  const bots = readJson(p.bots), secrets = [], own = [...Object.keys((bots && bots.bots) || {}), ...S.notedSecrets(p.bots)];
  for (const name of own) try { secrets.push(S.secretFileOf(p.bots, name)); } catch {}
  const files = [p.routes, p.bots, `${p.bots}.lock`, S.replacingFile(p.bots), ...secrets, S.listFile(p.bots), p.token, L.recordFile(p.token), `${p.token}.lock`, ...list(p.base, /^bots\.json\.\d+\.part$/), ...list(p.secrets, /\.\d+\.part$/),
    ...list(p.state, /^(state\.json(\.bad-\d+)?|(state|service)\.json\.\d+\.part|service\.json|dead-letter\.jsonl(\.\d+\.part|\.clearing)?|history\.jsonl(\.\d+)?|lock)$/), ...list(p.logs, /^threadhook(\.err)?\.log(\.\d+)?$/)].filter((f) => fs.existsSync(f));
  return [...new Set(files)];
}
// what is still in threadhook's folders once `gone` are deleted, by kind -> [{ what, files }]
function leftovers(p, gone = []) {
  const still = (dir) => names(dir).map((n) => path.join(dir, n)).filter((f) => !gone.includes(f)), folders = [p.secrets, p.state, p.incoming, p.app];
  const base = still(p.base).filter((f) => !folders.includes(f)), old = base.filter((f) => /^(bots|routes)\.json./.test(path.basename(f)));
  return [["copies of older settings (copies of bots.json hold webhook addresses)", old], ["files bots copied in (may hold secrets)", still(p.incoming)], ["files in secrets/ that threadhook didn't make", still(p.secrets)],
    ["files in state/ that threadhook didn't make (may hold thread titles and text)", still(p.state)], ["other files", [...base.filter((f) => !old.includes(f)), ...still(p.logs)]]].filter(([, f]) => f.length).map(([what, files]) => ({ what, files }));
}

async function planUninstall(ctx, { purge = false } = {}) {
  guard(ctx);
  const { p } = ctx, steps = [], add = (text, act) => steps.push({ text, act }), show = (f) => tilde(f, p.home);
  const now = await agent(ctx), other = handRun(ctx, now.pid);
  if (other) fail("ALREADY_RUNNING", `a copy started by hand is running (pid ${other}); stop it first`);
  if (now.loaded) add(`stop it: launchctl bootout ${target(ctx)}`, () => stopAgent(ctx));
  if (fs.existsSync(p.plist)) add(`delete ${show(p.plist)} (it no longer starts at login)`, () => fs.unlinkSync(p.plist));
  const state = readJson(p.stateFile);
  if (!purge && state && (now.loaded || waitingIn(state) || Object.keys((state.meta && state.meta.liveSince) || {}).length))
    add("set aside anything still waiting to be sent (dead-letter file), so it is never sent late", () => { const n = standDown(ctx); if (n) ctx.log(`     ${plural(n, "event was", "events were")} still waiting; kept in ${show(p.deadFile)}`); });
  if (fs.existsSync(p.app)) add(`delete the program copy ${show(p.app)}`, () => fs.rmSync(p.app, { recursive: true, force: true }));
  if (purge) {
    // the login is read again when it runs: until it was stopped, the service may have renewed it
    if (fs.existsSync(p.token)) add("end threadhook's T3 login (only its own)", async () => {
      const rec = L.readLogin(p.token), ended = !!(rec && rec.sessionId && ctx.t3 && (await L.revoke(ctx.t3, rec.sessionId, ctx.run)));
      ctx.log(ended ? "     ended: T3 no longer accepts it" : `     NOT ended: T3 didn't confirm it. The login's file is deleted here, but T3 may still accept the login ${rec ? `until ${rec.expiresAt.slice(0, 10)}` : "until it runs out (its end date isn't known)"}; look for "threadhook" in: t3 auth session list`);
    });
    const files = purgeFiles(p);
    // listed again when it runs: stopping the service can write a last state file
    if (files.length || now.loaded) add(`delete settings, secrets, saved state, dead letters and logs for good:${files.map((f) => `\n     ${show(f)}`).join("")}`, () => { for (const f of purgeFiles(p)) fs.rmSync(f, { force: true }); });
    const dirs = [p.incoming, p.secrets, p.state, p.logs, p.base].filter((d) => fs.existsSync(d));
    if (dirs.length) add(`remove its folders if they are now empty: ${dirs.map(show).join(", ")}`, () => { for (const d of dirs) { try { fs.rmdirSync(d); } catch { ctx.log(`     left ${show(d)} (something else is in it)`); } } });
  }
  const login = L.readLogin(p.token);
  return { steps, left: (gone) => leftovers(p, gone ? purgeFiles(p) : []).map((x) => ({ what: x.what, files: x.files.map(show) })),
    kept: `kept: settings, secrets, saved state and dead letters (these hold thread titles and reply text)${login ? `, and the T3 login, which T3 accepts until ${login.expiresAt.slice(0, 10)}` : ""}. uninstall --purge deletes them` };
}

async function execute(ctx, steps) { let i = 0; for (const s of steps) { ctx.log(`  ${++i}. ${s.text}`); await s.act(); } }

// ---------- status ----------
// Reads files directly (opening a Store would make folders and move an unreadable state file). -> { lines, ok }
async function status(ctx) {
  const { p } = ctx, now = ctx.now(), lines = [], problems = [], say = (k, v) => lines.push(`${(k + ":").padEnd(10)}${v}`);
  const a = await agent(ctx), installed = fs.existsSync(p.plist), rec = readRecord(p.record), state = readJson(p.stateFile);
  const mine = a.pid && rec.pid === a.pid;
  say("service", a.pid ? `running (pid ${a.pid}), starts by itself at login` : installed || a.loaded ? "installed, but not running right now" : "not installed");
  if ((installed || a.loaded) && !a.pid) problems.push("the service isn't running");
  if (a.pid && !installed) problems.push("it is running, but its login file is gone, so it won't start at the next login; run install");
  const alive = state && state.meta && state.meta.lastAlive;
  if (a.pid) {
    if (mine && rec.waitUntil > now && !rec.connected) { say("T3", `not connected; waiting ${plural(Math.ceil((rec.waitUntil - now) / MIN), "minute")} before the next try (${rec.failedStarts - 1} failed starts in a row)`); problems.push("it keeps stopping"); }
    else if (mine && rec.connected) say("T3", "connected");
    else { const odd = ctx.http.problem && ctx.http.problem(); say("T3", `not connected${alive ? ` (last connected ${ago(now - alive)})` : ""}`); problems.push(mine && rec.loginRefused ? "T3 refuses its login; run install again to get a new one" : odd || "it isn't connected to T3"); }
  }
  if (rec.lastError) problems.push(`last stop, ${ago(now - rec.lastError.at)}: ${rec.lastError.code}: ${rec.lastError.message}`);
  // settings, checked the way a start would
  let routes = null; try { ({ routes } = await checkSettings(ctx)); } catch (err) { problems.push(`settings: ${clean(err.message)}`); try { routes = R.loadRoutes(p.routes); } catch {} }
  const fresh = mine && routes && rec.routes === routesPrint(routes);
  if (mine && rec.connected && routes && !fresh) problems.push("routes.json changed and isn't in use yet; if this stays, look in the log");
  const sent = (state && state.delivery && state.delivery.lastDelivered) || {}, box = (state && state.delivery && state.delivery.outbox) || {}, paused = (state && state.delivery && state.delivery.pausedUntil) || {};
  const dead = readDead(p.deadFile), failed = dead.filter((x) => !x.aside);
  for (const r of routes ? routes.routes : []) {
    const q = Object.values(box[r.name] || {}), retrying = q.filter((x) => x.rounds > 0).length, last = sent[r.name], gone = failed.filter((x) => x.route === r.name).length;
    say("route", `${r.name}: ${r.live ? "live" : "shadow (nothing is sent)"}; ${last ? `last acknowledged ${ago(now - last.at)}` : "nothing acknowledged yet"}; ${q.length - retrying} queued, ${retrying} retrying, ${gone} dead-lettered${paused[r.name] > now ? "; paused by the bot's rate limit" : ""}`);
    if ((fresh && rec.lostRoutes || []).includes(r.name)) problems.push(`T3 has no project with the id routes.json gives for ${r.name}`);
  }
  const serviceOk = !!a.pid && !problems.length; // what install answers for: old failed deliveries don't make an install fail
  if (dead.length > failed.length) say("aside", `${plural(dead.length - failed.length, "event")} not sent because a route was switched off or threadhook was uninstalled`);
  if (failed.length) { say("not sent", `${plural(failed.length, "event")} given up on, kept in ${tilde(p.deadFile, p.home)}`); problems.push(`${plural(failed.length, "event")} never reached a bot; see: threadhook dead-letters (and --clear once they are dealt with)`); }
  const login = L.readLogin(p.token);
  if (login) { const d = L.daysLeft(login, now); say("T3 login", `read-only, good until ${login.expiresAt.slice(0, 10)} (${d >= 0 ? plural(d, "day") + " left" : "expired"}), renews itself`); if (d < L.RENEW_DAYS - 1) problems.push("the T3 login should have renewed itself by now; run install again"); }
  else say("T3 login", fs.existsSync(p.token) ? "there, but its end date isn't recorded" : "none yet");
  say("log", tilde(p.log, p.home));
  for (const x of problems) say("problem", x);
  return { lines, ok: !!a.pid && !problems.length, serviceOk: serviceOk && !problems.some((x) => /login should have renewed/.test(x)) };
}

module.exports = { planInstall, planUninstall, execute, status, stableNode };
