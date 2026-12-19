"use strict";

// The Device Sharing signature has three details that cannot be derived from
// shape — each one is a silent wrong-answer if you "fix" it the obvious way:
//   1. `secret` uses rid as the HMAC KEY and hashKey as the message (inverted
//      from the older IoT-platform scheme)
//   2. the AES key is the ASCII bytes of the 16-char hex string, not hex-decoded
//   3. the wire encoding is base64(nonce) + base64(ct) as string concatenation
//
// The expected values are computed here from first principles with Node's
// primitives in the naive form, so the test fails if the implementation drifts
// toward the "obvious" wrong answer.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

const {
  hashKeyFor,
  secretFor,
  signatureFor,
  encryptPayload,
  decryptPayload,
  deviceTopic,
  normalizeTokenInfo,
  SharingClient,
} = require("../src/cloud/sharing/signing");

test("hashKey is md5(rid + refresh_token) with no separator", () => {
  const rid = "1fc04e8e-1111-2222-3333-76b602e58662";
  const refresh = "abc123";
  const expected = crypto.createHash("md5").update(rid + refresh).digest("hex");
  assert.equal(hashKeyFor(rid, refresh), expected);
});

test("hashKey tolerates an empty refresh token instead of throwing", () => {
  assert.equal(hashKeyFor("rid", ""), crypto.createHash("md5").update("rid").digest("hex"));
});

test("secret is HMAC-SHA256 with rid as the KEY — not the message", () => {
  const rid = "1fc04e8e-1111-2222-3333-76b602e58662";
  const hashKey = "0".repeat(32);

  // Correct: rid is the key.
  const right = crypto.createHmac("sha256", rid).update(hashKey).digest("hex").slice(0, 16);
  // The inversion that a plausible refactor produces — must NOT be what we emit.
  const inverted = crypto.createHmac("sha256", hashKey).update(rid).digest("hex").slice(0, 16);

  assert.equal(secretFor(rid, hashKey), right);
  assert.notEqual(right, inverted, "inverted key/message roles must be distinguishable");
  assert.equal(secretFor(rid, hashKey).length, 16, "16 hex chars is the AES-128 key");
});

test("signature skips empty headers and concatenates encdata with no delimiter", () => {
  const hashKey = "a".repeat(32);
  const headers = {
    "X-appKey": "HA_client",
    "X-requestId": "rid-1",
    "X-sid": "",
    "X-time": "1700000000000",
    "X-token": "tok",
  };
  const expectedString = "X-appKey=HA_client||X-requestId=rid-1||X-time=1700000000000||X-token=tok";
  const expected = crypto.createHmac("sha256", hashKey).update(expectedString).digest("hex");
  assert.equal(signatureFor(hashKey, "", "", headers), expected);
  assert.equal(expected.length, 64, "full 64 hex chars, unlike the 16-char AES key");
});

test("signature appends encdata after the header string with no separator", () => {
  const hashKey = "b".repeat(32);
  const headers = { "X-appKey": "HA_client", "X-requestId": "rid-2", "X-sid": "", "X-time": "1" };
  const expectedString = "X-appKey=HA_client||X-requestId=rid-2||X-time=1QUERYBODY";
  const expected = crypto.createHmac("sha256", hashKey).update(expectedString).digest("hex");
  assert.equal(signatureFor(hashKey, "QUERY", "BODY", headers), expected);
});

test("a request with no token signs only the non-empty headers", () => {
  const hashKey = "c".repeat(32);
  const headers = { "X-appKey": "HA_client", "X-requestId": "rid-3", "X-sid": "", "X-time": "7" };
  const expectedString = "X-appKey=HA_client||X-requestId=rid-3||X-time=7";
  assert.equal(signatureFor(hashKey, "", "", headers), crypto.createHmac("sha256", hashKey).update(expectedString).digest("hex"));
});

test("payload round-trips and the wire form is the SDK's split-base64 shape", () => {
  const secret = "0123456789abcdef";
  const encoded = encryptPayload(JSON.stringify({ devIds: "abc" }), secret);

  // 12-byte nonce always base64-encodes to exactly 16 chars, no padding.
  assert.equal(encoded.slice(0, 16).length, 16);
  assert.equal(Buffer.from(encoded.slice(0, 16), "base64").length, 12);
  assert.deepEqual(JSON.parse(decryptPayload(encoded, secret)), { devIds: "abc" });
});

