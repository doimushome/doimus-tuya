"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const TuyaDeviceManager = require("../src/shared/TuyaDeviceManager");

const noopLogger = {
  log() {},
  info() {},
  warn() {},
  debug() {},
  error() {},
};

function makeManager(specResponse) {
  const api = {
    log: noopLogger,
    get: async () => specResponse,
  };
  return new TuyaDeviceManager(api, false);
}

// A manager whose `get` answers each path from `routes` (unknown paths fail).
function makeRoutedManager(routes) {
  const api = {
    log: noopLogger,
    get: async (path) => routes[path] || { success: false, code: 1108, msg: "uri path invalid" },
  };
  return new TuyaDeviceManager(api, false);
}

function makeDevice(category, status = []) {
  return { id: "dev-1", name: "Test", category, status, online: true };
}

test("getDeviceSchema — returns specs when API succeeds", async () => {
  const dm = makeManager({
    success: true,
    result: {
      status: [
        { code: "switch_1", type: "Boolean", values: "{}" },
        { code: "cur_current", type: "Integer", values: '{"min":0,"max":25000,"scale":3}' },
      ],
      functions: [{ code: "switch_1", type: "Boolean", values: "{}" }],
    },
  });
  const schema = await dm.getDeviceSchema("dev-1", makeDevice("cz"));
  assert.deepEqual(
    schema.map((s) => [s.code, s.mode]),
    [
      ["cur_current", "ro"],
      ["switch_1", "rw"],
    ],
  );
});

test("getDeviceSchema — falls back to category schema when specs unsupported (code 2009)", async () => {
  const dm = makeManager({ success: false, code: 2009, msg: "not support this device" });
  const schema = await dm.getDeviceSchema(
    "dev-1",
    makeDevice("mobilecam", [{ code: "motion_detect", value: true }]),
  );
  const codes = new Map(schema.map((s) => [s.code, s.mode]));

  // Category-known writable DPs are present as rw.
  assert.equal(codes.get("basic_private"), "rw");
  assert.equal(codes.get("record_switch"), "rw");
  assert.equal(codes.get("ptz_control"), "rw");
  assert.equal(codes.get("basic_nightvision"), "rw");

  // Status-derived DPs are present as ro.
  assert.equal(codes.get("motion_detect"), "ro");
});

test("getDeviceSchema — fallback also folds in the cloud-thing model", async () => {
  const dm = makeRoutedManager({
    "/v1.0/devices/dev-1/specifications": { success: false, code: 2009, msg: "not support this device" },
    "/v2.0/cloud/thing/dev-1/model": {
      success: true,
      result: {
        model: JSON.stringify({
          services: [{
            properties: [
              { abilityId: 237, code: "laser_pointer", typeSpec: { type: "bool" } },
              { abilityId: 105, code: "basic_private", typeSpec: { type: "bool" } },
            ],
          }],
        }),
      },
    },
  });
  const schema = await dm.getDeviceSchema("dev-1", makeDevice("mobilecam", []));
  const codes = new Map(schema.map((s) => [s.code, s.mode]));

  // A DP the category table does not name is still discovered from the model.
  assert.equal(codes.get("laser_pointer"), "ro", "model-only DPs are display-only");
  // The category's writable entry wins over the model's read-only copy.
  assert.equal(codes.get("basic_private"), "rw");
  assert.equal(schema.filter((s) => s.code === "basic_private").length, 1, "no duplicate DP");
});

test("getDeviceSchema — fallback with no device returns empty", async () => {
  const dm = makeManager({ success: false, code: 2009, msg: "not support this device" });
  const schema = await dm.getDeviceSchema("dev-1", null);
  assert.deepEqual(schema, []);
});

test("getShadowProperties — returns the shadow's code/value pairs", async () => {
  const dm = makeRoutedManager({
    "/v2.0/cloud/thing/dev-1/shadow/properties": {
      success: true,
      result: {
        properties: [
          { code: "add_ele", value: 5 },
          { code: "ele", value: 3350001 },
          { code: "cur_power", value: 31532 },
        ],
      },
    },
  });
  assert.deepEqual(await dm.getShadowProperties("dev-1"), [
    { code: "add_ele", value: 5 },
    { code: "ele", value: 3350001 },
    { code: "cur_power", value: 31532 },
  ]);
});

test("getShadowProperties — an unreachable shadow yields an empty list", async () => {
  const dm = makeRoutedManager({});
  assert.deepEqual(await dm.getShadowProperties("dev-1"), []);
});

