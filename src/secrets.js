// Per-bot delivery settings and their secret files.
//
// bots.json (outside any repo, mode 0600, in a 0700 folder; never in this repo):
//   { "version": 1, "allowedHosts": ["<routine-host>"],
//     "bots": { "my-bot": { "url": "https://<routine-host>/<path>", "auth": "standard-webhooks" } } }
// A bot's name is the route's name in routes.json. Its secret is always secrets/<name>, next to bots.json: the path comes from the
// name and from nothing else. A secretFile key (older files have it) is accepted only when it says exactly that.
// allowedHosts is this Mac's own list: nothing a bot supplies can add to it (src/bots.js, `threadhook bot add`).
// The secret file holds only the secret (for standard-webhooks the whole "whsec_..." text), mode 0600, owned by this user,
// in a 0700 folder, not a link, and not inside any git repo or this tool's own folder. threadhook refuses to start otherwise.
// The URL and the secret are never logged or printed: each loaded value is added to the redactor, which strips it by value.
"use strict";
const fs = require("fs"), path = require("path"), os = require("os");
const { keyFor, STYLES } = require("./sign");
const { addSecret, chmodCmd } = require("./redact");
const { parseJson } = require("./json");

const baseDir = (env = process.env) => env.THREADHOOK_DIR || path.join(os.homedir(), "Library", "Application Support", "threadhook");
const defaultBotsFile = (env) => path.join(baseDir(env), "bots.json");

const TOOL_DIR = path.resolve(__dirname, "..");
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
// threadhook's own T3 login lives here: a bot whose secret file had this name would be sent that login as its secret
const isLoginFile = (f) => /^t3-token(\.json|\.lock)?$/i.test(path.basename(f));
const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

const fail = (code, msg) => { throw Object.assign(new Error(msg), { code }); };
const expand = (p) => (p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);
// a bot name that is safe to make a file name from
function checkName(name) {
  if (typeof name !== "string" || !NAME.test(name)) fail("BAD_BOTS", "a bot name is letters, digits, - and _ (up to 40)");
  if (isLoginFile(name)) fail("BAD_BOTS", "a bot can't be called t3-token (that is threadhook's own T3 login)");
  return name;
}
const secretFileOf = (botsFile, name) => path.join(path.dirname(path.resolve(botsFile)), "secrets", checkName(name));
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

// the git repo (or this tool's own folder) a path is inside, else null. .git may be a folder or (in a worktree) a file.
function repoAround(p) {
  const r = real(p), tool = real(TOOL_DIR);
  if (r === tool || r.startsWith(tool + path.sep)) return tool;
  let isDir = false; try { isDir = fs.statSync(r).isDirectory(); } catch {}
  for (let d = isDir ? r : path.dirname(r); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    if (path.dirname(d) === d) return null;
  }
}

// a file only this user can read or write: regular file (not a link), owned by us, mode exactly 0600, in a folder only we can
// open, outside any repo. Throws with a code; messages name the path, never the contents.
function checkPrivate(file, what) {
  let st; try { st = fs.lstatSync(file); } catch { fail("NO_SECRET", `no ${what} at ${file}`); }
  if (st.isSymbolicLink()) fail("SECRET_FILE_LINK", `${what} ${file} is a link; point the setting at the real file`);
  if (!st.isFile()) fail("NO_SECRET", `${what} ${file} is not a file`);
  if (st.nlink !== 1) fail("SECRET_FILE_LINK", `${what} ${file} has another name (a hard link) somewhere; keep one copy only`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) fail("SECRET_FILE_OWNER", `${what} ${file} is not owned by you`);
  if ((st.mode & 0o777) !== 0o600) fail("SECRET_FILE_OPEN", `${what} ${file} must be mode 600 (found ${(st.mode & 0o777).toString(8)}); run: ${chmodCmd(600, file)}`);
  const dir = path.dirname(real(file)), ds = fs.statSync(dir);
  if (ds.mode & 0o077) fail("SECRET_DIR_OPEN", `the folder holding ${what} (${dir}) must be mode 700; run: ${chmodCmd(700, dir)}`);
  const repo = repoAround(file);
  if (repo) fail("SECRET_IN_REPO", `${what} ${file} is inside a repo (${repo}); keep it in ${path.join(baseDir(), "secrets")}`);
}

