// Signing a request to a bot's webhook routine. Three styles, chosen per bot in bots.json ("auth"):
//   standard-webhooks  webhook-id / webhook-timestamp / webhook-signature: "v1," + base64 HMAC-SHA256 over "id.timestamp.body",
//                      keyed with the base64-decoded part of the secret after "whsec_". The secret never travels.
//   github-hmac        X-Hub-Signature-256: "sha256=" + hex HMAC-SHA256 over the body, keyed with the secret's bytes.
//   bearer             Authorization: Bearer <secret>. The secret travels on every request (the fallback).
// Every style also sends Idempotency-Key = the event id, the same on every retry, so a receiver can drop a repeat.
// Nothing here logs; callers must never log the headers this returns.
"use strict";
const crypto = require("crypto");

const STYLES = ["standard-webhooks", "github-hmac", "bearer"];
const bad = (msg) => { throw Object.assign(new Error(msg), { code: "BAD_SECRET" }); };

// -> the key material for a style; throws BAD_SECRET with a message that never holds the value
function keyFor(style, secret) {
  if (!STYLES.includes(style)) bad(`auth must be one of ${STYLES.join(", ")}`);
  if (typeof secret !== "string" || !secret.trim()) bad("the secret is empty");
  secret = secret.replace(/\r?\n$/, ""); // a file's trailing line break is not part of the secret
  if (/[\r\n]/.test(secret)) bad("the secret has a line break inside it");
  if (style === "bearer" && /\s/.test(secret)) bad("a bearer secret can't have spaces");
  if (style !== "standard-webhooks") { if (secret.length < 16) bad("the secret is shorter than 16 characters"); return Buffer.from(secret, "utf8"); }
  if (!secret.startsWith("whsec_")) bad('a standard-webhooks secret starts with "whsec_"');
  const b64 = secret.slice("whsec_".length);
  // Node's decoder skips characters it doesn't know, so check the text is real base64 first
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) bad('the part after "whsec_" is not valid base64');
  const key = Buffer.from(b64, "base64");
  if (key.length < 16 || key.toString("base64") !== b64) bad('the part after "whsec_" is not valid base64 (or decodes to under 16 bytes)');
  return key;
}

const hmac = (key, data) => crypto.createHmac("sha256", key).update(data);

// -> the headers to add for one attempt. body is the exact string that will be sent. now: ms (a fresh timestamp each attempt,
// since receivers reject old ones; the id stays the same).
function signHeaders(style, key, { id, body, now = Date.now() }) {
  if (typeof body !== "string") throw new Error("sign: body must be the exact string sent");
  const h = { "idempotency-key": id };
  if (style === "standard-webhooks") {
    const ts = String(Math.floor(now / 1000));
    return { ...h, "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": "v1," + hmac(key, `${id}.${ts}.${body}`).digest("base64") };
  }
  if (style === "github-hmac") return { ...h, "x-hub-signature-256": "sha256=" + hmac(key, body).digest("hex") };
  if (style === "bearer") return { ...h, authorization: "Bearer " + key.toString("utf8") };
  throw new Error(`sign: unknown style ${style}`);
}

module.exports = { STYLES, keyFor, signHeaders };
