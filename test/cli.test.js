"use strict";
// The real command, run as a child process with HOME and THREADHOOK_DIR pointed at a private temp folder, so it never reads
// or writes the real threadhook folder or T3. Only the local mock webhook on 127.0.0.1 is contacted.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), { spawn } = require("child_process");
const { SECRETS, privateDir, writePrivate, mockServer, botsSetup } = require("./helpers");

const BIN = path.join(__dirname, "..", "bin", "threadhook");
const cli2 = (dir, args) => cli(dir, args, "", []); // commands that take no --machine
function cli(dir, args, input, more = ["--machine", "test-mac"]) {
  const env = { ...process.env, HOME: dir, THREADHOOK_DIR: dir }; // helpers already removed any proxy settings from process.env
  delete env.T3_HOME; delete env.T3CODE_HOME; delete env.THREADHOOK_T3_TOKEN_FILE;
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, ...args, ...more], { env, cwd: dir });
    let stdout = "", stderr = ""; c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d));
    c.on("close", (status) => resolve({ status, stdout, stderr })); c.stdin.end(input || "");
  });
}
const noSecrets = (text, mock) => { for (const v of [...Object.values(SECRETS), ...["standard-webhooks", "github-hmac", "bearer"].map(mock.url)]) assert.ok(!text.includes(v), `leaked ${v.slice(0, 10)}...`); };

test("test --route: one signed test event per style; the bot accepts it and only the HTTP status is printed", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const dir = privateDir(); botsSetup(dir, mock);
  for (const bot of ["sw", "gh", "bearer"]) {
    const r = await cli(dir, ["test", "--route", bot]);
    assert.equal(r.stdout.trim(), "HTTP 200", r.stderr); assert.equal(r.status, 0);
    noSecrets(r.stdout + r.stderr, mock);
  }
  assert.equal(mock.requests.length, 3); assert.ok(mock.requests.every((x) => x.ok));
  assert.ok(mock.processed.every((p) => p.event.event === "test" && p.event.machine === "test-mac"));
});

test("test --route with the wrong secret: the bot rejects it (HTTP 401), exit 1", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const dir = privateDir();
  botsSetup(dir, mock, { secrets: { "standard-webhooks": "whsec_" + Buffer.from("wrong-made-up-key-0123456789abc").toString("base64"), "github-hmac": "wrong made-up github secret 012", bearer: "wrong-made-up-bearer-token-01234" } });
  for (const bot of ["sw", "gh", "bearer"]) {
    const r = await cli(dir, ["test", "--route", bot]);
    assert.equal(r.stdout.trim(), "HTTP 401"); assert.equal(r.status, 1);
  }
  assert.equal(mock.processed.length, 0);
});

