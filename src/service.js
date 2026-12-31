// What the background service needs: its folders, its LaunchAgent plist, its own rotating log, and a small run record
// (state/service.json) that spaces out restarts and tells `status` what happened. Nothing here holds a secret.
//
// Restarts: launchd restarts it after any exit (KeepAlive), at most every 30 s (ThrottleInterval). On top of that, after 3
// starts in a row that didn't last 10 minutes, the next ones wait 1, 2, 4, 8, then 15 minutes before doing anything, so a broken
// setting or a changed T3 never turns into a tight loop. A normal stop, or 10 good minutes, clears the count.
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), crypto = require("crypto");
const { baseDir } = require("./secrets");

const LABEL = "io.threadhook.agent";
const LOG_MAX = 1e6, LOG_KEEP = 4, ERR_MAX = 256 * 1024, FREE_STARTS = 3, MAX_WAIT_MIN = 15, HEALTHY_MS = 10 * 60000;

const paths = (env = process.env, home = os.homedir()) => {
  const base = baseDir(env), logs = path.join(home, "Library", "Logs", "threadhook");
  return { home, base, secrets: path.join(base, "secrets"), state: path.join(base, "state"), app: path.join(base, "app"),
    routes: path.join(base, "routes.json"), bots: path.join(base, "bots.json"), token: path.join(base, "secrets", "t3-token"),
    record: path.join(base, "state", "service.json"), stateFile: path.join(base, "state", "state.json"), deadFile: path.join(base, "state", "dead-letter.jsonl"), history: path.join(base, "state", "history.jsonl"), incoming: path.join(base, "incoming"), lock: path.join(base, "state", "lock"),
    logs, log: path.join(logs, "threadhook.log"), errLog: path.join(logs, "threadhook.err.log"), plist: path.join(home, "Library", "LaunchAgents", `${LABEL}.plist`) };
};

