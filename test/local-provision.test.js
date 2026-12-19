"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  provisionDevices,
  extractDps,
  hasDpIds,
} = require("../src/cloud/local-provision");

test("extractDps reads the things data model (dp id lives in abilityId)", () => {
  const model = {
    services: [
      {
        properties: [
          {
            abilityId: 1,
            code: "switch_1",
            type: "bool",
            typeSpec: { type: "bool" },
          },
          {
            abilityId: 19,
            code: "cur_power",
            type: "value",
            typeSpec: JSON.stringify({ unit: "W", min: 0, max: 50000, scale: 1 }),
          },
        ],
      },
    ],
  };

  const dps = extractDps({ model: JSON.stringify(model) });

  assert.equal(dps.length, 2);
  assert.deepEqual(dps[0], {
    dpId: 1,
    code: "switch_1",
    type: "Boolean",
    values: JSON.stringify({ type: "bool" }),
    supportLocal: true,
  });
  assert.equal(dps[1].dpId, 19);
  assert.equal(dps[1].type, "Integer");
});

test("extractDps reads specifications, preferring an explicit dp id", () => {
  const dps = extractDps({
    functions: [{ code: "switch_1", type: "Boolean", values: "{}", dp_id: 1 }],
    status: [{ code: "cur_power", type: "Integer", values: '{"min":0}', dp_id: 19 }],
  });

  assert.deepEqual(dps.map((d) => [d.code, d.dpId, d.mode]), [
    ["switch_1", 1, "rw"],
    ["cur_power", 19, "ro"],
  ]);
});

test("extractDps reads the cloud-thing shadow (dp id lives in dp_id)", () => {
  const dps = extractDps({
    properties: [
      { dp_id: 1, code: "switch_1", type: "bool", value: false },
      { dp_id: 19, code: "cur_power", type: "value", value: 0 },
    ],
  });

  assert.deepEqual(dps, [
    { dpId: 1, code: "switch_1", type: "Boolean", values: "{}", supportLocal: true },
    { dpId: 19, code: "cur_power", type: "Integer", values: "{}", supportLocal: true },
  ]);
});

test("extractDps derives the type from typeSpec when the model omits it", () => {
  // The v2.0 cloud-thing model keeps the type inside typeSpec's descriptor;
  // LocalTuya reads it the same way when the high-level type is absent.
  const model = {
    services: [
      {
        properties: [
          { abilityId: 1, code: "switch_1", typeSpec: { type: "bool" } },
          { abilityId: 2, code: "work_mode", typeSpec: { type: "enum", range: ["white", "colour"] } },
        ],
      },
    ],
  };

  const dps = extractDps({ model: JSON.stringify(model) });
  assert.equal(dps[0].type, "Boolean");
  assert.equal(dps[1].type, "Enum");
});

test("extractDps reads the app-sharing shape", () => {
  const dps = extractDps({
    dpStatusRelationDTOS: [
      { dpId: 1, statusCode: "switch_1", valueType: "Boolean", valueDesc: "{}", supportLocal: true },
    ],
  });
  assert.deepEqual(dps, [
    { dpId: 1, code: "switch_1", type: "Boolean", values: "{}", supportLocal: true },
  ]);
});

test("extractDps tolerates junk", () => {
  assert.deepEqual(extractDps(null), []);
  assert.deepEqual(extractDps({}), []);
  assert.deepEqual(extractDps({ model: "not json" }), []);
});

test("hasDpIds requires every DP to be addressable", () => {
  assert.equal(hasDpIds([{ dpId: 1, code: "a" }]), true);
  assert.equal(hasDpIds([{ dpId: 1, code: "a" }, { dpId: null, code: "b" }]), false);
  assert.equal(hasDpIds([]), false);
});

function fakeManager({ devices, model, info, schema }) {
  return {
    devices,
    api: {
      get: async (path) => {
        if (path.includes("/model") && model) return { success: true, result: model };
        if (path.includes("/specifications") && schema) return { success: true, result: schema };
        return { success: false };
      },
    },
    _info: info,
  };
}

test("provisionDevices collects key + address + dp model per device", async () => {
  const dm = fakeManager({
    devices: [{ id: "d1", name: "Plug", category: "cz", product_id: "PK1" }],
    model: {
      model: JSON.stringify({
        services: [{ properties: [{ abilityId: 1, code: "switch_1", type: "bool", typeSpec: {} }] }],
      }),
    },
  });

  const out = await provisionDevices(dm, {
    getInfo: async () => ({ success: true, result: { local_key: "0123456789abcdef", ip: "192.168.50.11" } }),
  });

  assert.equal(out.length, 1);
  assert.equal(out[0].local_key, "0123456789abcdef");
  assert.equal(out[0].ip, "192.168.50.11");
  assert.equal(out[0].dpSource, "things-model");
  assert.equal(out[0].dpModel.supportLocal, true);
  assert.equal(out[0].dpModel.dps[0].dpId, 1);
});

test("provisionDevices skips a device with no local key", async () => {
  const dm = fakeManager({ devices: [{ id: "d1", name: "Battery", category: "sp" }] });
  const out = await provisionDevices(dm, { getInfo: async () => ({ success: true, result: {} }) });
  assert.deepEqual(out, []);
});

test("provisionDevices falls back to the plugin schema when the cloud has no dp ids", async () => {
  const dm = fakeManager({
    devices: [{ id: "d1", name: "Plug", category: "cz" }],
    schema: { functions: [{ code: "switch_1", type: "Boolean", values: "{}" }] },
  });

  const out = await provisionDevices(dm, {
    getInfo: async () => ({ success: true, result: { local_key: "0123456789abcdef", ip: "10.0.0.9" } }),
    getSchema: async () => [{ code: "switch_1", mode: "rw", type: "Boolean", property: {} }],
  });

  assert.equal(out.length, 1);
  assert.equal(out[0].dpModel.supportLocal, false, "no dp ids means it cannot be addressed locally");
  assert.match(out[0].dpSource, /no-dpids/);
  assert.equal(out[0].dpModel.dps[0].dpId, null);
});

test("provisionDevices prefers the source that actually yields dp ids", async () => {
  // The plain specifications endpoint answers with codes but no dp ids, so a
  // schema built from it is unaddressable. The shadow carries the same codes
  // with their dp ids, and must win.
  const seen = [];
  const dm = {
    devices: [{ id: "d1", name: "Plug", category: "cz" }],
    api: {
      get: async (path) => {
        seen.push(path);
        if (path.endsWith("/specifications")) {
          return {
            success: true,
            result: { functions: [{ code: "switch_1", type: "Boolean", values: "{}" }] },
          };
        }
        if (path.endsWith("/shadow/properties")) {
          return {
            success: true,
            result: {
              properties: [
                { dp_id: 1, code: "switch_1", type: "bool", value: false },
                { dp_id: 9, code: "countdown_1", type: "value", value: 0 },
              ],
            },
          };
        }
        return { success: false };
      },
    },
  };

  const out = await provisionDevices(dm, {
    getInfo: async () => ({ success: true, result: { local_key: "0123456789abcdef", ip: "192.168.50.11" } }),
  });

  assert.equal(out.length, 1);
  assert.equal(out[0].dpSource, "shadow-properties", "the dp-id source must win over the id-less one");
  assert.equal(out[0].dpModel.supportLocal, true);
  assert.deepEqual(
    out[0].dpModel.dps.map((d) => [d.code, d.dpId]),
    [
      ["switch_1", 1],
      ["countdown_1", 9],
    ],
  );
  assert.ok(seen.includes("/v2.0/cloud/thing/d1/shadow/properties"));
});