test("getDeviceSchema — fills the codes the specs omitted from the cloud model", async () => {
  // The specifications endpoint answers with only the actively-reported DPs
  // (add_ele), while the lifetime register ele lives only in the cloud model —
  // it must be merged in, with its scale, or 3350001 would read as 3350001 kWh.
  const model = {
    services: [
      {
        properties: [
          {
            abilityId: 123,
            code: "ele",
            type: "value",
            typeSpec: '{"type":"value","scale":3,"unit":"kw.h","min":0,"max":999999999}',
          },
        ],
      },
    ],
  };
  const dm = makeRoutedManager({
    "/v1.0/devices/dev-1/specifications": {
      success: true,
      result: {
        status: [{ code: "add_ele", type: "Integer", values: '{"min":0,"max":5000000,"scale":2,"unit":"kwh"}' }],
        functions: [],
      },
    },
    "/v2.0/cloud/thing/dev-1/model": { success: true, result: { model: JSON.stringify(model) } },
  });
  const schema = await dm.getDeviceSchema("dev-1", makeDevice("cz"));
  const ele = schema.find((s) => s.code === "ele");
  assert.ok(ele, "ele is merged in from the model");
  assert.equal(ele.mode, "ro", "a model-only DP is display-only");
  assert.equal(ele.property.scale, 3);
});

test("getDeviceSchema — an unavailable model leaves the specs schema intact", async () => {
  const dm = makeRoutedManager({
    "/v1.0/devices/dev-1/specifications": {
      success: true,
      result: {
        status: [{ code: "cur_power", type: "Integer", values: '{"scale":2}' }],
        functions: [],
      },
    },
  });
  const schema = await dm.getDeviceSchema("dev-1", makeDevice("cz"));
  assert.deepEqual(schema.map((s) => s.code), ["cur_power"]);
});

test("withWithheldEnergyRegisters — prepends the shadow registers the status omits", async () => {
  const dm = makeRoutedManager({
    "/v2.0/cloud/thing/dev-1/shadow/properties": {
      success: true,
      result: {
        properties: [
          { code: "ele", value: 3350100 },
          { code: "cost", value: 3350100 },
          { code: "cur_power", value: 1 },
        ],
      },
    },
  });
  const live = [
    { code: "cur_power", value: 31900 },
    { code: "switch_1", value: true },
  ];
  const merged = await dm.withWithheldEnergyRegisters("dev-1", live);
  assert.deepEqual(
    merged.map((s) => s.code),
    ["ele", "cur_power", "switch_1"],
    "only the withheld energy register is added, and it is prepended",
  );
  assert.equal(merged[0].value, 3350100);
  assert.equal(merged[1].value, 31900, "a live reading of the same DP wins");
});

test("withWithheldEnergyRegisters — a failed shadow leaves the live list untouched", async () => {
  const dm = makeRoutedManager({});
  const live = [{ code: "cur_power", value: 31900 }];
  assert.deepEqual(await dm.withWithheldEnergyRegisters("dev-1", live), live);
});

function makeWriteManager(post) {
  return new TuyaDeviceManager({ log: noopLogger, post }, false);
}

test("sendCommands — a 2008 retry uses the DP variant the hardware accepts", async () => {
  const batches = [];
  const dm = makeWriteManager(async (_path, body) => {
    batches.push(body.commands);
    return batches.length === 1
      ? { success: false, code: 2008, msg: "command or value not support" }
      : { success: true, result: { updated: true } };
  });
  const result = await dm.sendCommands("dev-1", [
    { code: "bright_value", value: 500 },
    { code: "temp_value", value: 342 },
  ]);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0], [
    { code: "bright_value", value: 500 },
    { code: "temp_value", value: 342 },
  ]);
  assert.deepEqual(batches[1], [
    { code: "bright_value_v2", value: 500 },
    { code: "temp_value_v2", value: 342 },
  ]);
  assert.deepEqual(result, { updated: true });
});

test("sendCommands — a second rejection is not retried again", async () => {
  const batches = [];
  const dm = makeWriteManager(async (_path, body) => {
    batches.push(body.commands);
    return { success: false, code: 2008, msg: "command or value not support" };
  });
  await dm.sendCommands("dev-1", [{ code: "bright_value", value: 500 }]);
  assert.equal(batches.length, 2, "exactly one variant retry");
});

test("sendCommands — codes without a variant are not retried", async () => {
  const batches = [];
  const dm = makeWriteManager(async (_path, body) => {
    batches.push(body.commands);
    return { success: false, code: 2008, msg: "command or value not support" };
  });
  await dm.sendCommands("dev-1", [{ code: "switch_1", value: true }]);
  assert.equal(batches.length, 1);
});
