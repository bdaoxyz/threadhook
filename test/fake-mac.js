"use strict";
// A pretend Mac for the install tests: a temp home folder whose PATH holds only stand-ins, so the real launchctl and the real t3
// command can't be reached whatever a test does (launchctl acts on the user, not on $HOME, so a temp home alone isn't enough).
//   launchctl  keeps the "loaded" agent in a file; bootstrap really runs the program the plist names, and restarts it like launchd
//   t3         auth session issue / list / revoke over a JSON file, with another tool's session already in it
//   T3 server  the few answers threadhook needs, on 127.0.0.1, accepting only tokens the t3 stand-in gave
// Every call to either command is written to calls.log.
const fs = require("fs"), path = require("path"), http = require("http"), crypto = require("crypto"), { spawn } = require("child_process");
const { SECRETS, privateDir, writePrivate, botsSetup } = require("./helpers");

const REPO = path.join(__dirname, ".."), PROJECT = "sample-project";
const LAUNCHCTL = `
const fs = require("fs"), path = require("path"), { spawn, execFileSync } = require("child_process");
const D = __dirname, F = path.join(D, "agent.json"), a = process.argv.slice(2);
if (a[0] !== "supervise") fs.appendFileSync(path.join(D, "calls.log"), "launchctl " + a.join(" ") + "\\n");
const st = () => { try { return JSON.parse(fs.readFileSync(F, "utf8")); } catch { return null; } };
if (a[0] === "print") { const s = st(); if (!s) { console.error("Could not find service"); process.exit(113); } console.log("state = running\\n\\tpid = " + s.pid + "\\n"); }
else if (a[0] === "bootout") { const s = st(); if (!s) process.exit(3); process.kill(s.sup, "SIGTERM"); }
else if (a[0] === "bootstrap") {
  if (fs.existsSync(path.join(D, "refuse-bootstrap"))) { console.error("Bootstrap failed: 5: Input/output error"); process.exit(5); }
  if (st()) { console.error("Bootstrap failed: 37: already loaded"); process.exit(37); }
  const c = spawn(process.execPath, [__filename, "supervise", a[2]], { detached: true, stdio: "ignore" }); c.unref();
  const t = Date.now(); while (!st() && Date.now() - t < 5000) execFileSync("/bin/sleep", ["0.05"]);
} else if (a[0] === "supervise") {
  const p = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", a[1]], { encoding: "utf8" }));
  let child, stopping = false;
  const up = () => { if (stopping) { fs.unlinkSync(F); process.exit(0); } // told to stop between two runs
    child = spawn(p.ProgramArguments[0], p.ProgramArguments.slice(1), { cwd: p.WorkingDirectory, stdio: ["ignore", "ignore", fs.openSync(p.StandardErrorPath, "a", 0o600)],
      env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...p.EnvironmentVariables } });
    fs.writeFileSync(F, JSON.stringify({ sup: process.pid, pid: child.pid }));
    child.on("exit", () => { if (stopping) { fs.unlinkSync(F); process.exit(0); } setTimeout(up, 200); }); };
  process.on("SIGTERM", () => { stopping = true; child.kill("SIGTERM"); });
  up();
}`;
const T3 = `
const fs = require("fs"), path = require("path"), D = __dirname, F = path.join(D, "sessions.json"), a = process.argv.slice(2);
fs.appendFileSync(path.join(D, "calls.log"), "t3 " + a.join(" ") + "\\n");
if (fs.existsSync(path.join(D, "slow-t3"))) require("child_process").execFileSync("/bin/sleep", ["3"]);
const l = JSON.parse(fs.readFileSync(F, "utf8")), cmd = a.slice(0, 3).join(" ");
if (cmd === "auth session list") console.log(JSON.stringify(l.map(({ token, ...s }) => s)));
else if (cmd === "auth session issue") {
  if (fs.existsSync(path.join(D, "refuse-issue"))) { console.error("the database is locked"); process.exit(1); }
  const n = l.length + 1, token = "made-up-t3-login-" + n + "-0123456789abcdef";
  l.push({ sessionId: "made-up-session-" + n, client: { label: a[a.indexOf("--label") + 1], deviceType: "bot" }, scopes: [a[a.indexOf("--scope") + 1]], expiresAt: new Date(Date.now() + 90 * 864e5).toISOString(), token });
  fs.writeFileSync(F, JSON.stringify(l)); console.log(token);
} else if (cmd === "auth session revoke") { fs.writeFileSync(F, JSON.stringify(l.filter((s) => s.sessionId !== a[3]))); }
else process.exit(2);`;