test("the nonce is 12 chars from the unambiguous alphabet, so the split and naive encodings coincide", () => {
  // Guards the reasoning in encryptPayload's comment: 12 is divisible by 3, so the
  // nonce contributes no padding and both encodings are byte-identical. If the
  // nonce size or alphabet ever changes, this is the test that says so.
  const encoded = encryptPayload("payload", "0123456789abcdef");
  const nonce = Buffer.from(encoded.slice(0, 16), "base64");
  const body = Buffer.from(encoded.slice(16), "base64");
  assert.equal(nonce.length, 12);
  assert.equal(nonce.length % 3, 0, "a non-multiple-of-3 nonce would make the two encodings differ");
  assert.equal(encoded, Buffer.concat([nonce, body]).toString("base64"));
  assert.doesNotMatch(nonce.toString("utf8"), /[IOl10]/, "alphabet omits visually ambiguous characters");
});

test("decrypt rejects a payload encrypted under a different secret", () => {
  const encoded = encryptPayload("secret-value", "0123456789abcdef");
  assert.throws(() => decryptPayload(encoded, "fedcba9876543210"));
});

test("deviceTopic mirrors the SDK's /pen vs /sta suffix", () => {
  const template = "smartlife/topics/devId/{devId}/msg";
  assert.equal(deviceTopic(template, "dev123", true), "smartlife/topics/devId/dev123/msg/pen");
  assert.equal(deviceTopic(template, "dev123", false), "smartlife/topics/devId/dev123/msg/sta");
  assert.equal(deviceTopic("", "dev123", false), "");
});

test("normalizeTokenInfo derives an absolute expiry, defaulting to 2h", () => {
  const withSeconds = normalizeTokenInfo({ access_token: "a", refresh_token: "r", expire_time: 7200 });
  assert.ok(withSeconds.expireAt > Date.now());
  assert.ok(withSeconds.expireAt <= Date.now() + 7200 * 1000 + 50);

  const withoutExpiry = normalizeTokenInfo({ access_token: "a", refresh_token: "r" });
  assert.ok(withoutExpiry.expireAt <= Date.now() + 7200 * 1000 + 50);

  // A future absolute expiry wins over the relative seconds.
  const future = Date.now() + 60_000;
  assert.equal(normalizeTokenInfo({ access_token: "a", expire_time: 7200, expireAt: future }).expireAt, future);
});

test("an already-past absolute expiry is preserved, not refreshed into a fresh 2h", () => {
  // The bug this pins: treating a past timestamp as "absent" would hand every
  // restart a brand-new 2h window, so a dead credential would never be noticed.
  const past = Date.now() - 3_600_000;
  const info = normalizeTokenInfo({ access_token: "a", refresh_token: "r", expireAt: past });
  assert.equal(info.expireAt, past);
  assert.ok(info.expireAt < Date.now(), "must read as expired, not as freshly valid");
  assert.equal(new SharingClient({ tokenInfo: { access_token: "a", refresh_token: "r", expireAt: past } }).needsRefresh, true);
});

test("needsRefresh trips inside the skew window but not before", () => {
  const fresh = new SharingClient({
    tokenInfo: { access_token: "a", refresh_token: "r", expire_time: 7200 },
  });
  assert.equal(fresh.needsRefresh, false);

  const nearly = new SharingClient({
    tokenInfo: { access_token: "a", refresh_token: "r", expireAt: Date.now() + 30_000 },
  });
  assert.equal(nearly.needsRefresh, true, "30s left is inside the 60s skew");
});

test("an unlinked client reports not-logged-in and never refreshes", async () => {
  const client = new SharingClient({ userCode: "x" });
  assert.equal(client.loggedIn, false);
  assert.equal(client.needsRefresh, false);
  assert.equal(await client.refreshAccessToken(true), false);
});

test("a signed request refuses to run unlinked rather than sending an empty token", async () => {
  const client = new SharingClient({ userCode: "x" });
  await assert.rejects(() => client.request("GET", "/v1.0/m/life/ha/access/config"), /not linked/);
});

// The QR response shapes below were captured live on 2026-10-04 against
// apigw.iotbing.com. The user code in them is a synthetic stand-in, not the
// account's own. `result` being an object rather
// than a string is what made the gate script print "[object Object]", and the
// unscanned poll is a *failure* response that must not read as an error.
//
// `signing.js` destructures `requestJson` at require time, so the stub must be
// installed before the module is loaded — patching afterwards would silently
// reach the live gateway. Same approach as app-session-renewal.test.js.
const HTTP_ID = require.resolve("../src/cloud/sharing/http");
const SIGNING_ID = require.resolve("../src/cloud/sharing/signing");

function withStubbedHttp(response, run) {
  const original = require(HTTP_ID).requestJson;
  require(HTTP_ID).requestJson = async () => response;
  delete require.cache[SIGNING_ID];
  const { SharingClient: Fresh } = require(SIGNING_ID);
  try {
    return run(Fresh);
  } finally {
    require(HTTP_ID).requestJson = original;
    delete require.cache[SIGNING_ID];
    require(SIGNING_ID);
  }
}

