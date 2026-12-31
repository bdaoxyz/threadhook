// `threadhook bot add <name>`: takes in the two files a bot copied to this Mac, incoming/<name>.secret and incoming/<name>.bots.json.
//
// The bot's files are not trusted. From them come only that one bot's address, its signing style and its secret:
//   - where the secret is stored follows from the name (secrets/<name>); a secretFile in the file is ignored;
//   - its host must already be on this Mac's own allowedHosts; an allowedHosts in the file is ignored;
//   - a file that describes any other bot is refused, and a bot that is already set up is only changed with --replace, which
//     somebody on this Mac has to type.
// Everything is checked before anything is written; the incoming files are deleted only once both parts are saved.
"use strict";
const fs = require("fs"), path = require("path");
const S = require("./secrets");
const { writeAtomic } = require("./service");
const { parseJson } = require("./json");

const fail = (code, msg) => { throw Object.assign(new Error(msg), { code }); };
const MAX = 64 * 1024;

// one incoming file's text. Never through a link or a second name (it could be any other private file); made private first.
function readIncoming(file, what) {
  let st; try { st = fs.lstatSync(file); } catch { fail("NO_INCOMING", `no ${what} at ${file}`); }
  if (!st.isFile() || st.nlink !== 1) fail("BAD_INCOMING", `${file} must be a plain file of its own, not a link`);
  if (st.size > MAX) fail("BAD_INCOMING", `${file} is too big to be ${what}`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const now = fs.fstatSync(fd); if (now.ino !== st.ino || now.dev !== st.dev || now.nlink !== 1) fail("BAD_INCOMING", `${file} changed while it was read; try again`);
    if ((now.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    S.checkPrivate(file, what);
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}

// the bot's own entry from { bots: { name: {...} } } or [{ route: name, ... }]; a file about anyone else is refused
function entryFor(name, o) {
  const list = Array.isArray(o) ? o.map((x) => [x && typeof x === "object" ? x.route : undefined, x]) : o && typeof o === "object" && o.bots && typeof o.bots === "object" && !Array.isArray(o.bots) ? Object.entries(o.bots) : null;
  if (!list) fail("BAD_INCOMING", `its settings file must be { "bots": { "${name}": { ... } } } or [{ "route": "${name}", ... }]`);
  if (list.length !== 1 || list[0][0] !== name) fail("BAD_INCOMING", `its settings file must describe "${name}" and no other bot`);
  return list[0][1];
}

function withLock(botsFile, fn) {
  const f = `${botsFile}.lock`;
  try { if (Date.now() - fs.statSync(f).mtimeMs > 60000) fs.unlinkSync(f); } catch {} // left by one that was cut off
  try { fs.writeFileSync(f, String(process.pid), { flag: "wx", mode: 0o600 }); } catch (err) { fail("BUSY", err.code === "EEXIST" ? "another bot is being added right now; try again in a minute" : `can't write next to bots.json (${err.code})`); }
  try { return fn(); } finally { try { fs.unlinkSync(f); } catch {} }
}

// -> { name, auth, replaced, removed: [file names] }; throws with a code, and then nothing was changed. No message holds a value.
function addBot(botsFile, name, { replace = false } = {}) {
  S.checkName(name);
  const base = path.dirname(path.resolve(botsFile)), dir = path.join(base, "incoming"), files = ["secret", "bots.json"].map((x) => path.join(dir, `${name}.${x}`));
  if (!fs.existsSync(botsFile)) fail("NO_BOTS", `no bot settings at ${botsFile}. Make it first, by hand, with this Mac's allowedHosts and "bots": {} (see README.md)`);
  let ds; try { ds = fs.lstatSync(dir); } catch { fail("NO_INCOMING", `no folder ${dir}`); }
  if (!ds.isDirectory()) fail("BAD_INCOMING", `${dir} must be a real folder, not a link`);
  return withLock(botsFile, () => {
    const { o, allowedHosts } = S.readBots(botsFile), half = S.replacing(botsFile);
    if (half !== null && half !== name) fail("HALF_REPLACED", `replacing the bot "${half}" isn't finished; run that again first: threadhook bot add ${half} --replace`);
    const same = Object.keys(o.bots).find((n) => n.toLowerCase() === name.toLowerCase());
    if (same !== undefined && same !== name) fail("BOT_EXISTS", `there is already a bot called "${same}"; names that differ only in capitals would share one secret file`);
    if (same !== undefined && !replace) fail("BOT_EXISTS", `"${name}" is already set up. If its new address and secret are meant to take over, run this again with --replace`);
    const value = readIncoming(files[0], `the incoming secret for "${name}"`);
    const entry = entryFor(name, parseJson(readIncoming(files[1], `the incoming settings for "${name}"`), files[1], "BAD_INCOMING"));
    let checked;
    try { checked = S.checkEntry(entry, allowedHosts, `incoming ${name}`); }
    catch (err) { if (err.code === "HOST_NOT_ALLOWED") fail(err.code, `the host in ${path.basename(files[1])} isn't on this Mac's allowedHosts. If you trust it, add it to allowedHosts in bots.json yourself, then run this again; nothing was changed`); throw err; }
    S.checkSecret(checked.auth, value);
    const secret = S.secretFileOf(botsFile, name); let was = null;
    if (fs.existsSync(secret)) { S.checkPrivate(secret, `the secret file for "${name}"`); was = fs.readFileSync(secret, "utf8"); }
    // the address and the secret are two files: until both are changed, this note makes every start refuse them. If it is cut off here,
    // the incoming files are still there, and running it again finishes it.
    const note = S.replacingFile(botsFile); if (was !== null) writeAtomic(note, name + "\n");
    try { S.saveSecret(botsFile, name, checked.auth, value); o.bots[name] = { url: checked.url.href, auth: checked.auth }; writeAtomic(botsFile, JSON.stringify(o, null, 2) + "\n"); }
    catch (err) { if (was === null) fs.rmSync(secret, { force: true }); else { writeAtomic(secret, was); if (half === null) fs.rmSync(note, { force: true }); } throw err; } // the pair stays as it was
    fs.rmSync(note, { force: true });
    const removed = [...files, path.join(dir, `${name}.probe`)].filter((f) => { try { fs.unlinkSync(f); return true; } catch { return false; } }); // .probe: the empty file a bot tries its copying with
    return { name, auth: checked.auth, replaced: same !== undefined, removed: removed.map((f) => path.basename(f)), left: files.filter((f) => fs.existsSync(f)) };
  });
}

module.exports = { addBot };