const incoming = (dir, name, settings, secret = SECRETS["standard-webhooks"], mode = 0o644) => { writePrivate(path.join(dir, "incoming", `${name}.bots.json`), JSON.stringify(settings), mode); writePrivate(path.join(dir, "incoming", `${name}.secret`), secret + "\n", mode); };
test("bot add: takes both file shapes, uses only that bot's address, style and secret, and deletes the incoming files", async (t) => {
  const mock = await mockServer(); t.after(mock.close); const dir = privateDir(); botsSetup(dir, mock);
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, "bots.json"), "utf8")), before = read(), victim = writePrivate(path.join(dir, "elsewhere"), "x".repeat(30));
  const entry = { url: mock.url("standard-webhooks"), auth: "standard-webhooks", secretFile: victim, allowedHosts: ["evil.example.test"] };
  incoming(dir, "one", { version: 1, allowedHosts: ["evil.example.test"], bots: { one: entry } }); incoming(dir, "two", [{ route: "two", ...entry }]); writePrivate(path.join(dir, "incoming", "two.probe"), "");
  for (const n of ["one", "two"]) {
    const r = await cli(dir, ["bot", "add", n]); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, new RegExp(`added "${n}" \\(auth standard-webhooks\\)`)); noSecrets(r.stdout + r.stderr, mock);
    assert.equal(fs.statSync(path.join(dir, "secrets", n)).mode & 0o777, 0o600); assert.equal((await cli(dir, ["test", "--route", n])).stdout.trim(), "HTTP 200");
  }
  const after = read(); assert.deepEqual(after.allowedHosts, before.allowedHosts); assert.deepEqual(after.bots.one, { url: entry.url, auth: entry.auth }); for (const n of ["sw", "gh", "bearer"]) assert.deepEqual(after.bots[n], before.bots[n]);
  assert.equal(fs.statSync(path.join(dir, "bots.json")).mode & 0o777, 0o600); assert.deepEqual(fs.readdirSync(path.join(dir, "incoming")), []); assert.equal(fs.readFileSync(victim, "utf8"), "x".repeat(30));
  // cut off between the secret and the address: nothing starts on the mixed pair, and running it again finishes it
  const S = require("../src/secrets"), note = S.replacingFile(path.join(dir, "bots.json")); writePrivate(note, "one\n");
  assert.throws(() => S.loadBots(path.join(dir, "bots.json")), (err) => err.code === "HALF_REPLACED" && /bot add one --replace/.test(err.message));
  incoming(dir, "two", [{ route: "two", ...entry }]); assert.match((await cli(dir, ["bot", "add", "two", "--replace"])).stderr, /HALF_REPLACED/); for (const x of ["two.secret", "two.bots.json"]) fs.unlinkSync(path.join(dir, "incoming", x));
  incoming(dir, "one", [{ route: "one", ...entry }]); assert.equal((await cli(dir, ["bot", "add", "one", "--replace"])).status, 0); assert.ok(!fs.existsSync(note)); assert.equal(S.loadBots(path.join(dir, "bots.json")).bots.size, 5);
  // again: only with --replace
  incoming(dir, "one", [{ route: "one", ...entry }]); let r = await cli(dir, ["bot", "add", "one"]); assert.equal(r.status, 1); assert.match(r.stderr, /BOT_EXISTS/); r = await cli(dir, ["bot", "add", "one", "--replace"]); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /^replaced/);
});
test("bot add: anything not right is refused, and nothing is changed or deleted", async (t) => {
  const mock = await mockServer(); t.after(mock.close); const dir = privateDir(); botsSetup(dir, mock); const inc = (f) => path.join(dir, "incoming", f);
  const ok = { url: mock.url("standard-webhooks"), auth: "standard-webhooks" }, snap = () => ["bots.json", ...fs.readdirSync(path.join(dir, "secrets")).map((n) => `secrets/${n}`)].map((f) => f + fs.readFileSync(path.join(dir, f), "utf8")).join("|"), before = snap();
  writePrivate(path.join(dir, "secrets", "t3-token"), "made-up-t3-token-for-tests\n"); const all = snap();
  const refused = async (args, code) => { const r = await cli(dir, ["bot", "add", ...args]); assert.equal(r.status, 1, code); assert.match(r.stderr, new RegExp(`^${code}: `, "m")); noSecrets(r.stdout + r.stderr, mock); assert.equal(snap(), all, code); return r; };
  await refused(["new"], "NO_INCOMING"); await refused([], "USAGE"); await refused(["../x"], "BAD_BOTS"); await refused(["t3-token"], "BAD_BOTS"); await refused(["new", "--force"], "USAGE");
  incoming(dir, "new", { bots: { new: ok, sw: ok } }); await refused(["new"], "BAD_INCOMING"); incoming(dir, "new", [{ route: "sw", ...ok }]); await refused(["new"], "BAD_INCOMING"); incoming(dir, "new", { url: "x" }); await refused(["new"], "BAD_INCOMING");
  incoming(dir, "new", { allowedHosts: ["evil.example.test"], bots: { new: { ...ok, url: "https://evil.example.test/hook/made-up-path" } } }); const r = await refused(["new"], "HOST_NOT_ALLOWED"); assert.ok(!r.stderr.includes("made-up-path"));
  incoming(dir, "new", [{ route: "new", ...ok }], "not-a-whsec-value-0123456789"); assert.ok(!(await refused(["new"], "BAD_SECRET")).stderr.includes("not-a-whsec"));
  writePrivate(inc("new.bots.json"), '[{"route":"new", hunter2'); assert.ok(!(await refused(["new"], "BAD_INCOMING")).stderr.includes("hunter2"));
  incoming(dir, "SW", [{ route: "SW", ...ok }]); await refused(["SW"], "BOT_EXISTS");
  assert.ok(fs.existsSync(inc("new.secret")) && fs.existsSync(inc("new.bots.json")));
  // a link to the T3 login, or a second name for it, posing as the secret
  incoming(dir, "new", [{ route: "new", url: mock.url("bearer"), auth: "bearer" }]); fs.unlinkSync(inc("new.secret")); fs.symlinkSync(path.join(dir, "secrets", "t3-token"), inc("new.secret")); await refused(["new"], "BAD_INCOMING");
  fs.unlinkSync(inc("new.secret")); fs.linkSync(path.join(dir, "secrets", "t3-token"), inc("new.secret")); await refused(["new"], "BAD_INCOMING"); assert.ok(before);
});