// written whole, to a temp file first, readable only by this user
function writeAtomic(file, text, mode = 0o600) {
  const tmp = `${file}.${process.pid}.part`;
  try { fs.writeFileSync(tmp, text, { mode, flag: "wx" }); fs.chmodSync(tmp, mode); fs.renameSync(tmp, file); }
  catch (err) { try { fs.unlinkSync(tmp); } catch {} throw err; }
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// The LaunchAgent. Only paths go in it: never a secret, a URL or a token. Umask 63 is 077 (a plist integer is decimal).
function plistText({ node, program, env = {}, workDir, errLog }) {
  const str = (v) => `<string>${xml(v)}</string>`;
  const vars = Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key>${str(v)}\n`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(LABEL)}
  <key>ProgramArguments</key>
  <array>${[node, program, "run", "--service"].map(str).join("")}</array>
  <key>WorkingDirectory</key>${str(workDir)}
${vars ? `  <key>EnvironmentVariables</key>\n  <dict>\n${vars}  </dict>\n` : ""}  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key>${str(errLog)}
</dict>
</plist>
`;
}

// The service's own log: one file, moved to .1 (and .1 to .2, up to `keep`; the oldest goes) before it would pass `max` bytes.
// launchd never rotates files, so the service does it itself. A log that can't be written never stops the service.
class RotatingLog {
  constructor(file, { max = LOG_MAX, keep = LOG_KEEP } = {}) {
    Object.assign(this, { file, max, keep });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    for (let i = 1; i <= keep; i++) try { fs.chmodSync(`${file}.${i}`, 0o600); } catch {}
    try { this.size = fs.statSync(file).size; fs.chmodSync(file, 0o600); } catch { this.size = 0; }
  }
  roll() { for (let i = this.keep - 1; i >= 1; i--) try { fs.renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`); } catch {} fs.renameSync(this.file, `${this.file}.1`); this.size = 0; }
  write(text) {
    const n = Buffer.byteLength(text);
    try {
      if (this.size && this.size + n > this.max) this.roll();
      fs.appendFileSync(this.file, text, { mode: 0o600 }); this.size += n;
    } catch {}
  }
}
// launchd's own file for crash output that comes before our log is open. launchd makes it readable by others, so it is made
// private here (install makes it before launchd can). launchd keeps it open, so when it has grown its text is copied to .1 and it
// is emptied in place.
function trimErrLog(file) {
  try {
    fs.chmodSync(file, 0o600);
    if (fs.statSync(file).size > ERR_MAX) { fs.rmSync(`${file}.1`, { force: true }); fs.copyFileSync(file, `${file}.1`); fs.chmodSync(`${file}.1`, 0o600); fs.truncateSync(file, 0); }
  } catch {}
}
function makeErrLog(file) { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.closeSync(fs.openSync(file, "a", 0o600)); fs.chmodSync(file, 0o600); }

// ---------- what is running, against what is on disk ----------
// The service writes down a fingerprint of everything it started with; install and status compare it with the files as they are now,
// so "nothing to change" is never said about a service still running older code, settings or routes.
const PROGRAM = ["bin", "src", "package.json", "LICENSE", "NOTICE"]; // what makes up the program, and gets copied into app/
const sha = (...parts) => { const h = crypto.createHash("sha256"); for (const x of parts) h.update(x).update("\0"); return h.digest("hex").slice(0, 32); };
function programFiles(dir) { // -> Map(relative path -> contents)
  const out = new Map();
  const walk = (rel) => { const f = path.join(dir, rel); let st; try { st = fs.lstatSync(f); } catch { return; }
    if (st.isDirectory()) for (const n of fs.readdirSync(f).sort()) walk(path.join(rel, n)); else if (st.isFile() && path.basename(f) !== ".DS_Store") out.set(rel, fs.readFileSync(f)); };
  PROGRAM.forEach(walk); return out;
}
const programPrint = (files) => sha(...[...files].flat());
// which files these are, not what is in them (they hold secrets): a file put back with its old date still has a new inode or ctime
const filesPrint = (files) => sha(...files.map((f) => { try { const s = fs.statSync(f); return `${f} ${s.ino} ${s.ctimeMs} ${s.size}`; } catch { return `${f} none`; } }));
const routesPrint = (routes) => sha(JSON.stringify([routes.titlePrefix, routes.routes, routes.finishText, routes.alertRoute]));
const textPrint = (file) => { try { return sha(fs.readFileSync(file)); } catch { return null; } };

const readRecord = (file) => { try { const o = JSON.parse(fs.readFileSync(file, "utf8")); return o && typeof o === "object" ? o : {}; } catch { return {}; } };
// how long the next start waits, given how many starts in a row before it ended early
const waitFor = (failed) => (failed < FREE_STARTS ? 0 : Math.min(2 ** (failed - FREE_STARTS), MAX_WAIT_MIN) * 60000);

// { pid, startedAt, waitUntil, failedStarts, connected, connectedAt, program, plist, settings, routes (fingerprints), lostRoutes, loginRefused, lastError: { code, message, at } }
class RunRecord {
  constructor(file, now = Date.now()) {
    this.file = file; const old = readRecord(file), failed = Number(old.failedStarts) || 0;
    this.wait = waitFor(failed);
    // counted as failed until it proves otherwise, so a crash that never gets to say goodbye counts too
    this.data = { pid: process.pid, startedAt: now, waitUntil: this.wait ? now + this.wait : null, failedStarts: failed + 1, connected: false, connectedAt: null, lostRoutes: [], loginRefused: false, lastError: old.lastError || null };
    this.save();
  }
  save(patch) { Object.assign(this.data, patch); try { writeAtomic(this.file, JSON.stringify(this.data)); } catch {} }
  failed(code, message) { this.save({ connected: false, lastError: { code, message, at: Date.now() } }); }
  healthy() { this.save({ failedStarts: 0, lastError: null }); }
  stopped() { this.save({ failedStarts: 0, connected: false }); }
}

module.exports = { LABEL, HEALTHY_MS, paths, writeAtomic, plistText, RotatingLog, trimErrLog, makeErrLog, readRecord, waitFor, RunRecord, programFiles, programPrint, filesPrint, routesPrint, textPrint };
