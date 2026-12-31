// What threadhook prints on stdout, one JSON line per decision.
"use strict";
const { stripKnown } = require("./redact");

// event strings are already redacted; loaded URLs and secrets are also stripped from each string by value (never from the
// serialized line, so the line always stays valid JSON)
const line = (e) => JSON.stringify(e, (k, v) => (typeof v === "string" ? stripKnown(v) : v));
// a decision line in a live run: never the title, text or reply
const BRIEF = ["verdict", "reason", "event", "eventKind", "eventId", "route", "routeBy", "delivery", "sentAt", "pattern", "held", "notes"];
const brief = (x) => Object.fromEntries(Object.entries(x).filter(([k]) => BRIEF.includes(k)));

module.exports = { line, brief };
