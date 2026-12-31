// threadhook's own T3 login: a read-only token from `t3 auth session issue`, kept in secrets/t3-token (0600), good for
// 90 days and replaced by the service itself 14 days before it runs out.
//
// - SCOPE is orchestration:read and nothing else. Approvals, once they are sent, get their own separate login if they need more;
//   this one is never widened.
// - The token is read from the t3 command's output in memory and written straight to its file: never printed, logged, or put on a
//   command line. Next to it, t3-token.json holds the dates and T3's id for the session (not secret, still 0600).
// - The old token is replaced only once T3 has accepted the new one; then the old session is revoked, and only one this file recorded
//   that T3 also lists as a read-only "threadhook" one: other tools have sessions in the same list.
// - A token T3 refuses before its time (someone revoked it) is not replaced by the service: that takes `threadhook install`.
// - A lock file keeps install and the service from getting a login at the same time.
// check(token), passed in, answers "ok", "refused" or "unknown" (T3.checkToken): nothing is replaced on an "unknown".
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), { execFile } = require("child_process");
const { addSecret, clean } = require("./redact");
const { checkPrivate } = require("./secrets");
const { writeAtomic } = require("./service");

const SCOPE = "orchestration:read", LOGIN_LABEL = "threadhook", TTL_DAYS = 90, RENEW_DAYS = 14, RETRY_MS = 6 * 3600e3, DAY = 864e5;
const recordFile = (tokenFile) => `${tokenFile}.json`;

// run a command -> { ok, out, err }; never throws, never through a shell
const runCmd = (cmd, args, { timeout = 60000 } = {}) => new Promise((resolve) => {
  execFile(cmd, args, { encoding: "utf8", timeout, maxBuffer: 16e6 }, (e, out, err) => resolve({ ok: !e, out: out || "", err: err || (e && !err ? String(e.code || "failed") : "") }));
});

// the t3 command: $THREADHOOK_T3_BIN (install saves it for the service, whose PATH is short), else the usual places
function findT3(env = process.env, home = os.homedir()) {
  const names = [env.THREADHOOK_T3_BIN, path.join(home, ".local", "bin", "t3"), ...(env.PATH || "").split(path.delimiter).filter(path.isAbsolute).map((d) => path.join(d, "t3"))];
  return names.find((f) => { if (!f || !path.isAbsolute(f)) return false; try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } }) || null;
}

function readLogin(tokenFile) {
  let o; try { o = JSON.parse(fs.readFileSync(recordFile(tokenFile), "utf8")); } catch { return null; }
  return o && Number.isFinite(Date.parse(o.expiresAt)) ? o : null;
}
const daysLeft = (rec, now = Date.now()) => Math.floor((Date.parse(rec.expiresAt) - now) / DAY);
const isDue = (rec, now = Date.now()) => !!rec && Date.parse(rec.expiresAt) - now <= RENEW_DAYS * DAY;

async function sessions(t3, run) { // -> T3's session list, or null when it can't be read
  const r = await run(t3, ["auth", "session", "list", "--json"]); if (!r.ok) return null;
  try { const o = JSON.parse(r.out), l = Array.isArray(o) ? o : o.sessions; return Array.isArray(l) ? l : null; } catch { return null; }
}
const isOurs = (s) => !!s && typeof s.sessionId === "string" && !!s.client && s.client.label === LOGIN_LABEL && String(s.scopes) === SCOPE;
// end one of threadhook's own sessions; anything else with that id is left alone. -> true when it is gone
async function revoke(t3, id, run = runCmd) {
  const l = await sessions(t3, run); if (!l) return false;
  const s = l.find((x) => x && x.sessionId === id); if (!s) return true;
  return isOurs(s) && (await run(t3, ["auth", "session", "revoke", id])).ok;
}
const fail = (code, msg) => { throw Object.assign(new Error(msg), { code }); };
async function withLock(tokenFile, fn) {
  const f = `${tokenFile}.lock`;
  try { if (Date.now() - fs.statSync(f).mtimeMs > 10 * 60000) fs.unlinkSync(f); } catch {} // left by one that was cut off
  try { fs.writeFileSync(f, String(process.pid), { flag: "wx", mode: 0o600 }); } catch (err) { fail("LOGIN_BUSY", err.code === "EEXIST" ? "the T3 login is being renewed right now; try again in a few minutes" : `can't write next to the T3 login (${err.code})`); }
  try { return await fn(); } finally { try { fs.unlinkSync(f); } catch {} }
}