// the URL a bot posts to: https (http only to this Mac itself, for tests), no user:password, host on allowedHosts.
// Messages never repeat the URL.
function checkUrl(u, allowedHosts, where) {
  let url; try { url = new URL(u); } catch { fail("BAD_BOTS", `${where}.url is not a URL`); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(host))) fail("BAD_BOTS", `${where}.url must start with https://`);
  if (url.username || url.password) fail("BAD_BOTS", `${where}.url can't hold a user name or password`);
  if (!allowedHosts.includes(host)) fail("HOST_NOT_ALLOWED", `${where}.url's host is not on allowedHosts`);
  return url;
}

// one bot's own settings -> { url: URL, auth }; from here on its address is stripped from every line
function checkEntry(b, allowedHosts, where) {
  if (!b || typeof b !== "object" || Array.isArray(b)) fail("BAD_BOTS", `${where} must be an object`);
  if (typeof b.url !== "string") fail("BAD_BOTS", `${where}.url is missing`);
  addSecret(b.url); // redacted from here on, even if the checks below refuse it
  const url = checkUrl(b.url, allowedHosts, where);
  addSecret(url.href); if (url.pathname.length >= 8) addSecret(url.pathname);
  if (!STYLES.includes(b.auth)) fail("BAD_BOTS", `${where}.auth must be one of ${STYLES.join(", ")}`);
  return { url, auth: b.auth };
}
// bots.json as it is on disk, its overall shape checked -> { o, allowedHosts }
function readBots(file) {
  checkPrivate(file, "the bot settings file");
  const o = parseJson(fs.readFileSync(file, "utf8"), file, "BAD_BOTS");
  if (!o || typeof o !== "object" || o.version !== 1) fail("BAD_BOTS", "bots.json: version must be 1");
  if (!o.bots || typeof o.bots !== "object" || Array.isArray(o.bots)) fail("BAD_BOTS", "bots.json: bots must be an object of named bots");
  const seen = new Set(); // secrets/My-Bot and secrets/my-bot are one file on a Mac
  for (const name of Object.keys(o.bots)) { checkName(name); if (seen.has(name.toLowerCase())) fail("BAD_BOTS", `bots.json has two bots called "${name}" (capitals don't count)`); seen.add(name.toLowerCase()); }
  return { o, allowedHosts: Array.isArray(o.allowedHosts) ? o.allowedHosts.filter((h) => typeof h === "string" && h.trim()).map((h) => h.trim().toLowerCase()) : [] };
}
// -> { file, bots: Map(name -> { name, url, style, key, secretFile }) }. Every bot in the file is checked and loaded, so a
// loose or misplaced secret stops the start even for a bot no route uses yet.
function loadBots(file = defaultBotsFile(), { required = true } = {}) {
  if (!fs.existsSync(file)) { if (required) fail("NO_BOTS", `no bot settings at ${file} (see docs/bots.example.json)`); return null; }
  // `bot add --replace` changes two files, the address and the secret; read in the middle of that, a new secret could go to an old address
  const half = () => { const n = replacing(file); if (n !== null) fail("HALF_REPLACED", `replacing the bot "${n}" isn't finished; run this again: threadhook bot add ${n} --replace`); };
  half(); const was = fs.statSync(file).ino;
  const { o, allowedHosts } = readBots(file), bots = new Map();
  for (const [name, b] of Object.entries(o.bots)) {
    const { url, auth } = checkEntry(b, allowedHosts, `bots.${name}`), secretFile = secretFileOf(file, name);
    if (b.secretFile !== undefined && (typeof b.secretFile !== "string" || real(path.dirname(expand(b.secretFile))) !== real(path.dirname(secretFile)) || path.basename(b.secretFile) !== name))
      fail("SECRET_PATH", `bots.${name}.secretFile points somewhere else; a bot's secret is always ${secretFile}. Take that line out`);
    const key = readSecret(secretFile, auth, name);
    bots.set(name, { name, url: url.href, host: url.hostname.toLowerCase(), style: auth, key, secretFile });
  }
  half(); if (fs.statSync(file).ino !== was) fail("HALF_REPLACED", "bots.json changed while it was read; try again");
  return { file, allowedHosts, bots };
}
// the note that a replacement is under way (bots.json.replacing, the bot's name only) -> that name, or null
const replacingFile = (botsFile) => `${botsFile}.replacing`;
function replacing(botsFile) { try { const n = fs.readFileSync(replacingFile(botsFile), "utf8").trim(); return NAME.test(n) ? n : "?"; } catch (err) { if (err.code === "ENOENT") return null; throw err; } }