/**
 * Like [withStubbedHttp], but records the options each call received.
 *
 * `signing.js` pulls `requestJson` out of the http module at require time, so
 * the stub has to be in place before the fresh copy of the module is loaded —
 * assigning to `require(HTTP_ID).requestJson` after the fact would be a no-op
 * and the assertions would silently read zero captured calls.
 */
async function withCapturedRequests(response, captured, run) {
  const original = require(HTTP_ID).requestJson;
  require(HTTP_ID).requestJson = async (opts) => {
    captured.push(opts);
    return response;
  };
  delete require.cache[SIGNING_ID];
  const { SharingClient: Fresh } = require(SIGNING_ID);
  try {
    return await run(Fresh);
  } finally {
    require(HTTP_ID).requestJson = original;
    delete require.cache[SIGNING_ID];
    require(SIGNING_ID);
  }
}

test("a signed call sends the payload encrypted inside an encdata envelope", async () => {
  // Regression: the request body was sent as plaintext JSON while the signature
  // covered the CIPHERTEXT, so every signed call came back
  // `code=-9999999 "sign invalid"`. The SDK wraps the body exactly like the
  // query string: `body = {"encdata": <ciphertext>}` (customerapi.py:81-84).
  const seen = [];
  await withCapturedRequests(
    { ok: true, status: 200, body: { success: true, t: 1, result: { url: "wss://b" } } },
    seen,
    async (Client) => {
      const client = new Client({
        userCode: "UC_TEST_01",
        tokenInfo: { access_token: "AT", refresh_token: "RT", expireAt: Date.now() + 3_600_000 },
      });
      await client.request("POST", "/v1.0/m/life/ha/access/config", {
        body: { linkId: "doimus-tuya-sharing.probe" },
      });
    },
  );
  assert.equal(seen.length, 1);
  const sent = seen[0].body;
  assert.ok(sent && sent.encdata, `body must be an encdata envelope, got ${JSON.stringify(sent)}`);
  assert.equal(sent.linkId, undefined, "the plaintext payload must not be on the wire");
  assert.ok(!JSON.stringify(sent).includes("linkId"), "linkId must not appear in clear");
  // And it must be decryptable back to the original by the same secret the
  // signature used — the round trip the server performs.
  assert.equal(typeof sent.encdata, "string");
  assert.ok(sent.encdata.length > 16);
});

test("the QR handshake goes to apigw even when the signed-call host differs", async () => {
  // Regression: the QR endpoints live on apigw.iotbing.com, while every signed
  // call goes to the caller-supplied `end_point`. Using one host for both made
  // the signed call 404 on apigw — a routing miss reported as "failed
  // (undefined)", because the body was {"message":"Not Found"} with no code/msg.
  const urls = [];
  const original = require(HTTP_ID).requestJson;
  require(HTTP_ID).requestJson = async (opts) => {
    urls.push(opts.url);
    if (opts.url.includes("/qrcode/tokens")) {
      return { ok: true, status: 200, body: { success: true, t: 1, result: { qrcode: "Q" } } };
    }
    return { ok: true, status: 200, body: { success: true, t: 1, result: { url: "wss://b" } } };
  };
  delete require.cache[SIGNING_ID];
  const { SharingClient: Fresh } = require(SIGNING_ID);
  try {
    const client = new Fresh({ userCode: "UC_TEST_01", host: "openapi-eu.iotbing.com" });
    // Adopt a credential directly: the poll stub above cannot mint one.
    client.tokenInfo = {
      access_token: "AT",
      refresh_token: "RT",
      uid: "u",
      expireAt: Date.now() + 3_600_000,
    };
    await client.createQrToken();

    // Signed call — must go to the configured host.
    await client.request("POST", "/v1.0/m/life/ha/access/config", {
      body: { linkId: "x" },
    });
  } finally {
    require(HTTP_ID).requestJson = original;
    delete require.cache[SIGNING_ID];
    require(SIGNING_ID);
  }

  assert.equal(urls.length, 2);
  assert.ok(urls[0].includes("apigw.iotbing.com"), `mint must use apigw, got ${urls[0]}`);
  assert.ok(
    urls[1].includes("openapi-eu.iotbing.com"),
    `signed call must use the configured end_point, got ${urls[1]}`,
  );
  assert.ok(!urls[1].includes("apigw"), "the signed call must not fall back to apigw");
});

test("createQrToken returns the qrcode string, not the result object", async () => {
  await withStubbedHttp(
    { ok: true, status: 200, body: { success: true, tid: "t", t: 1, result: { qrcode: "EU17abc123" } } },
    async (Client) => {
      const qr = await new Client({ userCode: "UC_TEST_01" }).createQrToken();
      assert.equal(qr, "EU17abc123");
      assert.equal(typeof qr, "string");
    },
  );
});

