"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../src/sign");
const { SECRETS, verify } = require("./helpers");

// Published test vectors (copied from the sources):
// Standard Webhooks reference library tests, libraries/python/tests/test_webhooks.py, test_sign_function
// (the sample secret is split in two so that secret scanners don't take it for a real one)
test("standard-webhooks: matches the Standard Webhooks reference vector", () => {
  const key = S.keyFor("standard-webhooks", "whsec_" + "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw");
  const h = S.signHeaders("standard-webhooks", key, { id: "msg_p5jXN8AQM9LWM0D4loKWxJek", body: '{"test": 2432232314}', now: 1614265330 * 1000 });
  assert.equal(h["webhook-signature"], "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  assert.equal(h["webhook-id"], "msg_p5jXN8AQM9LWM0D4loKWxJek");
  assert.equal(h["webhook-timestamp"], "1614265330");
  assert.equal(h["idempotency-key"], "msg_p5jXN8AQM9LWM0D4loKWxJek");
});

// GitHub docs, "Validating webhook deliveries", section "Testing the webhook payload validation"
test("github-hmac: matches GitHub's documented vector", () => {
  const key = S.keyFor("github-hmac", "It's a Secret to Everybody");
  const h = S.signHeaders("github-hmac", key, { id: "evt", body: "Hello, World!" });
  assert.equal(h["x-hub-signature-256"], "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17");
});

test("bearer: sends the secret as the Authorization header", () => {
  const h = S.signHeaders("bearer", S.keyFor("bearer", SECRETS.bearer), { id: "evt", body: "{}" });
  assert.equal(h.authorization, "Bearer " + SECRETS.bearer);
});

test("each style's headers pass the mock's own check, and a different secret or body fails it", () => {
  for (const style of S.STYLES) {
    const body = JSON.stringify({ event: "test", n: 1 }), h = S.signHeaders(style, S.keyFor(style, SECRETS[style]), { id: "abc123", body });
    assert.ok(verify(style, SECRETS[style], h, body), style);
    if (style !== "bearer") assert.ok(!verify(style, SECRETS[style], h, body + " "), `${style}: changed body`); // bearer doesn't sign the body
    const other = style === "standard-webhooks" ? "whsec_" + Buffer.from("another-made-up-key-0123456789").toString("base64") : "another made-up secret 0123456";
    assert.ok(!verify(style, other, h, body), `${style}: other secret`);
  }
});

test("standard-webhooks: a fresh timestamp each attempt, the same id", () => {
  const key = S.keyFor("standard-webhooks", SECRETS["standard-webhooks"]);
  const a = S.signHeaders("standard-webhooks", key, { id: "same", body: "{}", now: 1e12 }), b = S.signHeaders("standard-webhooks", key, { id: "same", body: "{}", now: 1e12 + 60000 });
  assert.equal(a["webhook-id"], b["webhook-id"]); assert.notEqual(a["webhook-timestamp"], b["webhook-timestamp"]); assert.notEqual(a["webhook-signature"], b["webhook-signature"]);
});

test("bad secrets are refused with messages that never repeat the value", () => {
  const cases = [["standard-webhooks", "notwhsec_abcdefghijklmnopqrstuvwx"], ["standard-webhooks", "whsec_not*base64*at*all*here"], ["standard-webhooks", "whsec_c2hvcnQ="],
    ["bearer", "has a space in it 0123456789"], ["github-hmac", "q7z2x9"], ["github-hmac", "line\nbreak-inside-0123456789"], ["nope", "whatever-0123456789abcdef"]];
  for (const [style, v] of cases) {
    assert.throws(() => S.keyFor(style, v), (err) => err.code === "BAD_SECRET" && !err.message.includes(v) && !(v.startsWith("whsec_") && err.message.includes(v.slice(6))), `${style} ${JSON.stringify(v)}`);
  }
  assert.ok(S.keyFor("github-hmac", SECRETS["github-hmac"] + "\n")); // a file's trailing line break is fine
});
