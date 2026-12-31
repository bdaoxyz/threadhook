// Routes: which bot owns an event, and whether that route is live (sends) or in shadow (only logs what it would send).
//
// routes.json (not secret; no URLs, tokens or signing secrets ever go in it; those live in bots.json and secret files, src/secrets.js):
//   { "version": 1, "titlePrefix": "[GB]",
//     "routes": { "my-bot": { "match": [{ "project": "<t3-project-id>" }], "live": false } } }
// Two more settings, both optional:
//   "finishText": "full" (default: a run's end carries up to 600 characters of that run's last reply) or "none" (no reply text)
//   "alertRoute": the route that gets one threadhook.down event when threadhook is cut off from T3 (default: nobody)
//
// Matching: the T3 project id first, then the title prefix (the longest matching prefix wins).
// Exactly one route owns an event: two routes claiming the same project id or the same title prefix is a config error.
"use strict";
const fs = require("fs"), path = require("path"), os = require("os");

const DEFAULT_ROUTES_FILE = path.join(os.homedir(), "Library", "Application Support", "threadhook", "routes.json");
const TOP_KEYS = ["version", "titlePrefix", "routes", "events", "finishText", "alertRoute"], ROUTE_KEYS = ["match", "live"], MATCH_KEYS = ["project", "titlePrefix"];
const { RED, EXTRA } = require("./redact");
const { parseJson } = require("./json");
// a key that names a URL or a secret, anywhere in the file (webhookUrl, signingSecret, events.token, ...)
const SECRETISH = /url|uri|endpoint|webhook|secret|token|passw|apikey|api[_-]key|authoriz|^auth$|^headers?$|^keys?$|signing/i;
const looksSecret = (v) => { RED.lastIndex = 0; EXTRA.lastIndex = 0; return /^[a-z][a-z0-9+.-]*:\/\//i.test(v.trim()) || RED.test(v) || EXTRA.test(v); };
function scanSecrets(v, where) {
  if (typeof v === "string") { if (looksSecret(v)) bad(`${where || "a value"} looks like a URL or a secret: those don't go in routes.json`); return; }
  if (Array.isArray(v)) return v.forEach((x, i) => scanSecrets(x, `${where}[${i}]`));
  if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
    if (SECRETISH.test(k)) bad(`${where}.${k}: URLs and secrets don't go in routes.json`);
    scanSecrets(x, `${where}.${k}`);
  }
}
const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

const bad = (msg) => { throw Object.assign(new Error(`routes: ${msg}`), { code: "BAD_ROUTES" }); };
const nonEmpty = (v) => typeof v === "string" && v.trim() !== "";

// -> { titlePrefix, routes: [{ name, projects: [...], prefixes: [...], live }], ignored: [unknown keys] }; throws BAD_ROUTES
function parseRoutes(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) bad("must be a JSON object");
  scanSecrets(o, ""); // before anything else, so no error message or log line ever repeats a secret value
  if (o.version !== 1) bad("version must be 1");
  const ignored = [];
  const check = (obj, known, where) => { for (const k of Object.keys(obj)) if (!known.includes(k)) ignored.push(`${where}.${k}`); };
  check(o, TOP_KEYS, "");
  if (o.titlePrefix !== undefined && o.titlePrefix !== null && !nonEmpty(o.titlePrefix)) bad("titlePrefix must be text, or left out to turn the title filter off");
  if (!o.routes || typeof o.routes !== "object" || Array.isArray(o.routes)) bad("routes must be an object of named routes");
  const routes = [], byProject = new Map(), byPrefix = new Map();
  for (const [name, r] of Object.entries(o.routes)) {
    const where = `.routes.${name}`;
    if (!NAME.test(name)) bad(`${where}: a route name is letters, digits, - and _ (up to 40)`);
    if (!r || typeof r !== "object" || Array.isArray(r)) bad(`${where} must be an object`);
    check(r, ROUTE_KEYS, where);
    if (r.live !== undefined && typeof r.live !== "boolean") bad(`${where}.live must be true or false`);
    if (!Array.isArray(r.match) || !r.match.length) bad(`${where}.match must be a list with at least one { project } or { titlePrefix }`);
    const route = { name, projects: [], prefixes: [], live: r.live === true };
    r.match.forEach((m, i) => {
      const w = `${where}.match[${i}]`;
      if (!m || typeof m !== "object" || Array.isArray(m)) bad(`${w} must be an object`);
      check(m, MATCH_KEYS, w);
      const keys = MATCH_KEYS.filter((k) => k in m);
      if (keys.length !== 1) bad(`${w} needs exactly one of project or titlePrefix`);
      const v = m[keys[0]]; if (!nonEmpty(v)) bad(`${w}.${keys[0]} must be text`);
      const [list, mine, label] = keys[0] === "project" ? [byProject, route.projects, "project"] : [byPrefix, route.prefixes, "title prefix"];
      if (list.has(v) && list.get(v) !== name) bad(`${w}: that ${label} already belongs to route "${list.get(v)}" (one route per event)`);
      list.set(v, name); if (!mine.includes(v)) mine.push(v);
    });
    routes.push(route);
  }
  if (o.finishText !== undefined && !["full", "none"].includes(o.finishText)) bad('finishText must be "full" or "none"');
  if (o.alertRoute !== undefined && o.alertRoute !== null && !routes.some((r) => r.name === o.alertRoute)) bad("alertRoute must be the name of one of the routes");
  return { titlePrefix: nonEmpty(o.titlePrefix) ? o.titlePrefix : null, routes, ignored, finishText: o.finishText || "full", alertRoute: o.alertRoute || null };
}

// -> the parsed routes, or null when the file doesn't exist and isn't required; throws BAD_ROUTES on a bad file
function loadRoutes(file, { required = false } = {}) {
  let raw; try { raw = fs.readFileSync(file, "utf8"); }
  catch (err) { if (err.code === "ENOENT" && !required) return null; bad(`can't read ${file}: ${err.code || err.message}`); }
  return parseRoutes(parseJson(raw, `routes: ${file}`, "BAD_ROUTES"));
}

// The route that owns an event or thread: { route, by: "project" | "title", live } or null when none matches.
function matchRoute({ projectId, title } = {}, cfg) {
  if (!cfg || !cfg.routes) return null;
  if (projectId) for (const r of cfg.routes) if (r.projects.includes(projectId)) return { route: r.name, by: "project", live: r.live };
  const t = typeof title === "string" ? title.trimStart() : "";
  let best = null;
  for (const r of cfg.routes) for (const p of r.prefixes) if (t.startsWith(p) && (!best || p.length > best.len)) best = { route: r.name, by: "title", live: r.live, len: p.length };
  return best && { route: best.route, by: best.by, live: best.live };
}

module.exports = { DEFAULT_ROUTES_FILE, parseRoutes, loadRoutes, matchRoute };
