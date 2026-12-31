"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const S = require("../src/secrets");
const { clean } = require("../src/redact");
const { SECRETS, privateDir, writePrivate } = require("./helpers");

const bots = (dir, b, allowedHosts = ["127.0.0.1"]) => writePrivate(path.join(dir, "bots.json"), JSON.stringify({ version: 1, allowedHosts, bots: b }));
const code = (c) => (err) => err.code === c;

test("a private secret file loads; its value and the URL are then redacted from every line", () => {
  const dir = privateDir(), f = writePrivate(path.join(dir, "secrets", "my-bot"), SECRETS["standard-webhooks"] + "\n");
  const url = "http://127.0.0.1:9/made-up/routine/path-0123";
  const r = S.loadBots(bots(dir, { "my-bot": { url, auth: "standard-webhooks", secretFile: f } }));
  const b = r.bots.get("my-bot"); assert.equal(b.style, "standard-webhooks"); assert.ok(Buffer.isBuffer(b.key));
  const line = clean(`posting to ${url} with ${SECRETS["standard-webhooks"]} (${SECRETS["standard-webhooks"].slice(6)})`);
  assert.ok(!line.includes(url) && !line.includes("made-up/routine") && !line.includes(SECRETS["standard-webhooks"].slice(6)), line);
});

test("refuses a secret file that isn't 0600, a link, or in an open folder", () => {
  const dir = privateDir(), url = "http://127.0.0.1:9/x";
  for (const mode of [0o644, 0o640, 0o400, 0o700]) {
    const name = `m${mode.toString(8)}`; writePrivate(path.join(dir, "secrets", name), SECRETS.bearer, mode);
    assert.throws(() => S.loadBots(bots(dir, { [name]: { url, auth: "bearer" } })), code("SECRET_FILE_OPEN"), name);
  }
  const real = writePrivate(path.join(dir, "secrets", "real"), SECRETS.bearer); fs.symlinkSync(real, path.join(dir, "secrets", "link"));
  assert.throws(() => S.loadBots(bots(dir, { link: { url, auth: "bearer" } })), code("SECRET_FILE_LINK"));
  fs.chmodSync(path.join(dir, "secrets"), 0o755);
  assert.throws(() => S.loadBots(bots(dir, { real: { url, auth: "bearer" } })), code("SECRET_DIR_OPEN"));
});

test("refuses a secret file inside a git repo (a .git folder or a worktree's .git file) or inside threadhook's own folder", () => {
  const dir = privateDir(), url = "http://127.0.0.1:9/x";
  for (const kind of ["dir", "file"]) {
    const repo = path.join(dir, `repo-${kind}`); fs.mkdirSync(path.join(repo, "deep"), { recursive: true, mode: 0o700 });
    if (kind === "dir") fs.mkdirSync(path.join(repo, ".git")); else fs.writeFileSync(path.join(repo, ".git"), "gitdir: elsewhere\n");
    fs.chmodSync(repo, 0o700); writePrivate(path.join(repo, "deep", "secrets", "my-bot"), SECRETS.bearer);
    assert.throws(() => S.readSecret(path.join(repo, "deep", "secrets", "my-bot"), "bearer", "my-bot"), code("SECRET_IN_REPO"), kind);
  }
  assert.equal(S.repoAround(path.join(__dirname, "fixtures", "question.json")) !== null, true); // this repo itself
  // bots.json inside a repo is refused too
  const repo = path.join(dir, "repo-dir"), f = writePrivate(path.join(dir, "secrets", "ok"), SECRETS.bearer);
  const inRepo = writePrivate(path.join(repo, "deep", "bots.json"), JSON.stringify({ version: 1, allowedHosts: ["127.0.0.1"], bots: { "my-bot": { url, auth: "bearer", secretFile: f } } }));
  assert.throws(() => S.loadBots(inRepo), code("SECRET_IN_REPO"));
});