function readSecret(file, style, name) {
  checkPrivate(file, `the secret file for "${name}"`);
  const raw = fs.readFileSync(file, "utf8").replace(/\r?\n$/, "");
  addSecret(raw); if (raw.startsWith("whsec_")) addSecret(raw.slice(6));
  try { return keyFor(style, raw); } catch (err) { fail(err.code || "BAD_SECRET", `the secret file for "${name}": ${err.message}`); }
}

// `threadhook secret set <bot> < file`: the value comes on stdin only (never the command line), is checked against the bot's
// auth style, and is written atomically as mode 0600 into a 0700 folder. Nothing about the value is printed.
function writeSecret(botsFile, name, value) {
  if (!fs.existsSync(botsFile)) fail("NO_BOTS", `no bot settings at ${botsFile}; add "${name}" there first (see docs/bots.example.json)`);
  const { o } = readBots(botsFile);
  if (!Object.hasOwn(o.bots, name) || !o.bots[name]) fail("NO_BOT", `bots.json has no bot "${name}"`);
  return saveSecret(botsFile, name, o.bots[name].auth, value);
}
// the value -> the text to save, checked against the auth style; redacted from here on
function checkSecret(auth, value) {
  const raw = String(value).replace(/\r?\n$/, "");
  addSecret(raw); if (raw.startsWith("whsec_")) addSecret(raw.slice(6));
  keyFor(auth, raw); // refuses a value the style can't use, without repeating it
  return raw;
}
function saveSecret(botsFile, name, auth, value) {
  const raw = checkSecret(auth, value), file = secretFileOf(botsFile, name), dir = path.dirname(file);
  // checked before anything is written: the nearest folder that exists, and everything above it
  let probe = dir; while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const repo0 = repoAround(probe); if (repo0) fail("SECRET_IN_REPO", `${file} would be inside a repo (${repo0})`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.statSync(dir).mode & 0o077) fail("SECRET_DIR_OPEN", `${dir} must be mode 700; run: ${chmodCmd(700, dir)}`);
  const repo = repoAround(dir); if (repo) fail("SECRET_IN_REPO", `${file} would be inside a repo (${repo})`);
  const tmp = `${file}.${process.pid}.part`;
  const old = process.umask(0o077);
  try { fs.writeFileSync(tmp, raw + "\n", { mode: 0o600, flag: "wx" }); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, file); }
  catch (err) { try { fs.unlinkSync(tmp); } catch {} throw err; }
  finally { process.umask(old); }
  checkPrivate(file, `the secret file for "${name}"`);
  noteSecrets(botsFile, [name]);
  return { file, style: auth };
}

// ---------- which secrets are threadhook's own ----------
// secrets/bots.list: the name of every bot whose secret threadhook has stored or used, so --purge can also delete the secret of a
// bot that has since been taken out of bots.json. Names only.
const listFile = (botsFile) => path.join(path.dirname(path.resolve(botsFile)), "secrets", "bots.list");
function notedSecrets(botsFile) {
  let t = ""; try { t = fs.readFileSync(listFile(botsFile), "utf8"); } catch {}
  return [...new Set(t.split("\n").filter((n) => NAME.test(n) && !isLoginFile(n)))];
}
function noteSecrets(botsFile, names) {
  const have = notedSecrets(botsFile), add = names.filter((n) => !have.includes(n)); if (!add.length) return;
  try { fs.appendFileSync(listFile(botsFile), add.map((n) => n + "\n").join(""), { mode: 0o600 }); } catch {} // only a convenience for --purge
}

module.exports = { baseDir, defaultBotsFile, secretFileOf, checkName, checkEntry, checkSecret, checkPrivate, checkUrl, repoAround, readBots, loadBots, readSecret, writeSecret, saveSecret, replacing, replacingFile, listFile, notedSecrets, noteSecrets };