async function t3Server(sessionsFile, projects = [{ id: PROJECT, title: "Sample project" }]) {
  const S = { threads: [], projections: {}, sockets: new Set() };
  const allowed = (req) => JSON.parse(fs.readFileSync(sessionsFile, "utf8")).some((s) => s.token && req.headers.authorization === `Bearer ${s.token}`);
  const server = http.createServer((req, res) => {
    if (!req.url.startsWith("/api/")) { res.writeHead(200); return res.end(); }
    if (!allowed(req)) { res.writeHead(401); return res.end(); }
    const p = S.projections[decodeURIComponent(req.url.split("/").pop())];
    res.writeHead(p ? 200 : 404, { "content-type": "application/json" }); res.end(p ? JSON.stringify({ projection: p }) : "");
  });
  const frame = (o) => { const b = Buffer.from(JSON.stringify(o)), h = b.length < 126 ? Buffer.from([0x81, b.length]) : b.length < 65536 ? Buffer.from([0x81, 126, b.length >> 8, b.length & 255]) : null; if (!h) throw new Error("frame too big"); return Buffer.concat([h, b]); };
  const chunk = (...values) => frame({ _tag: "Chunk", requestId: "1", values });
  server.on("upgrade", (req, sock) => {
    sock.on("error", () => {});
    if (!allowed(req)) return sock.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sock.once("data", () => { S.sockets.add(sock); sock.write(chunk({ kind: "snapshot", snapshot: { threads: S.threads, projects } })); }); // its first message is the subscribe request
    sock.on("close", () => S.sockets.delete(sock));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  S.port = server.address().port; S.send = (v) => { for (const s of S.sockets) s.write(chunk(v)); };
  S.close = () => new Promise((r) => { for (const s of S.sockets) s.destroy(); server.closeAllConnections(); server.close(r); });
  return S;
}

// a pretend Mac with good settings for one live route, "sw", owning PROJECT. t: the test, for cleaning up
async function fakeMac(t, mock) {
  const home = privateDir(), bin = path.join(home, "stand-ins"), base = path.join(home, "Library", "Application Support", "threadhook");
  fs.mkdirSync(bin); fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  const script = (file, text) => { fs.writeFileSync(`${file}.js`, text); fs.writeFileSync(file, `#!/bin/sh\nexec '${process.execPath}' '${file}.js' "$@"\n`, { mode: 0o755 }); };
  script(path.join(bin, "launchctl"), LAUNCHCTL); script(path.join(bin, "t3"), T3); fs.symlinkSync("/bin/ps", path.join(bin, "ps"));
  fs.symlinkSync(path.join(bin, "t3"), path.join(home, ".local", "bin", "t3"));
  const sessions = path.join(bin, "sessions.json"); fs.writeFileSync(sessions, JSON.stringify([{ sessionId: "other-tool", client: { label: "threadhook" }, scopes: ["orchestration:read", "orchestration:operate"], expiresAt: "2099-01-01T00:00:00.000Z" }]));
  const server = await t3Server(sessions);
  writePrivate(path.join(home, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ host: "127.0.0.1", port: server.port }));
  botsSetup(base, mock);
  const routes = (o = { sw: { match: [{ project: PROJECT }], live: true } }) => writePrivate(path.join(base, "routes.json"), JSON.stringify({ version: 1, titlePrefix: "[GB]", routes: o }));
  routes();
  const m = { home, bin, base, server, routes, sessions: () => JSON.parse(fs.readFileSync(sessions, "utf8")), plist: path.join(home, "Library", "LaunchAgents", "io.threadhook.agent.plist"),
    log: path.join(home, "Library", "Logs", "threadhook", "threadhook.log"),
    calls: () => { try { return fs.readFileSync(path.join(bin, "calls.log"), "utf8").split("\n").filter(Boolean); } catch { return []; } },
    changes: () => m.calls().filter((c) => !/^launchctl print|^t3 auth session list/.test(c)), // calls that change something
    agent: () => { try { return JSON.parse(fs.readFileSync(path.join(bin, "agent.json"), "utf8")); } catch { return null; } },
    env: {}, // extra environment for cli()
    cli: (...args) => new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(REPO, "bin", "threadhook"), ...args], { env: { HOME: home, PATH: bin, ...m.env }, cwd: home });
      let out = ""; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d)); c.stdin.end();
      c.on("close", (status) => resolve({ status, out }));
    }),
    // every file under the home folder: path -> contents (what a leak check and a "nothing changed" check read)
    tree: () => { const o = {}; const walk = (d) => { for (const n of fs.readdirSync(d)) { const f = path.join(d, n), s = fs.lstatSync(f); if (s.isDirectory()) { o[path.relative(home, f) + "/"] = (s.mode & 0o777).toString(8); walk(f); } else if (s.isFile()) o[path.relative(home, f)] = fs.readFileSync(f, "latin1"); } }; walk(home); return o; } };
  t.after(async () => { const a = m.agent(); if (a) { try { process.kill(a.sup, "SIGTERM"); } catch {} for (let i = 0; i < 100 && m.agent(); i++) await new Promise((r) => setTimeout(r, 50)); } await server.close(); });
  return m;
}
async function until(fn, what, ms = 15000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 50)); } }

module.exports = { fakeMac, until, PROJECT, REPO, SECRETS };
