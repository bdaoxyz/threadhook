// Reading JSON without ever repeating it: Node's own JSON errors quote the text around the mistake, which can be a webhook address,
// a secret or a message. Every error from here says only where it is.
"use strict";

// -> the parsed value; throws "<what> is not valid JSON (line L, column C)" with this code
function parseJson(text, what, code = "BAD_JSON") {
  try { return JSON.parse(text); }
  catch (err) {
    const m = /position (\d+)/.exec(err.message), before = m && String(text).slice(0, +m[1]).split("\n");
    throw Object.assign(new Error(`${what} is not valid JSON${before ? ` (line ${before.length}, column ${before.at(-1).length + 1})` : ""}`), { code });
  }
}

module.exports = { parseJson };