test("a secret's path comes from the bot's name only: any other path, a clashing name or the T3 login is refused, and nothing is written there", () => {
  const dir = privateDir(), url = "http://127.0.0.1:9/x", file = (n) => path.join(dir, "secrets", n), other = writePrivate(path.join(dir, "elsewhere", "authorized_keys"), "somebody-elses-private-file-0123");
  for (const n of ["a", "b", "t3-token"]) writePrivate(file(n), SECRETS.bearer);
  for (const secretFile of [other, file("b"), file("t3-token"), "~/.ssh/id_ed25519", "secrets/a", path.join(dir, "secrets", "..", "elsewhere", "a"), 5, null]) {
    const b = bots(dir, { a: { url, auth: "bearer", secretFile } }); assert.throws(() => S.loadBots(b), code("SECRET_PATH"), String(secretFile));
    S.writeSecret(b, "a", SECRETS.bearer); assert.equal(fs.readFileSync(other, "utf8"), "somebody-elses-private-file-0123");
  }
  assert.equal(S.loadBots(bots(dir, { a: { url, auth: "bearer", secretFile: file("a") } })).bots.get("a").secretFile, file("a"), "an older file that names the right one still works");
  for (const n of ["t3-token", "T3-Token", "../a", "a/b", "", "."]) assert.throws(() => S.loadBots(bots(dir, { [n]: { url, auth: "bearer" } })), code("BAD_BOTS"), n);
  writePrivate(file("A"), SECRETS.bearer); assert.throws(() => S.loadBots(bots(dir, { a: { url, auth: "bearer" }, A: { url, auth: "bearer" } })), code("BAD_BOTS"));
  assert.throws(() => S.writeSecret(bots(dir, {}), "constructor", SECRETS.bearer), code("NO_BOT"));
});

test("a broken file is reported by place, never by quoting it", () => {
  const { loadRoutes } = require("../src/routes"), { Store } = require("../src/state"), dir = privateDir(), bad = '{ "version": 1,\n  "x": hunter2-private-words }';
  const says = (fn) => { try { fn(); } catch (err) { return err.message; } return "no error"; };
  for (const m of [says(() => S.loadBots(writePrivate(path.join(dir, "bots.json"), bad))), says(() => loadRoutes(writePrivate(path.join(dir, "routes.json"), bad)))]) { assert.match(m, /not valid JSON/); assert.ok(!/hunter/.test(m)); }
  writePrivate(path.join(dir, "state", "state.json"), bad); const logs = []; new Store(path.join(dir, "state"), { log: (m) => logs.push(m) }); assert.match(logs[0], /STATE_UNREADABLE.*not valid JSON/); assert.ok(!/hunter/.test(logs.join()));
  assert.match(says(() => loadRoutes(writePrivate(path.join(dir, "routes.json"), '{\n  "hunter2": 1,\n}'))), /line 3, column 1/); // the place, when Node gives one
  assert.ok(!/hunter/.test(says(() => loadRoutes(writePrivate(path.join(dir, "routes.json"), '{"version":"hunter2","routes":{}}')))));
});

test("bots.json itself must be 0600", () => {
  const dir = privateDir(), f = writePrivate(path.join(dir, "secrets", "p"), SECRETS.bearer);
  const b = writePrivate(path.join(dir, "bots.json"), JSON.stringify({ version: 1, allowedHosts: ["127.0.0.1"], bots: { p: { url: "http://127.0.0.1:9/x", auth: "bearer", secretFile: f } } }), 0o644);
  assert.throws(() => S.loadBots(b), code("SECRET_FILE_OPEN"));
});

test("URL rules: https (http only to this Mac), host on allowedHosts, no user:password; errors never repeat the URL", () => {
  const dir = privateDir(), f = writePrivate(path.join(dir, "secrets", "p"), SECRETS.bearer);
  const cases = [["http://hooks.example.test/made-up-path", ["hooks.example.test"], "BAD_BOTS"], ["https://other.example.test/made-up-path", ["hooks.example.test"], "HOST_NOT_ALLOWED"],
    ["https://user:pw@hooks.example.test/made-up-path", ["hooks.example.test"], "BAD_BOTS"], ["https://hooks.example.test/made-up-path", [], "HOST_NOT_ALLOWED"]];
  for (const [url, hosts, c] of cases) {
    assert.throws(() => S.loadBots(bots(dir, { p: { url, auth: "bearer", secretFile: f } }, hosts)), (err) => err.code === c && !err.message.includes("made-up-path"), url);
  }
  assert.ok(S.loadBots(bots(dir, { p: { url: "https://hooks.example.test/made-up-path", auth: "bearer", secretFile: f } }, ["hooks.example.test"])).bots.get("p"));
});

test("a bad secret value is refused at load without printing it", () => {
  const dir = privateDir(), v = "whsec_this-is-not-base64!!", f = writePrivate(path.join(dir, "secrets", "p"), v);
  assert.throws(() => S.loadBots(bots(dir, { p: { url: "http://127.0.0.1:9/x", auth: "standard-webhooks", secretFile: f } })), (err) => err.code === "BAD_SECRET" && !err.message.includes("not-base64"));
});