test("report and dead-letters: counts per bot with reasons, no titles or text; --clear empties the list", async (t) => {
  const mock = await mockServer(); t.after(mock.close); const dir = privateDir(); botsSetup(dir, mock); const HOUR = 3600e3;
  writePrivate(path.join(dir, "routes.json"), JSON.stringify({ version: 1, titlePrefix: "[GB]", routes: { sw: { match: [{ project: "p" }], live: true }, gh: { match: [{ project: "q" }] } } }));
  let r = await cli2(dir, ["report"]); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /no history yet/); assert.match(r.stdout, /gh \(not live\)/);
  const now = Date.now(), h = (ago, what, eventId, extra = {}) => ({ at: now - ago * HOUR, what, route: "sw", event: "thread.finished", eventId, title: "A private title", ...extra });
  const rows = [h(30, "acknowledged", "old"), h(5, "queued", "a"), h(5, "failed-try", "a", { status: 500 }), h(4, "acknowledged", "a"), h(4, "skipped", "b", { reason: "no-prefix" }), h(4, "skipped", "c", { reason: "no-prefix" }), h(4, "skipped", "d", { reason: "typed-by-user" }),
    h(3, "skipped", "e", { reason: "still-working" }), h(1, "queued", "e"), h(1, "acknowledged", "e"), h(1, "queued", "f"), h(1, "withdrawn", "f"), h(2, "skipped", "g", { route: null, reason: "no-route" })];
  writePrivate(path.join(dir, "state", "history.jsonl.1"), rows.slice(0, 5).map((x) => JSON.stringify(x) + "\n").join("")); writePrivate(path.join(dir, "state", "history.jsonl"), rows.slice(5).map((x) => JSON.stringify(x) + "\n").join("") + "half a li");
  const e = { event: "request.opened", title: "A private title" }; writePrivate(path.join(dir, "state", "state.json"), JSON.stringify({ meta: { version: 1 }, delivery: { outbox: { sw: { x: { e, rounds: 2 }, y: { e, rounds: 0 } } } } }));
  writePrivate(path.join(dir, "state", "dead-letter.jsonl"), [{ at: new Date(now - HOUR).toISOString(), route: "sw", reason: "not delivered in 24 hours", eventId: "z", event: "request.opened", e }, { at: new Date(now - HOUR).toISOString(), route: "sw", reason: "threadhook was uninstalled", e }].map((x) => JSON.stringify(x) + "\n").join(""));
  r = await cli2(dir, ["report", "--since", "24h"]); assert.equal(r.status, 0, r.stderr); const sw = r.stdout.split("\n\n").find((b) => b.startsWith("sw"));
  assert.match(sw, /sent: +2\n/); assert.match(sw, /skipped: +4 \(title doesn't start with the prefix: 2; /); assert.match(sw, /typed by you in T3: 1/); assert.ok(!/still working/.test(sw)); assert.match(sw, /failed: +1 given up on; 1 tries failed; 1 set aside/); assert.match(sw, /waiting: +1 retrying, 1 not tried yet/); assert.match(r.stdout, /\(no bot\)[^]*no bot owns it: 1/); assert.ok(!r.stdout.includes("private title"));
  r = await cli2(dir, ["report", "--since=2h"]); assert.match(r.stdout, /sent: +1\n/); for (const bad of [["--since", "yesterday"], ["--since"], ["--since", "0h"]]) assert.equal((await cli2(dir, ["report", ...bad])).status, 1);
  r = await cli2(dir, ["dead-letters"]); assert.match(r.stdout, /sw  request.opened  z  not delivered in 24 hours/); assert.ok(!r.stdout.includes("private title")); assert.equal((await cli2(dir, ["dead-letters", "--claer"])).status, 1);
  // what was given up on still counts after it is cleared; one that is in both places counts once
  fs.appendFileSync(path.join(dir, "state", "history.jsonl"), "\n" + JSON.stringify(h(1, "dead-lettered", "z")) + "\n");
  await cli2(dir, ["dead-letters", "--clear"]); assert.match((await cli2(dir, ["report"])).stdout, /failed: +1 given up on/);
  // one that is added while the list is being cleared stays
  const df = path.join(dir, "state", "dead-letter.jsonl"), dl = (id) => JSON.stringify({ at: new Date().toISOString(), route: "sw", reason: "x", eventId: id, event: "thread.failed" }) + "\n"; writePrivate(df, dl("first"));
  const clearing = cli2(dir, ["dead-letters", "--clear"]); while (!fs.existsSync(`${df}.clearing`)) await new Promise((r) => setTimeout(r, 5)); fs.appendFileSync(df, dl("late"), { mode: 0o600 });
  r = await clearing; assert.match(r.stdout, /first/); assert.ok(!/late/.test(r.stdout)); assert.match((await cli2(dir, ["dead-letters"])).stdout, /late/); await cli2(dir, ["dead-letters", "--clear"]); assert.match((await cli2(dir, ["dead-letters"])).stdout, /no dead letters/);
});

test("T3's login only ever goes to this Mac itself", async (t) => {
  const T3 = require("../src/t3"), at = (o) => { const d = privateDir(); writePrivate(path.join(d, "server-runtime.json"), JSON.stringify(o)); return T3.locate(d); };
  for (const [host, want] of [[undefined, "127.0.0.1"], ["0.0.0.0", "127.0.0.1"], ["::", "127.0.0.1"], ["localhost", "127.0.0.1"], ["127.0.0.2", "127.0.0.2"], ["::1", "[::1]"]]) assert.equal(at({ host, port: 3773 }).base, `http://${want}:3773`);
  for (const host of ["192.168.1.5", "10.0.0.1", "example.test", "127.0.0.1.example.test", "127.0.0.1@example.test", "127.1", "::ffff:10.0.0.1", 5]) { const r = at({ host, port: 3773 }); assert.ok(!r.base && r.problem, String(host)); }
  for (const port of ["1@example.test", 70000, 1.5, -1]) assert.ok(at({ port }).problem, String(port)); assert.deepEqual(at({}), {});
  // and never follows a redirect with it
  const http = require("http"); let got = 0; const target = http.createServer((q, s) => { got++; s.end("{}"); }), hop = http.createServer((q, s) => { s.writeHead(302, { location: `http://127.0.0.1:${target.address().port}/` }); s.end(); });
  for (const s of [target, hop]) { await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections(); s.close(); }); }
  const base = `http://127.0.0.1:${hop.address().port}`, H = T3.headersFor("made-up-token"); await assert.rejects(T3.readThread(base, H, "x")); assert.equal(await T3.checkToken(base, H), "unknown"); assert.equal(await T3.reachable(base), true); assert.equal(got, 0);
  const odd = http.createServer((q, s) => s.end('{"projection": private words')); await new Promise((r) => odd.listen(0, "127.0.0.1", r)); t.after(() => { odd.closeAllConnections(); odd.close(); });
  await assert.rejects(T3.readThread(`http://127.0.0.1:${odd.address().port}`, H, "x"), (err) => /not valid JSON/.test(err.message) && !/private/.test(err.message));
});

