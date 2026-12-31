// The checks a live start needs, in one place: `run`, a routes.json reload, `install` and `status` all use these, so install can
// never accept settings that the service would then refuse.
"use strict";
const S = require("./secrets");

const fail = (code, msg) => { throw Object.assign(new Error(msg), { code }); };

// what stops these routes from going live with these bots -> { code, message } or null
function liveProblem({ routes, titlePrefix, bots }) {
  const live = routes.routes.filter((r) => r.live);
  // threadhook handles [GB] threads only: without the title filter a live route would get every thread its project has
  if (live.length && !titlePrefix) return { code: "NO_TITLE_PREFIX", message: 'routes.json needs a titlePrefix (e.g. "[GB]") before a route can be live' };
  const missing = live.filter((r) => !(bots && bots.bots.has(r.name))).map((r) => r.name);
  return missing.length ? { code: "NO_BOT", message: `live route(s) with no bot in bots.json: ${missing.join(", ")}` } : null;
}
// -> the loaded bots (every secret file checked), or null when there is no bots.json and none is needed; throws with a code
function loadLiveBots({ routes, titlePrefix, botsFile, required = false }) {
  const anyLive = routes.routes.some((r) => r.live);
  if (anyLive && !titlePrefix) { const p = liveProblem({ routes, titlePrefix, bots: null }); fail(p.code, p.message); }
  const bots = S.loadBots(botsFile, { required: required || anyLive });
  const p = liveProblem({ routes, titlePrefix, bots }); if (p) fail(p.code, p.message);
  return bots;
}
// a match still holding the example's <placeholder> would never match anything, silently
function placeholderProblem(routes) {
  const r = routes.routes.find((x) => [...x.projects, ...x.prefixes].some((v) => /^<.*>$/.test(v.trim())));
  return r ? { code: "BAD_ROUTES", message: `route "${r.name}" still has the example's <placeholder>; put the real T3 project id there` } : null;
}

module.exports = { liveProblem, loadLiveBots, placeholderProblem };
