// Filters: decide, for each event, whether it would be sent ("keep") or not ("skip"), with a one-word reason.
// Pure functions: no network, no clock. The Watcher passes in what it knows (remembered [GB] threads, the run's reply,
// which question openings were kept).
//
// Rules, cheapest first:
//   1. Only threads whose title starts with the title prefix right now (a setting; off when not set). Taking the prefix off
//      stops everything from that thread at once.
//   2. Skip a finished run that somebody typed in the T3 app: the message that started it has createdBy "user" and creationSource
//      "web" or "mobile". Anything else, or no data, goes through.
//   3. Skip a finished run whose own last reply clearly says it is still going (first or last line) and says nothing else that
//      matters. When unsure, keep: the reply names an outcome, asks something, says something went wrong, holds any sentence
//      this file doesn't recognise, or there is no reply.
// Rules 2 and 3 only ever look at thread.finished. Failures, cancels, questions, approvals and tests are never filtered
// by them. A question's closing follows its opening: kept only when the opening was kept. Tests are always kept.
// The "negation word before the match" check follows T3 Tots v1.5.1 tools/t3listen (MIT, Copyright (c) 2026 Deepusleepy).
"use strict";

const hasPrefix = (title, prefix) => !!prefix && typeof title === "string" && title.trimStart().startsWith(prefix);

// ---------- rule 2: typed in the T3 app ----------
const APP_SOURCES = new Set(["web", "mobile"]); // T3's own apps; "mcp", "provider", "server" are bots and tools
// -> "user" (skip), "other" (keep) or "unknown" (keep: T3 didn't say, or said something new)
function starter(startedBy) {
  if (!startedBy || typeof startedBy.createdBy !== "string") return "unknown";
  if (startedBy.createdBy === "user") return APP_SOURCES.has(startedBy.creationSource) ? "user" : "unknown";
  return "other";
}

