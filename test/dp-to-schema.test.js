"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { dpsToSchema, dpsToDpMap, buildFromDpModel } = require("../src/dp/to-schema");
const LocalDeviceManager = require("../src/local/LocalDeviceManager");

// The DP set actually reported by the real "Zigbee Plug" (see
// docs/local-devices.md), shaped as the sharing gateway returns it.
const ZIGBEE_PLUG_DPS = [
  { dpId: 1, code: "switch_1", type: "Boolean", values: "{}", supportLocal: true },
  { dpId: 9, code: "countdown_1", type: "Integer", values: '{"unit":"s","min":0,"max":86400,"scale":0,"step":1}', supportLocal: true },
  { dpId: 19, code: "cur_power", type: "Integer", values: '{"unit":"W","min":0,"max":50000,"scale":1,"step":1}', supportLocal: true },
  { dpId: 20, code: "cur_voltage", type: "Integer", values: '{"unit":"V","min":0,"max":5000,"scale":1,"step":1}', supportLocal: true },
  { dpId: 41, code: "child_lock", type: "Boolean", values: "{}", supportLocal: true },
];

test("dpsToSchema parses Integer ranges and sorts by code", () => {
  const schema = dpsToSchema(ZIGBEE_PLUG_DPS);

  assert.deepEqual(schema.map((s) => s.code), [
    "child_lock",
    "countdown_1",
    "cur_power",
    "cur_voltage",
    "switch_1",
  ]);
  const countdown = schema.find((s) => s.code === "countdown_1");
  assert.deepEqual(countdown.property, {
    min: 0,
    max: 86400,
    scale: 0,
    step: 1,
    unit: "s",
  });
  assert.equal(schema.find((s) => s.code === "switch_1").type, "Boolean");
});

test("dpsToSchema reads Enum ranges and tolerates junk values", () => {
  const schema = dpsToSchema([
    { dpId: 2, code: "work_mode", type: "Enum", values: '{"range":["white","colour"]}' },
    { dpId: 3, code: "broken", type: "Integer", values: "not json" },
    { dpId: 4, code: "obj", type: "Integer", values: { min: 1, max: 2 } },
  ]);

  assert.deepEqual(schema.find((s) => s.code === "work_mode").property, {
    range: ["white", "colour"],
  });
  assert.deepEqual(schema.find((s) => s.code === "broken").property, {
    min: undefined,
    max: undefined,
    scale: undefined,
    step: undefined,
    unit: undefined,
  });
  assert.equal(schema.find((s) => s.code === "obj").property.max, 2);
});

test("dpsToSchema marks non-local DPs read-only", () => {
  const schema = dpsToSchema([
    { dpId: 1, code: "switch_1", type: "Boolean", values: "{}", supportLocal: true },
    { dpId: 201, code: "ir_send", type: "Json", values: "{}", supportLocal: false },
  ]);
  assert.equal(schema.find((s) => s.code === "switch_1").mode, "rw");
  assert.equal(schema.find((s) => s.code === "ir_send").mode, "ro");
});

test("dpsToDpMap is what sending a command needs", () => {
  assert.deepEqual(dpsToDpMap(ZIGBEE_PLUG_DPS), {
    switch_1: 1,
    countdown_1: 9,
    cur_power: 19,
    cur_voltage: 20,
    child_lock: 41,
  });
});

test("buildFromDpModel reports local support and the product key", () => {
  const built = buildFromDpModel({ productKey: "PK1", supportLocal: true, dps: ZIGBEE_PLUG_DPS });
  assert.equal(built.supportLocal, true);
  assert.equal(built.productKey, "PK1");
  assert.equal(built.schema.length, 5);
  assert.equal(built.dpMap.switch_1, 1);
});

test("dpsToSchema turns enumMap metadata into mapping entries", () => {
  const schema = dpsToSchema([
    {
      dpId: 2,
      code: "control",
      type: "Enum",
      values: '{"range":["0","1","2"]}',
      enumMap: '{"0":"open","1":"stop","2":"close"}',
    },
  ]);
  assert.deepEqual(schema[0].mapping, [
    { dps_val: "0", value: "open" },
    { dps_val: "1", value: "stop" },
    { dps_val: "2", value: "close" },
  ]);
});

test("dpsToSchema drops identity enum pairs and empty enumMap", () => {
  const schema = dpsToSchema([
    { dpId: 2, code: "colour_mode", type: "Enum", values: '{"range":["white","colour"]}', enumMap: '{"white":"white","colour":"colour"}' },
    { dpId: 3, code: "plain", type: "Enum", values: '{"range":["a"]}', enumMap: "{}" },
  ]);
  assert.equal(schema.find((s) => s.code === "colour_mode").mapping, undefined);
  assert.equal(schema.find((s) => s.code === "plain").mapping, undefined);
});

test("dpsToSchema turns Bitmap labels into named flag definitions", () => {
  const schema = dpsToSchema([
    {
      dpId: 9,
      code: "fault",
      type: "Bitmap",
      values: '{"label":["over_current","over_voltage","under_voltage"]}',
    },
  ]);
  assert.deepEqual(schema[0].bits, [
    { mask: 1, name: "over_current" },
    { mask: 2, name: "over_voltage" },
    { mask: 4, name: "under_voltage" },
  ]);
});

// End-to-end through the manager: a device provisioned by the account link gets
// a real schema and DP map with no hand-written configuration.
test("LocalDeviceManager builds a provisioned device from its DP model", () => {
  const manager = new LocalDeviceManager(
    {
      autoDiscoverDevices: false,
      provisioned: [
        {
          id: "bf1234567890abcdef",
          local_key: "0123456789abcdef",
          ip: "192.168.50.11",
          name: "Zigbee Plug",
          category: "cz",
          product_id: "PK1",
          dpModel: { productKey: "PK1", supportLocal: true, dps: ZIGBEE_PLUG_DPS },
        },
      ],
    },
    false,
    () => {},
  );

  manager.initLocalDevices();

  const device = manager.getDevice("bf1234567890abcdef");
  assert.ok(device, "provisioned device should be registered");
  assert.equal(device.local_key, "0123456789abcdef");
  assert.equal(device.ip, "192.168.50.11");
  assert.equal(device.version, "auto", "no protocol known yet -> auto-detect");
  assert.equal(device.schema.length, 5);
  assert.deepEqual(device.dpMap, { switch_1: 1, countdown_1: 9, cur_power: 19, cur_voltage: 20, child_lock: 41 });
  // The DP map must win over the built-in default code->dp table.
  assert.equal(manager._getDpMap(device).cur_power, 19);
});

test("LocalDeviceManager still supports hand-configured devices", () => {
  const manager = new LocalDeviceManager(
    {
      autoDiscoverDevices: false,
      devices: [{ tuyaDeviceId: "hand1", tuyaKey: "0123456789abcdef", ip: "10.0.0.5", protocolVersion: "3.3" }],
    },
    false,
    () => {},
  );

  manager.initLocalDevices();

  const device = manager.getDevice("hand1");
  assert.equal(device.version, "3.3", "an explicit protocol must be kept");
  assert.ok(device.schema.length > 0, "synthetic schema is still the fallback");
  assert.equal(device.dpMap, undefined, "no DP model -> no override map");
  assert.equal(manager._getDpMap(device).switch_1, 1);
});