test("secret set: writes the value as a 0600 file in a 0700 folder; refuses a value its style can't use", () => {
  const dir = privateDir(), target = path.join(dir, "secrets", "my-bot");
  fs.mkdirSync(path.dirname(target), { mode: 0o700 });
  const b = writePrivate(path.join(dir, "bots.json"), JSON.stringify({ version: 1, allowedHosts: ["127.0.0.1"], bots: { "my-bot": { url: "http://127.0.0.1:9/x", auth: "standard-webhooks", secretFile: target } } }));
  assert.throws(() => S.writeSecret(b, "my-bot", "not-a-whsec-value-0123456789"), (err) => err.code === "BAD_SECRET" && !err.message.includes("not-a-whsec"));
  assert.ok(!fs.existsSync(target));
  const r = S.writeSecret(b, "my-bot", SECRETS["standard-webhooks"] + "\n");
  assert.equal(r.file, target); assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(target, "utf8").trim(), SECRETS["standard-webhooks"]);
  assert.ok(S.loadBots(b).bots.get("my-bot"));
  assert.throws(() => S.writeSecret(b, "nobody", SECRETS.bearer), code("NO_BOT"));
});

test("refuses a secret file with a second name (hard link), e.g. one also reachable inside a repo", () => {
  const dir = privateDir(), f = writePrivate(path.join(dir, "secrets", "p"), SECRETS.bearer);
  const repo = path.join(dir, "repo"); fs.mkdirSync(path.join(repo, ".git"), { recursive: true }); fs.linkSync(f, path.join(repo, "copy"));
  assert.throws(() => S.loadBots(bots(dir, { p: { url: "http://127.0.0.1:9/x", auth: "bearer", secretFile: f } })), code("SECRET_FILE_LINK"));
});

test("secret set refuses a target in a repo's top folder before writing anything there", () => {
  const dir = privateDir(), repo = path.join(dir, "repo"); fs.mkdirSync(path.join(repo, ".git"), { recursive: true, mode: 0o700 }); fs.chmodSync(repo, 0o700);
  assert.throws(() => S.saveSecret(path.join(repo, "bots.json"), "my-bot", "bearer", SECRETS.bearer), code("SECRET_IN_REPO"));
  assert.deepEqual(fs.readdirSync(repo), [".git"]);
});

test("an id-looking field that holds a loaded secret value is still redacted", () => {
  const dir = privateDir(), v = "opaque-made-up-bearer-value-0123456789", f = writePrivate(path.join(dir, "secrets", "p"), v);
  S.loadBots(bots(dir, { p: { url: "http://127.0.0.1:9/some-made-up-path", auth: "bearer", secretFile: f } }));
  const { cleanEvent } = require("../src/redact");
  const e = cleanEvent({ answers: { accountId: v, otherId: "plain-id-123" } });
  assert.equal(e.answers.accountId, "[redacted]"); assert.equal(e.answers.otherId, "plain-id-123");
});

test("printed lines stay valid JSON and lose loaded values, even under keys like token", () => {
  const dir = privateDir(), v = "another-opaque-made-up-value-0123456789", f = writePrivate(path.join(dir, "secrets", "q"), v);
  S.loadBots(bots(dir, { q: { url: "http://127.0.0.1:9/yet-another-made-up-path", auth: "bearer", secretFile: f } }));
  const { line, brief } = require("../src/output");
  const out = line({ event: "request.resolved", answers: { token: "abcdefgh123", note: `see ${v}` }, text: "posted to http://127.0.0.1:9/yet-another-made-up-path" });
  const back = JSON.parse(out);
  assert.ok(!out.includes(v) && !out.includes("yet-another-made-up-path")); assert.equal(back.answers.note, "see [redacted]");
  assert.deepEqual(Object.keys(brief({ verdict: "keep", title: "x", text: "y", eventId: "1", delivery: "sent" })).sort(), ["delivery", "eventId", "verdict"]);
});

test("tests never go through a proxy: the helpers clear proxy settings and exempt this Mac", () => {
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "NODE_USE_ENV_PROXY"]) assert.equal(process.env[k], undefined, k);
  assert.match(process.env.NO_PROXY, /127\.0\.0\.1/);
});

test("the chmod command in an error message works when pasted, also after the home folder is shortened and with odd names", () => {
  const { chmodCmd, clean } = require("../src/redact"), home = privateDir(), other = privateDir();
  for (const f of [path.join(home, "Library", "Application Support", "x"), path.join(home, 'a "b" $HOME `c` \\d'), path.join(other, "e f")]) {
    writePrivate(f, "made up", 0o644);
    require("child_process").execFileSync("/bin/sh", ["-c", clean(chmodCmd(600, f, home), home)], { env: { HOME: home, PATH: "/bin" } });
    assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);
  }
});