// ---------- rule 3: "still working" ----------
// Each pattern must clearly say the work is still going, and must open its clause (after an optional "I'm", "still",
// "now", ...), so "Removed the wait for CI" or "Monitoring is now enabled" don't count. Checked on the first and last
// lines only. A clause ends at . ! ? ; a comma, a line break or " and ".
const LEAD = String.raw`^\s*(?:(?:i'm|i am|i'll|i will|we're|we are|we'll|will|still|now|currently|just|and|so|then|meanwhile)\s+)*`;
const still = (body) => new RegExp(LEAD + body, "i");
const STILL = [
  ["waiting", still(String.raw`(?:waiting|wait) (?:on|for) (?:the |a |an |its |my |this |that |your )?(?:ci|checks?|builds?|reviews?|reviewers?|deploys?|deployments?|tests?|test runs?|pipelines?|actions?|workflows?)\b`)],
  ["check-back", still(String.raw`(?:going to |gonna )?(?:check|circle) back\b`)],
  ["report-back", still(String.raw`(?:report|get|come) back (?:to you )?(?:when|once|after|as soon as)\b`)],
  ["watching", still(String.raw`(?:watching|keeping an eye on|keep watching) (?:the |this |your |its )?(?:pr|pull request|ci|checks?|builds?|deploys?|deployment|pipeline|run|tests?)\b`)],
  ["monitoring", still(String.raw`(?:keep |keeping |continuing |continue )?monitoring (?:the |this |your |its |it\b|for\b|progress\b|ci\b|checks?\b|builds?\b|deploys?\b|rollouts?\b|pipelines?\b|runs?\b|tests?\b)`)],
];
const stillClauses = (s) => s.split(/[.!?;:](?=\s|$)|,|\n|\band\b|\bbut\b|\s[-\u2013\u2014]+\s|\u2014|[()]/i);
// Any of these anywhere in the reply means we can't be sure it's only "still going": keep it. These are hard to cancel:
// only a negation word right before them (within 3 words) does, e.g. "not blocked", "isn't merged".
const QUESTION = /\b(?:let me know|should (?:i|we)|shall (?:i|we)|do you want|would you like|want me to|can you|could you|please (?:confirm|approve|decide|check|reply|answer|choose|pick)|your (?:call|review|approval|input|decision|answer|go-ahead|ok)|[a-z]+'s (?:review|approval|input|decision|answer|go-ahead))\b/i;
const BLOCKED = /\b(?:blocked|blocker|stuck|unable to|can(?:'t|not)|couldn't|no access|needs? (?:you|your|a decision|an? answer|approval|input)|fail(?:s|ed|ing|ures?)?|errors?|exceptions?|broken|broke|crash(?:ed|es|ing)?|tim(?:ed?|ing)[- ]?outs?|rejected|rejection|declined|denied|refused|aborted|cancell?ed|cancell?ation|interrupted|unsuccessful(?:ly)?|(?:did(?:n't| not)|could not|won't|will not|doesn't|does not) (?:succeed|work|pass|finish|complete|start|run|build|deploy|merge)|rolled back|rollback|reverted|gave up|given up|expired|exceeded|conflicts?|down)\b/i;
const OUTCOME = /\b(?:merged|done|completed?|finished|shipped|deployed|released|landed|fixed|resolved|passed|passing|green|succeeded|ready (?:for review|to merge|to ship)|opened (?:a |the |draft |a draft )?(?:pr|pull request)|(?:created|raised|filed) (?:a |the )?(?:pr|pull request)|(?:pr|pull request)(?: #?\d+)? (?:is )?(?:opened|open|up|created|ready))\b/i;
const NEGATION = /\b(?:no|not|nothing|none|never|neither|nor|without|unless)\b|n't/i;
const NEAR_NEGATION = /(?:\b(?:no|not|nothing|none|never|neither|nor|without|unless)\b|n't)(?:\s+\S+){0,2}\s*$/i;
const CONDITIONAL = /\b(?:when|once|until|till|if|as soon as)\b/i; // "I'll report back when it's done" is not an outcome
const clauses = (s) => s.split(/[.!?;](?=\s|$)|,|\n/);
// a "still going" match: some clause opens with it and has no negation anywhere before it
const stillHit = (re, line) => stillClauses(line).some((c) => { const m = c.match(re); return !!m && !NEGATION.test(c.slice(0, m.index)); });
// a guard match: in some clause, not right after a negation (and, for outcomes, not after "when/once/if")
function hits(re, text, { conditional = false } = {}) {
  for (const c of clauses(text)) {
    const g = new RegExp(re.source, "gi"); let m;
    while ((m = g.exec(c))) {
      const before = c.slice(0, m.index);
      if (!NEAR_NEGATION.test(before) && !(conditional && CONDITIONAL.test(before))) return m[0];
    }
  }
  return null;
}
// Every sentence that isn't the "still going" one must be plainly harmless, or the reply is unclear and kept:
//   - work that was only begun ("Pushed the branch", "Started the export", "Rollout started", "Checks are running");
//   - a problem ruled out ("not blocked"), or an outcome that is only not there yet ("the PR isn't merged yet");
//   - a plain "now" or "more soon". Short sentences only, and none that gives a reason or a twist.
const TWIST = /\b(?:because|since|although|though|despite|however|except|instead|without|due to|while|after|before|unless|if|as)\b/i;
const BEGUN = /^\s*(?:(?:i|i've|i have|we|we've|we have|have|also|just|now|then|so|first|still|re-?)\s+)*(?:re-?)?(?:pushed|pushing|started|starting|began|kicked off|triggered|queued|requested|submitted|launched|re-?ran|running(?! (?:out|low|into|behind|late|over)\b)|building|uploading)\b/i;
const GOING = /^\s*(?:\S+\s+){1,5}?(?:(?:is|are|has|have|was|were)\s+)?(?:still\s+|now\s+)?(?:started|running|building|in progress|pending|queued|underway)(?:\s+(?:now|still))?\s*$/i;
const FILLER = /^\s*(?:(?:right )?now|for now|more (?:soon|later)|(?:back|update) (?:soon|shortly))\s*$/i;
function harmless(c) {
  if (!/[a-z0-9]/i.test(c)) return true;
  if (c.trim().split(/\s+/).length > 12) return false;
  if (STILL.some(([, re]) => stillHit(re, c))) return !/\b(?:because|since|although|though|despite|due to|except|without)\b/i.test(c);
  if (NEGATION.test(c)) return !TWIST.test(c) && (new RegExp(BLOCKED.source, "i").test(c) || (/\byet\b/i.test(c) && OUTCOME.test(c)));
  return FILLER.test(c) || (!TWIST.test(c) && (BEGUN.test(c) || GOING.test(c)));
}
const asksSomething = (text) => /\?(?=[\s*_`)"'\]]|$)/.test(text) || QUESTION.test(text);

// -> { still: false, unsure?: "no-reply" } or { still: true, pattern } or { still: false, pattern, unsure: "outcome"|"question"|"blocked"|"unclear" }
function stillWorking(reply) {
  if (typeof reply !== "string" || !reply.trim()) return { still: false, unsure: "no-reply" };
  const text = reply.replace(/[\u2018\u2019\u02BC]/g, "'");
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const edges = [...new Set([lines[0], lines.at(-1)])];
  let pattern = null;
  for (const [name, re] of STILL) if (edges.some((l) => stillHit(re, l))) { pattern = name; break; }
  if (!pattern) return { still: false };
  if (asksSomething(text)) return { still: false, pattern, unsure: "question" };
  if (hits(BLOCKED, text)) return { still: false, pattern, unsure: "blocked" };
  if (hits(OUTCOME, text, { conditional: true })) return { still: false, pattern, unsure: "outcome" };
  if (!stillClauses(text).every(harmless)) return { still: false, pattern, unsure: "unclear" };
  return { still: true, pattern };
}

// ---------- the decision ----------
// info: { titlePrefix: string|null, titleNow: the thread's newest known title, when that may be newer than the event's, reply: the
// run's own last reply (untrimmed) or null, starterExact: false when the starting message was a best guess, openingKept: bool (request.resolved) }
// -> { keep: bool, reason: one word, held?: true (a "still working" skip that the 2-hour timer may send later), notes?: [] }
function decide(e, info = {}) {
  if (e.event === "test") return { keep: true, reason: "test" };
  // a closing goes where its opening went, and nowhere else
  if (e.event === "request.resolved") return info.openingKept ? { keep: true, reason: "resolved" } : { keep: false, reason: "opening-not-sent" };
  if (info.titlePrefix && ![e.title, info.titleNow ?? e.title].every((t) => hasPrefix(t, info.titlePrefix))) return { keep: false, reason: "no-prefix" };
  if (e.event !== "thread.finished") return { keep: true, reason: e.eventKind || "never-filtered" }; // failed, canceled, question, approval
  const who = starter(e.startedBy), notes = who === "unknown" ? ["starter-unknown"] : [];
  // only when the starting message is the run's own (found by its userMessageId), never a best guess
  if (who === "user" && info.starterExact !== false) return { keep: false, reason: "typed-by-user" };
  if (who === "user") notes.push("starter-unknown");
  const s = stillWorking(info.reply);
  const withNotes = (d) => (notes.length ? { ...d, notes } : d);
  if (s.still) return withNotes({ keep: false, reason: "still-working", pattern: s.pattern, held: true });
  if (s.unsure === "no-reply") return withNotes({ keep: true, reason: "no-reply" });
  if (s.unsure) return withNotes({ keep: true, reason: `unsure-${s.unsure}`, pattern: s.pattern });
  return withNotes({ keep: true, reason: "finished" });
}

module.exports = { decide, stillWorking, starter, hasPrefix, STILL };