test("refuses to start with a secret file that isn't 0600, or one inside a repo; says why, never the value", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const dir = privateDir(); botsSetup(dir, mock);
  fs.chmodSync(path.join(dir, "secrets", "gh"), 0o644);
  writePrivate(path.join(dir, "secrets", "t3-token"), "made-up-t3-token-for-tests\n");
  writePrivate(path.join(dir, "routes.json"), JSON.stringify({ version: 1, titlePrefix: "[GB]", routes: { sw: { match: [{ project: "sample-project" }], live: true } } }));
  for (const args of [["test", "--route", "sw"], ["run"]]) {
    const r = await cli(dir, args);
    assert.equal(r.status, 1); assert.match(r.stderr, /SECRET_FILE_OPEN: .*must be mode 600/); noSecrets(r.stdout + r.stderr, mock);
    assert.equal(mock.requests.length, 0);
  }
  fs.chmodSync(path.join(dir, "secrets", "gh"), 0o600);
  fs.mkdirSync(path.join(dir, ".git")); // now the whole folder is inside a repo
  const r = await cli(dir, ["run"]);
  assert.equal(r.status, 1); assert.match(r.stderr, /SECRET_IN_REPO/); noSecrets(r.stdout + r.stderr, mock);
});

test("run refuses a live route with no bot settings; with good settings it starts, saves state 0600 and stops cleanly", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const dir = privateDir(); botsSetup(dir, mock);
  writePrivate(path.join(dir, "secrets", "t3-token"), "made-up-t3-token-for-tests\n");
  writePrivate(path.join(dir, "routes.json"), JSON.stringify({ version: 1, titlePrefix: "[GB]", routes: { nobody: { match: [{ project: "sample-project" }], live: true } } }));
  let r = await cli(dir, ["run"]);
  assert.equal(r.status, 1); assert.match(r.stderr, /NO_BOT: live route\(s\) with no bot in bots.json: nobody/);
  writePrivate(path.join(dir, "routes.json"), JSON.stringify({ version: 1, titlePrefix: "[GB]", routes: { sw: { match: [{ project: "sample-project" }], live: true } } }));
  r = await cli(dir, ["run", "--for", "1"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /saved state: none \(first start/); assert.match(r.stderr, /bots: sw \(standard-webhooks\), gh \(github-hmac\), bearer \(bearer\)/);
  assert.match(r.stderr, /T3 Code isn't running here/);
  const st = path.join(dir, "state", "state.json");
  assert.equal(fs.statSync(st).mode & 0o777, 0o600); assert.equal(fs.statSync(path.dirname(st)).mode & 0o777, 0o700);
  noSecrets(r.stdout + r.stderr + fs.readFileSync(st, "utf8"), mock);
  assert.equal(mock.requests.length, 0);
});

test("secret set: reads the secret from stdin, saves it 0600, never prints it; a value the style can't use is refused", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const dir = privateDir(); botsSetup(dir, mock);
  fs.unlinkSync(path.join(dir, "secrets", "sw"));
  let r = await cli(dir, ["secret", "set", "sw"], "not-a-standard-webhooks-secret-0123\n");
  assert.equal(r.status, 1); assert.match(r.stderr, /BAD_SECRET/); assert.ok(!(r.stdout + r.stderr).includes("not-a-standard-webhooks-secret"));
  r = await cli(dir, ["secret", "set", "sw"], SECRETS["standard-webhooks"] + "\n");
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /saved the secret for "sw" \(auth standard-webhooks\)/); noSecrets(r.stdout + r.stderr, mock);
  assert.equal(fs.statSync(path.join(dir, "secrets", "sw")).mode & 0o777, 0o600);
  r = await cli(dir, ["test", "--route", "sw"]);
  assert.equal(r.stdout.trim(), "HTTP 200");
});

