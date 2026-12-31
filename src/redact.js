// Redaction for every text field threadhook prints, logs or sends.
// Ported from T3 Tots v1.5.1 tools/t3listen (MIT, Copyright (c) 2026 Deepusleepy). See NOTICE.
// SECRET_KEYS and RED are word for word the same as T3 Tots, so both tools hide at least the same things.
"use strict";
const os = require("os");

const SECRET_KEYS = String.raw`sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|(?:sk|rk)_[a-z]+_[A-Za-z0-9_]{16,}|whsec_[A-Za-z0-9+/=_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,}|glpat-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY-----|https://hooks\.slack\.com/services/[A-Za-z0-9/]+|https://(?:ptb\.|canary\.)?discord(?:app)?\.com/api/webhooks/\d+/[\w-]+`;
const RED = new RegExp(`(${SECRET_KEYS}|eyJ[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_.-]+|\\b(?:(?:api|secret|access|private|client)[_-]?(?:key|secret)s?|tokens?|secrets?|passwds?|passwords?)["']?\\s*[:=]\\s*(?:"(?:[^"\\\\\\n]|\\\\.){4,}"|'(?:[^'\\\\\\n]|\\\\.){4,}'|\\S{6,})|\\bauthorization\\s*[:=]\\s*(?:(?:bearer|basic|token)\\s+)?[A-Za-z0-9._~+/=-]{12,}|\\bbearer\\s+[A-Za-z0-9._~+/=-]{16,})`, "gi");

// New here: key=value secrets whose key only ends in token/secret/password (access_token=..., db_password: ...), which RED misses
const EXTRA = /\b[A-Za-z0-9]+[_-](?:tokens?|secrets?|passwords?|passwds?|api[_-]?keys?)["']?\s*[:=]\s*["']?[^\s"'&,;]{6,}/gi;
const looksSecret = (t) => { RED.lastIndex = 0; EXTRA.lastIndex = 0; return RED.test(t) || EXTRA.test(t); };
// New here: the exact values of loaded bot URLs and secrets, stripped from every line by value, longest first
const known = [];
function addSecret(v) {
  v = String(v || "").trim(); if (v.length < 8 || known.includes(v)) return;
  known.push(v); known.sort((a, b) => b.length - a.length);
}
const stripKnown = (t) => { t = String(t); for (const v of known) t = t.split(v).join("[redacted]"); return t; };
const holdsKnown = (t) => known.some((v) => t.includes(v));
function clean(t, home = os.homedir()) {
  t = stripKnown(t);
  t = t.replace(RED, "[redacted]").replace(EXTRA, "[redacted]");
  return home && home.length > 1 ? t.split(home).join("~") : t;
}
// New here: a chmod command to paste, for error messages. clean() turns the home folder into ~, which a shell leaves as it is inside
// quotes, so the command says $HOME instead.
function chmodCmd(mode, file, home = os.homedir()) {
  const esc = (t) => t.replace(/["\\$`]/g, "\\$&");
  return `chmod ${mode} "${home && home.length > 1 && file.startsWith(home + "/") ? "$HOME" + esc(file.slice(home.length)) : esc(file)}"`;
}
// Every string in an event is cleaned, except id fields (key "id" or ending in "Id"), which are kept as they are
// unless the value itself looks like a secret (new here: answer maps are keyed by data, so a key can end in "Id" by chance).
function cleanEvent(v, k = "", home = os.homedir()) {
  if (typeof v === "string") return /(^id$|Id$)/.test(k) && !looksSecret(v) && !holdsKnown(v) ? v : clean(v, home);
  if (Array.isArray(v)) return v.map((x) => cleanEvent(x, k, home));
  if (v && typeof v === "object") { for (const key of Object.keys(v)) v[key] = cleanEvent(v[key], key, home); return v; }
  return v;
}
const trim = (t, n, home) => { t = clean(t, home).replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t; };

module.exports = { SECRET_KEYS, RED, EXTRA, addSecret, stripKnown, clean, chmodCmd, cleanEvent, trim };
