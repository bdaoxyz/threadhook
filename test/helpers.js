"use strict";
// Shared test helpers: private temp folders (never inside the repo, never the real threadhook folder) and a local mock
// webhook server that checks each signing style with its own code, written apart from src/sign.js.
const fs = require("fs"), os = require("os"), path = require("path"), http = require("http"), crypto = require("crypto");
// tests only ever talk to 127.0.0.1: never through a proxy that the environment may name
for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NODE_USE_ENV_PROXY"]) delete process.env[k];
process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1,localhost,::1";

// made-up secrets, only ever used against the mock server on 127.0.0.1
const SECRETS = {
  "standard-webhooks": "whsec_" + Buffer.from("made-up-test-key-0123456789abcdef").toString("base64"),
  "github-hmac": "made-up github test secret 0123",
  bearer: "made-up-bearer-test-token-0123456789",
};

function privateDir() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "threadhook-test-")));
  fs.chmodSync(d, 0o700); return d;
}
function writePrivate(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode }); fs.chmodSync(file, mode); return file;
}

const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
// -> true when the request carries a valid signature for this style and secret
function verify(style, secret, headers, raw) {
  if (style === "standard-webhooks") {
    const id = headers["webhook-id"], ts = headers["webhook-timestamp"], sig = headers["webhook-signature"] || "";
    if (!id || !/^\d+$/.test(ts || "") || Math.abs(Date.now() / 1000 - +ts) > 300) return false;
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    const want = "v1," + crypto.createHmac("sha256", key).update(`${id}.${ts}.${raw}`).digest("base64");
    return sig.split(" ").some((s) => same(s, want));
  }
  if (style === "github-hmac") return same(headers["x-hub-signature-256"] || "", "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex"));
  if (style === "bearer") return same(headers.authorization || "", "Bearer " + secret);
  return false;
}

// A mock webhook routine. Each path /<style> checks that style with SECRETS[style]. It records every request, "runs" each
// idempotency key once (processed), and answers with plan.next() if set (a status, or "hang", or "drop" = run it, then cut
// the connection before answering).
async function mockServer() {
  const m = { requests: [], processed: [], plan: [], reject: new Set() }; // reject: idempotency keys always answered 500
  const server = http.createServer((req, res) => {
    let raw = ""; req.setEncoding("utf8"); req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const style = req.url.slice(1).split("?")[0], ok = verify(style, SECRETS[style] || "", req.headers, raw);
      const key = req.headers["idempotency-key"];
      m.requests.push({ style, ok, key, headers: req.headers, body: raw });
      const step = m.reject.has(key) ? 500 : m.plan.length ? m.plan.shift() : null;
      if (step === "hang") return; // never answers: the client times out
      if (!ok) { res.writeHead(401); return res.end("bad signature"); }
      if (typeof step === "number" && step >= 300) { res.writeHead(step, step === 429 ? { "retry-after": "1" } : {}); return res.end(step === 429 ? "rate limit" : "nope"); }
      if (!m.processed.some((p) => p.key === key)) m.processed.push({ key, event: JSON.parse(raw) });
      if (step === "drop") return req.socket.destroy();
      res.writeHead(200); res.end("ok");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  m.port = server.address().port;
  m.url = (style) => `http://127.0.0.1:${m.port}/${style}`;
  m.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return m;
}

// bots.json + one secret file per style, in a private folder. -> { dir, botsFile }
function botsSetup(dir, mock, { secrets = SECRETS, names = { "standard-webhooks": "sw", "github-hmac": "gh", bearer: "bearer" } } = {}) {
  const bots = {};
  for (const [style, name] of Object.entries(names)) {
    const secretFile = writePrivate(path.join(dir, "secrets", name), secrets[style] + "\n");
    bots[name] = { url: mock.url(style), auth: style, ...(style === "bearer" ? {} : { secretFile }) }; // older files name the file; newer ones don't
  }
  const botsFile = writePrivate(path.join(dir, "bots.json"), JSON.stringify({ version: 1, allowedHosts: ["127.0.0.1"], bots }));
  return { dir, botsFile };
}

module.exports = { SECRETS, privateDir, writePrivate, verify, mockServer, botsSetup };
