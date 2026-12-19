"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const TuyaOpenAPI = require("../src/cloud/api/TuyaOpenAPI.js");

const noopLog = {
  info: () => {},
  debug: () => {},
  warn: () => {},
  error: () => {},
};

// Stub the transport so no request leaves the process.
function stubTransport(t, payload) {
  t.mock.method(globalThis, "fetch", async () => new Response(payload, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  }));
}

// debug=true is the configuration in the hub dev container, and the one where
// the request-logging line ran on every call.
function makeApi(debug) {
  const api = new TuyaOpenAPI(
    "https://openapi.tuyaeu.com",
    "id",
    "key",
    noopLog,
    "en",
    debug,
  );
  api.tokenInfo = {
    access_token: "at",
    refresh_token: "rt",
    uid: "uid",
    expire: Date.now() + 60 * 60 * 1000,
  };
  return api;
}

// Regression: redactSecrets(undefined) threw `"undefined" is not valid JSON`
// out of the request path, because JSON.stringify(undefined) returns undefined
// and JSON.parse(undefined) throws. api.get(path) / api.post(path) leave
// params/body undefined, so getHomes(), the device-list fetch and the token
// refresh all failed — the plugin's device list stayed empty and every MQTT
// status update was dropped as an unknown device.
test("get() with no params resolves with debug logging enabled", async (t) => {
  stubTransport(t, JSON.stringify({ success: true, result: {} }));
  const res = await makeApi(true).get("/v1.0/users/uid/homes");
  assert.equal(res.success, true);
});

test("post() with no body resolves with debug logging enabled", async (t) => {
  stubTransport(t, JSON.stringify({ success: true, result: {} }));
  const res = await makeApi(true).post("/v1.0/homes/1/scenes/2/trigger");
  assert.equal(res.success, true);
});

test("get() with params resolves with debug logging enabled", async (t) => {
  stubTransport(t, JSON.stringify({ success: true, result: { id: "dev1" } }));
  const res = await makeApi(true).get("/v1.0/devices/dev1", { foo: "bar" });
  assert.equal(res.success, true);
});

test("a failing request still surfaces its API error with debug off", async (t) => {
  stubTransport(t, JSON.stringify({ success: false, code: 28841002, msg: "nope" }));
  const res = await makeApi(false).get("/v1.0/users/uid/homes");
  assert.equal(res.success, false);
  assert.equal(res.code, 28841002);
});

// Regression: an expired Cloud Development plan (28841002) denies every REST
// call, so the plugin fetches no devices at all. It used to be logged only,
// leaving the app an empty hub with no explanation — it must raise a banner.
test("an expired cloud plan raises an actionable warning", async (t) => {
  stubTransport(
    t,
    JSON.stringify({
      success: false,
      code: 28841002,
      msg: "No permissions. Your subscription to cloud development plan has expired.",
    }),
  );
  const api = makeApi(false);
  const warnings = [];
  api.setWarningHandler((code, message) => warnings.push({ code, message }));

  await api.get("/v1.0/users/uid/homes");

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "tuya_api_subscription_expired");
  assert.match(warnings[0].message, /expired/i);
});

test("a suppressed probe does not raise the expired-plan warning", async (t) => {
  stubTransport(
    t,
    JSON.stringify({ success: false, code: 28841002, msg: "nope" }),
  );
  const api = makeApi(false);
  const warnings = [];
  api.setWarningHandler((code) => warnings.push(code));

  await api.get("/v1.0/devices/x/snapshot", null, { suppressErrorLog: true });

  assert.deepEqual(warnings, []);
});
