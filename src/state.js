// Saved state: one JSON file, written whole and atomically (a temp file, then rename), mode 0600 in a 0700 folder.
// Holds no secrets and no URLs. Event copies in it are already redacted (titles and text pass the redactor before they're
// kept). A missing file is a first start (nothing older is reported); a file that can't be read is set aside and also
// treated as a first start, never as a replay.
//
//   meta:     version, firstStartedAt, lastAlive (advances only while connected to T3), liveSince { route: ms }
//   watch:    held "still working" finishes, open questions, unfinished run ends, run/event ids decided
//   delivery: per-route outbox (not yet delivered), delivered event ids, pauses, last delivered per route
// The version stays 1: fields are only added or no longer used, so an older threadhook can still read the file (that is the undo).
// The dead-letter file (dead-letter.jsonl, same folder, 0600) gets one line per event that kept failing. history.jsonl (0600,
// 1 MB plus 4 older files) gets one line per decision and delivery outcome, for `threadhook report`: ids, never a title or text.
"use strict";
const { parseJson } = require("./json");
const { chmodCmd } = require("./redact");
const { RotatingLog, writeAtomic } = require("./service");
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
// is pid a running threadhook? (after a reboot an old pid may belong to something else: then the lock is stale)
function isThreadhook(pid) {
  if (!(pid > 0) || pid === process.pid) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== "EPERM") return false; }
  try { return /threadhook/.test(execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 })); }
  catch { return false; }
}

const DAY = 864e5, MAX_IDS = 20000, DEAD_DAYS = 30, DEAD_MAX = 1e6;
// the entries [id, time] from `cut` on, at most MAX_IDS of the newest -> an object
const newest = (entries, cut) => Object.fromEntries([...entries].filter(([, at]) => at >= cut).slice(-MAX_IDS));

const empty = (now) => ({ meta: { version: 1, firstStartedAt: now, lastAlive: 0, liveSince: {} }, watch: null, delivery: null });

class Store {
  // -> a Store; .fresh is true when there was no usable saved state
  // lock: true for a live run, so a second live copy over the same folder refuses to start instead of sending twice
  constructor(dir, { log = () => {}, now = Date.now(), lock = false } = {}) {
    this.dir = dir; this.file = path.join(dir, "state.json"); this.deadFile = path.join(dir, "dead-letter.jsonl"); this.historyFile = path.join(dir, "history.jsonl"); this.parts = {};
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.statSync(dir);
    if (st.mode & 0o077) throw Object.assign(new Error(`${dir} must be mode 700; run: ${chmodCmd(700, dir)}`), { code: "STATE_DIR_OPEN" });
    if (lock) this.lock();
    let raw = null; try { raw = fs.readFileSync(this.file, "utf8"); } catch (err) { if (err.code !== "ENOENT") throw err; }
    this.fresh = raw === null;
    if (raw !== null) {
      try { this.data = parseJson(raw, "it"); if (!this.data || !this.data.meta || this.data.meta.version !== 1) throw new Error("not a threadhook state file"); }
      catch (err) {
        const aside = `${this.file}.bad-${now}`; fs.renameSync(this.file, aside);
        log(`STATE_UNREADABLE: saved state couldn't be read (${err.message}); set aside as ${path.basename(aside)}, starting fresh (nothing older is reported)`);
        this.fresh = true; this.data = null;
      }
    }
    if (this.fresh) this.data = empty(now);
    this.data.meta.liveSince = this.data.meta.liveSince || {};
    this.log = log; if (lock) this.trim(now);
  }
  // thread titles and text don't stay on disk for ever: dead letters go after 30 days, or oldest first past 1 MB, and never
  // without a line in the log; so do saved states that couldn't be read
  trim(now = Date.now()) {
    try {
      const lines = fs.readFileSync(this.deadFile, "utf8").split("\n").filter(Boolean);
      const old = (l) => { try { return Date.parse(JSON.parse(l).at) < now - DEAD_DAYS * DAY; } catch { return false; } };
      const keep = lines.filter((l) => !old(l)); let size = keep.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
      while (keep.length > 1 && size > DEAD_MAX) size -= Buffer.byteLength(keep.shift()) + 1;
      if (keep.length < lines.length) { writeAtomic(this.deadFile, keep.map((l) => l + "\n").join("")); this.log(`dead-letter file trimmed: ${lines.length - keep.length} old entries removed`); }
    } catch (err) { if (err.code !== "ENOENT") this.log(`couldn't trim the dead-letter file (${err.code || "error"})`); }
    for (const n of fs.readdirSync(this.dir)) { const m = /^state\.json\.bad-(\d+)$/.exec(n); if (m && +m[1] < now - DEAD_DAYS * DAY) try { fs.unlinkSync(path.join(this.dir, n)); } catch {} }
  }
  lock() {
    const f = path.join(this.dir, "lock");
    for (let i = 0; i < 2; i++) {
      try { fs.writeFileSync(f, String(process.pid), { flag: "wx", mode: 0o600 }); this.lockFile = f; process.on("exit", () => this.unlock()); return; }
      catch (err) {
        if (err.code !== "EEXIST") throw err;
        const pid = +fs.readFileSync(f, "utf8").trim();
        if (isThreadhook(pid)) throw Object.assign(new Error(`another threadhook (pid ${pid}) is already running over ${this.dir} (if it isn't, delete ${f})`), { code: "ALREADY_RUNNING" });
        fs.unlinkSync(f); // left by one that stopped: take it over
      }
    }
  }
  unlock() { if (this.lockFile) { try { if (fs.readFileSync(this.lockFile, "utf8").trim() === String(process.pid)) fs.unlinkSync(this.lockFile); } catch {} this.lockFile = null; } }
  get meta() { return this.data.meta; }
  // a part (watch, delivery) registers a function returning its current saved form; save() asks each one
  register(name, dump) { this.parts[name] = dump; }
  save() {
    for (const [name, dump] of Object.entries(this.parts)) this.data[name] = dump();
    const tmp = `${this.file}.${process.pid}.part`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  journal(entry) { this.history = this.history || new RotatingLog(this.historyFile, { keep: 4 }); this.history.write(JSON.stringify(entry) + "\n"); }
  deadLetter(entry) {
    fs.appendFileSync(this.deadFile, JSON.stringify(entry) + "\n", { mode: 0o600 });
    try { if (fs.statSync(this.deadFile).size > DEAD_MAX) this.trim(); } catch {}
  }
}
// The dead letters as they are on disk -> [{ at, route, reason, event, eventId, aside }], never a title or text. aside: set aside on
// purpose (a route switched off, an uninstall), so nothing failed.
function readDead(file) {
  let t = ""; try { t = fs.readFileSync(file, "utf8"); } catch {}
  return t.split("\n").filter(Boolean).map((l) => { try { const x = JSON.parse(l); return { at: Date.parse(x.at) || 0, route: x.route || null, reason: x.reason, event: x.event, eventId: x.eventId, aside: x.aside === true || x.reason === "threadhook was uninstalled" || x.reason === "its route is no longer live" }; } catch { return { at: 0, route: null, reason: "unreadable line", aside: false }; } });
}

module.exports = { Store, isThreadhook, newest, readDead };