// Ask T3 for a new login and save it. Throws with a code, and then the old login is still in place; no message holds the token.
const issue = (o) => withLock(o.tokenFile, () => issueLocked(o));
async function issueLocked({ t3, tokenFile, run = runCmd, check, now = Date.now(), log = () => {} }) {
  if (!t3) fail("NO_T3_COMMAND", "can't find the t3 command (looked in ~/.local/bin and PATH)");
  const before = await sessions(t3, run);
  const r = await run(t3, ["auth", "session", "issue", "--scope", SCOPE, "--ttl", `${TTL_DAYS}d`, "--label", LOGIN_LABEL, "--token-only"]);
  const token = r.out.trim(); if (token) addSecret(token);
  if (!r.ok) fail("LOGIN_FAILED", `T3 didn't give a login: ${clean(r.err).trim().split("\n")[0].slice(0, 160)}`);
  if (token.length < 16 || /\s/.test(token)) fail("LOGIN_FAILED", "T3 answered with something that isn't a token");
  // which session is it: the one new read-only "threadhook" entry. Unsure (none, or two at once) -> not recorded, never revoked.
  const known = before && new Set(before.map((s) => s.sessionId));
  const fresh = !known ? [] : ((await sessions(t3, run)) || []).filter((s) => isOurs(s) && !known.has(s.sessionId));
  const mine = fresh.length === 1 ? fresh[0] : null, old = readLogin(tokenFile);
  const giveBack = async () => { if (mine) await revoke(t3, mine.sessionId, run); };
  const answer = await check(token);
  if (answer !== "ok") { await giveBack(); fail("LOGIN_UNPROVEN", `T3 gave a new login but ${answer === "refused" ? "then refused it" : "didn't answer when it was tried"}; the one from before is kept`); }
  const expiresAt = mine && Number.isFinite(Date.parse(mine.expiresAt)) ? mine.expiresAt : new Date(now + TTL_DAYS * DAY).toISOString();
  const rec = { version: 1, scope: SCOPE, issuedAt: new Date(now).toISOString(), expiresAt, sessionId: mine ? mine.sessionId : null };
  let was = null; try { was = fs.readFileSync(tokenFile, "utf8"); } catch {}
  try { writeAtomic(tokenFile, token + "\n"); writeAtomic(recordFile(tokenFile), JSON.stringify(rec) + "\n"); }
  catch (err) { try { if (was === null) fs.unlinkSync(tokenFile); else writeAtomic(tokenFile, was); } catch {} await giveBack(); fail("LOGIN_FAILED", `the new T3 login couldn't be saved (${err.code || "error"}); the one from before is kept`); }
  checkPrivate(tokenFile, "the T3 login");
  if (old && old.sessionId && old.sessionId !== rec.sessionId && !(await revoke(t3, old.sessionId, run))) log("note: the old T3 login couldn't be revoked; it runs out by itself");
  return { token, rec };
}

// T3 refuses the current login: when that is before its time, someone ended it on purpose. Remembered, so the service doesn't bring
// it back by itself later (install does, and so does T3 accepting it again). -> true when it was early
function markRefused(tokenFile, now = Date.now()) {
  const rec = readLogin(tokenFile); if (!rec || Date.parse(rec.expiresAt) <= now) return false;
  if (!rec.revoked) try { writeAtomic(recordFile(tokenFile), JSON.stringify({ ...rec, revoked: true }) + "\n"); } catch {}
  return true;
}
function markAccepted(tokenFile) { const rec = readLogin(tokenFile); if (rec && rec.revoked) { delete rec.revoked; try { writeAtomic(recordFile(tokenFile), JSON.stringify(rec) + "\n"); } catch {} } }

// In the service: a new login when this one has 14 days or less left. At most one try every 6 hours, remembered across restarts,
// so a restart loop can't pile up sessions. -> the new token, or null (not due, too soon, or it failed: the old one stays)
async function renewIfDue({ tokenFile, check, log = () => {}, now = Date.now(), ...rest }) {
  const rec = readLogin(tokenFile); if (!isDue(rec, now) || rec.revoked) return null;
  if (now - (Date.parse(rec.lastTry) || 0) < RETRY_MS) return null;
  let cur = ""; try { cur = fs.readFileSync(tokenFile, "utf8").trim(); } catch {}
  const answer = await check(cur); if (answer === "unknown") return null; // T3 isn't there to ask: later
  if (answer === "refused" && markRefused(tokenFile, now)) return null;
  try { writeAtomic(recordFile(tokenFile), JSON.stringify({ ...rec, lastTry: new Date(now).toISOString() }) + "\n"); } catch (err) { log(`LOGIN_RENEW_FAILED: ${err.message}`); return null; }
  try { const r = await issue({ tokenFile, check, log, now, ...rest }); log(`T3 login renewed; good until ${r.rec.expiresAt.slice(0, 10)}`); return r.token; }
  catch (err) { log(`LOGIN_RENEW_FAILED: ${err.message}; the current login has ${Math.max(0, daysLeft(rec, now))} day(s) left; trying again in 6 hours`); return null; }
}

module.exports = { SCOPE, TTL_DAYS, RENEW_DAYS, recordFile, runCmd, findT3, readLogin, daysLeft, isDue, revoke, issue, renewIfDue, markRefused, markAccepted };