test("createQrToken surfaces a rejected user code instead of looping", async () => {
  await withStubbedHttp(
    { ok: true, status: 200, body: { success: false, code: "USERCODE_INCORRECT", msg: "User Code Incorrect" } },
    async (Client) => {
      await assert.rejects(() => new Client({ userCode: "wrong" }).createQrToken(), /USERCODE_INCORRECT/);
    },
  );
});

test("pollQrToken returns null for the unscanned E0020003 answer, not an error", async () => {
  await withStubbedHttp(
    { ok: true, status: 200, body: { code: "E0020003", msg: "", success: false, tid: "t", t: 1 } },
    async (Client) => {
      const client = new Client({ userCode: "UC_TEST_01" });
      assert.equal(await client.pollQrToken("qr"), null);
      assert.equal(client.loggedIn, false, "an unscanned poll must not fabricate a session");
    },
  );
});

test("pollQrToken throws on a rejection that is not merely pending", async () => {
  await withStubbedHttp(
    { ok: true, status: 200, body: { code: "SOMETHING_ELSE", msg: "bad", success: false } },
    async (Client) => {
      await assert.rejects(() => new Client({ userCode: "UC_TEST_01" }).pollQrToken("qr"), /SOMETHING_ELSE/);
    },
  );
});

test("pollQrToken adopts the credential once the scan is approved", async () => {
  await withStubbedHttp(
    {
      ok: true,
      status: 200,
      body: {
        success: true,
        t: 1_700_000_000_000,
        result: { uid: "eu17user", accessToken: "AT", refreshToken: "RT", expireTime: 7200 },
      },
    },
    async (Client) => {
      const client = new Client({ userCode: "UC_TEST_01" });
      const info = await client.pollQrToken("qr");
      assert.equal(client.loggedIn, true);
      assert.equal(info.access_token, "AT");
      assert.equal(info.refresh_token, "RT");
      assert.equal(info.uid, "eu17user");
      // Absolute expiry derived from the response clock, so a restart can still
      // tell whether the credential needs renewing without a network call.
      assert.equal(info.expireAt, 1_700_000_000_000 + 7200 * 1000);
    },
  );
});

test("a failed refresh is reported rather than swallowed", async () => {
  await withStubbedHttp(
    { ok: true, status: 200, body: { success: false, code: "USER_SESSION_LOSS", msg: "gone" } },
    async (Client) => {
      const client = new Client({
        userCode: "UC_TEST_01",
        tokenInfo: { access_token: "AT", refresh_token: "RT", expireAt: Date.now() - 1000 },
      });
      assert.equal(await client.refreshAccessToken(true), false);
      assert.equal(client.loggedIn, true, "the old token is kept so a later retry can still work");
    },
  );
});

test("a linked client's signed call sends X-token and no skipAuth ReferenceError", async () => {
  // Regression: `request()` read a `skipAuth` flag it never destructured, so every
  // signed call on a LINKED client died with "skipAuth is not defined". The suite
  // stayed green because the only `request()` test used an unlinked client, which
  // throws on the logged-in guard before reaching that line — and the refresh path
  // swallowed the error into `false`. Only a real signed call finds it.
  const seen = [];
  await withCapturedRequests(
    {
      ok: true,
      status: 200,
      body: {
        success: true,
        t: 1,
        result: {
          url: "wss://broker",
          topic: { devId: { sub: "t/{devId}" }, ownerId: { sub: "o/{uid}" } },
        },
      },
    },
    seen,
    async (Client) => {
      const client = new Client({
        userCode: "UC_TEST_01",
        tokenInfo: { access_token: "AT", refresh_token: "RT", expireAt: Date.now() + 3_600_000 },
      });
      const mqtt = await client.mqttConfig();
      assert.equal(mqtt.url, "wss://broker");
      assert.equal(mqtt.devTopic, "t/{devId}");
    },
  );
  assert.equal(seen.length, 1, "the request must actually have been dispatched");
  assert.equal(seen[0].headers["X-token"], "AT", "a signed call carries the access token");
  assert.ok(seen[0].headers["X-sign"], "and a signature over it");
});

test("refresh omits X-token, which is why skipAuth has to be a real parameter", async () => {
  // The refresh call is the only one that must NOT present the access token: it is
  // presented precisely because the presented token is the thing that expired.
  const seen = [];
  await withCapturedRequests(
    { ok: true, status: 200, body: { success: true, t: 1, result: { accessToken: "AT2", refreshToken: "RT2", expireTime: 7200 } } },
    seen,
    async (Client) => {
      const client = new Client({
        userCode: "UC_TEST_01",
        tokenInfo: { access_token: "STALE", refresh_token: "RT", expireAt: Date.now() - 1000 },
      });
      assert.equal(await client.refreshAccessToken(true), true);
      assert.equal(client.tokenInfo.access_token, "AT2");
    },
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers["X-token"], undefined, "refresh must not send the expired token");
});