"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  generateUUID,
  validateConfig,
  isCameraDevice,
  isMotionEventDp,
  redactSecrets,
} = require("../src/shared/plugin-utils");

test("generateUUID — deterministic from same id", () => {
  const a = generateUUID("dev-123");
  const b = generateUUID("dev-123");
  assert.equal(a, b);
});

test("generateUUID — different ids produce different uuids", () => {
  const a = generateUUID("dev-123");
  const b = generateUUID("dev-456");
  assert.notEqual(a, b);
});

test("generateUUID — valid UUID format", () => {
  const uuid = generateUUID("test-device");
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("vacuumConfig — null/empty options passes", () => {
  assert.ok(validateConfig({}, () => {}));
  assert.ok(validateConfig({ deviceOverrides: [] }, () => {}));
});

test("validateConfig — duplicate id fails", () => {
  const log = [];
  const result = validateConfig(
    {
      deviceOverrides: [
        { id: "dup", name: "a", schema: [] },
        { id: "dup", name: "b", schema: [] },
      ],
    },
    (level, msg) => log.push({ level, msg }),
  );
  assert.equal(result, false);
  assert.ok(log.some((l) => l.msg.includes("conflict")));
});

test("validateConfig — duplicate schema code fails", () => {
  const log = [];
  const result = validateConfig(
    {
      deviceOverrides: [
        {
          id: "device1",
          schema: [
            { code: "switch", type: "Boolean" },
            { code: "switch", type: "Boolean" },
          ],
        },
      ],
    },
    (level, msg) => log.push({ level, msg }),
  );
  assert.equal(result, false);
  assert.ok(log.some((l) => l.msg.includes("code")));
});

test("validateConfig — invalid type fails", () => {
  const log = [];
  const result = validateConfig(
    {
      deviceOverrides: [
        {
          id: "device1",
          schema: [{ code: "test", type: "InvalidType" }],
        },
      ],
    },
    (level, msg) => log.push({ level, msg }),
  );
  assert.equal(result, false);
  assert.ok(log.some((l) => l.msg.includes("InvalidType")));
});

test("validateConfig — min >= max range fails", () => {
  const log = [];
  const result = validateConfig(
    {
      deviceOverrides: [
        {
          id: "device1",
          schema: [
            {
              code: "temp",
              type: "Integer",
              property: { min: 30, max: 20, scale: 1 },
            },
          ],
        },
      ],
    },
    (level, msg) => log.push({ level, msg }),
  );
  assert.equal(result, false);
  assert.ok(log.some((l) => l.msg.includes("Invalid property range")));
});

test("validateConfig — valid schema passes", () => {
  const log = [];
  const result = validateConfig(
    {
      deviceOverrides: [
        {
          id: "device1",
          schema: [
            { code: "switch", type: "Boolean" },
            { code: "bright_value", type: "Integer", property: { min: 0, max: 100, scale: 0 } },
          ],
        },
      ],
    },
    (level, msg) => log.push({ level, msg }),
  );
  assert.equal(result, true);
  assert.equal(log.length, 0);
});

test("validateConfig — DP mapping JSON string is parsed", () => {
  const options = {
    deviceOverrides: [{
      id: "device1",
      schema: [{ code: "mode", mapping: '[{"dps_val":1,"value":"heat"}]' }],
    }],
  };
  assert.equal(validateConfig(options, () => {}), true);
  assert.deepEqual(options.deviceOverrides[0].schema[0].mapping, [
    { dps_val: 1, value: "heat" },
  ]);
});

test("validateConfig — malformed DP mapping JSON fails with a useful error", () => {
  const log = [];
  const result = validateConfig(
    { deviceOverrides: [{ id: "device1", schema: [{ code: "mode", mapping: "not-json" }] }] },
    (level, msg) => log.push({ level, msg }),
  );
  assert.equal(result, false);
  assert.ok(log.some((entry) => entry.msg.includes('Invalid DP mapping JSON for code "mode"')));
});

test("validateConfig — DP mapping JSON must be an array of objects", () => {
  for (const mapping of ["{}", "[null]"]) {
    const log = [];
    const result = validateConfig(
      { deviceOverrides: [{ id: "device1", schema: [{ code: "mode", mapping }] }] },
      (level, msg) => log.push({ level, msg }),
    );
    assert.equal(result, false);
    assert.ok(log.some((entry) => entry.msg.includes("must be an array of objects")));
  }
});


test("isCameraDevice — known camera/doorbell categories", () => {
  for (const category of ["sp", "mobilecam", "wxml", "doorbell", "ipc", "ksdjml"]) {
    assert.equal(isCameraDevice({ category }), true, category);
  }
});

test("isCameraDevice — unmapped category with a camera picture DP", () => {
  assert.equal(
    isCameraDevice({ category: "peephole", schema: [{ code: "movement_detect_pic" }] }),
    true,
  );
});

test("isCameraDevice — picture DP in the live status when the schema is empty", () => {
  assert.equal(
    isCameraDevice({
      category: "peephole",
      schema: [],
      status: [{ code: "doorbell_pic", value: "AAAA" }],
    }),
    true,
  );
});

test("isCameraDevice — a plain switch is not a camera", () => {
  assert.equal(
    isCameraDevice({ category: "kg", schema: [{ code: "switch_1" }, { code: "cur_power" }] }),
    false,
  );
  assert.equal(isCameraDevice(null), false);
});

// Regression: redactSecrets(undefined) used to throw `"undefined" is not valid
// JSON` (JSON.stringify(undefined) returns undefined, and JSON.parse(undefined)
// throws). It is called from the request-logging path with optional params and
// body, so the throw escaped into the API call itself.
test("redactSecrets — undefined passes through without throwing", () => {
  assert.equal(redactSecrets(undefined), undefined);
});

test("redactSecrets — null passes through", () => {
  assert.equal(redactSecrets(null), null);
});

test("redactSecrets — primitives pass through", () => {
  assert.equal(redactSecrets("plain"), "plain");
  assert.equal(redactSecrets(42), 42);
  assert.equal(redactSecrets(false), false);
});

test("redactSecrets — redacts sensitive keys at any depth", () => {
  const out = redactSecrets({
    path: "/v1.0/devices",
    password: "hunter2",
    access_token: "at",
    nested: { refresh_token: "rt", keep: "visible" },
    list: [{ secret: "s", id: 1 }],
  });

  assert.deepEqual(out, {
    path: "/v1.0/devices",
    password: "[REDACTED]",
    access_token: "[REDACTED]",
    nested: { refresh_token: "[REDACTED]", keep: "visible" },
    list: [{ secret: "[REDACTED]", id: 1 }],
  });
});

test("redactSecrets — returns a copy, not the original object", () => {
  const input = { id: 1 };
  const out = redactSecrets(input);
  assert.notEqual(out, input);
  assert.deepEqual(out, input);
});

// The request logger dumps headers and bodies. These fields carry the account
// identity, and the signature is replayable together with the timestamp and
// nonce it is computed over — so the logger must not print any of them.
test("redactSecrets — redacts the account-identity header fields", () => {
  const out = redactSecrets({
    t: "1790358755000",
    client_id: "the-io-project-access-id",
    nonce: "6f1c2d3e-0000-4000-8000-000000000000",
    sign: "a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5",
    sign_method: "HMAC-SHA256",
    access_token: "at",
    lang: "en",
  });

  assert.deepEqual(out, {
    t: "[REDACTED]",
    client_id: "[REDACTED]",
    nonce: "[REDACTED]",
    sign: "[REDACTED]",
    sign_method: "HMAC-SHA256",
    access_token: "[REDACTED]",
    lang: "en",
  });
});

test("redactSecrets — redacts the login and the home identity in a body", () => {
  const out = redactSecrets({
    username: "someone@example.com",
    password: "hunter2",
    home_id: "1234567890",
    home_name: "Home",
    appType: "Tapo_Android",
  });

  assert.deepEqual(out, {
    username: "[REDACTED]",
    password: "[REDACTED]",
    home_id: "[REDACTED]",
    home_name: "[REDACTED]",
    appType: "Tapo_Android",
  });
});

test("isMotionEventDp — ignores configuration DPs whose names contain motion", () => {
  for (const code of [
    "motion_sensitivity", "motion_record", "motion_tracking", "motion_area",
    "motion_area_switch", "basic_motion", "ipc_motion_calibration",
    "ipc_movement_speed", "humanoid_filter",
  ]) {
    assert.equal(isMotionEventDp(code), false, `${code} configures motion, it is not an event`);
  }
});

test("isMotionEventDp — keeps the real camera and sensor event DPs", () => {
  for (const code of [
    "movement_detect_pic", "doorbell_pic", "ipc_human", "initiative_message",
    "motion", "pir", "motion_sensor", "motion_detect", "movement_detect",
  ]) {
    assert.equal(isMotionEventDp(code), true, `${code} is a real event DP`);
  }
  assert.equal(isMotionEventDp(null), false);
});