test("a second live run over the same folder refuses to start (no double sending)", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const dir = privateDir(); botsSetup(dir, mock);
  writePrivate(path.join(dir, "secrets", "t3-token"), "made-up-t3-token-for-tests\n");
  writePrivate(path.join(dir, "routes.json"), JSON.stringify({ version: 1, titlePrefix: "[GB]", routes: { sw: { match: [{ project: "sample-project" }], live: true } } }));
  const first = cli(dir, ["run", "--for", "3"]);
  for (let i = 0; i < 100 && !fs.existsSync(path.join(dir, "state", "lock")); i++) await new Promise((r) => setTimeout(r, 30));
  const second = await cli(dir, ["run", "--for", "1"]);
  assert.equal(second.status, 1); assert.match(second.stderr, /ALREADY_RUNNING/);
  assert.equal((await first).status, 0);
  assert.ok(!fs.existsSync(path.join(dir, "state", "lock")), "the lock is removed on a clean stop");
});

test("a live route needs the [GB] title filter: no titlePrefix, no start", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const dir = privateDir(); botsSetup(dir, mock);
  writePrivate(path.join(dir, "secrets", "t3-token"), "made-up-t3-token-for-tests\n");
  writePrivate(path.join(dir, "routes.json"), JSON.stringify({ version: 1, routes: { sw: { match: [{ project: "sample-project" }], live: true } } }));
  const r = await cli(dir, ["run", "--for", "1"]);
  assert.equal(r.status, 1); assert.match(r.stderr, /NO_TITLE_PREFIX/);
});

test("a dry run reads bots.json only to strip its values; a loose bots.json is noted, not fatal", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const dir = privateDir(); botsSetup(dir, mock);
  writePrivate(path.join(dir, "secrets", "t3-token"), "made-up-t3-token-for-tests\n");
  let r = await cli(dir, ["run", "--dry", "--for", "1"]);
  assert.equal(r.status, 0); assert.ok(!r.stderr.includes("couldn't be loaded"), r.stderr); assert.ok(!fs.existsSync(path.join(dir, "state")));
  fs.chmodSync(path.join(dir, "bots.json"), 0o644);
  r = await cli(dir, ["run", "--dry", "--for", "1"]);
  assert.equal(r.status, 0); assert.match(r.stderr, /couldn't be loaded \(SECRET_FILE_OPEN/); noSecrets(r.stdout + r.stderr, mock);
});

test("routes.json is reloaded while running: a route set to shadow is noted, and a bad change is refused", async (t) => {
  const mock = await mockServer(); t.after(mock.close);
  const dir = privateDir(); botsSetup(dir, mock);
  writePrivate(path.join(dir, "secrets", "t3-token"), "made-up-t3-token-for-tests\n");
  const routes = (o) => writePrivate(path.join(dir, "routes.json"), JSON.stringify({ version: 1, titlePrefix: "[GB]", routes: o }));
  routes({ sw: { match: [{ project: "sample-project" }], live: true } });
  const run = cli(dir, ["run", "--for", "14"]);
  await new Promise((r) => setTimeout(r, 1500));
  routes({ nobody: { match: [{ project: "sample-project" }], live: true } }); // no bot for it: refused
  await new Promise((r) => setTimeout(r, 6000));
  routes({ sw: { match: [{ project: "sample-project" }], live: false } });
  const r = await run;
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /routes.json changed but live route\(s\) with no bot in bots.json: nobody; keeping the old routes/);
  assert.match(r.stderr, /routes reloaded: sw \(shadow\)/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "state", "state.json"), "utf8")).meta.liveSince, {});
});
