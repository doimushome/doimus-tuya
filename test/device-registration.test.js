"use strict";

// The account's home device list handed out a device with no `id`, and
// generateUUID's sha256 threw ERR_INVALID_ARG_TYPE — the unhandled rejection
// aborted start() right after the action handler was registered, so the plugin
// stayed half-initialized: actions answered but the command handler never
// came up and every webrtc_command buffered with "handler not ready". These
// tests pin: one torn entry is skipped with a loud error, and the rest of the
// devices still register.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

function loadHandlers() {
  return require(path.resolve(__dirname, "../src/shared/handlers.js"));
}

function goodDevice(id, name) {
  return {
    id,
    name,
    category: "ksdjml",
    schema: [],
    status: [],
  };
}

function makeCtx() {
  return {
    doimusDeviceMap: new Map(),
    lastKnownState: new Map(),
  };
}

function makeApi() {
  const registrations = [];
  const updates = [];
  return {
    registrations,
    updates,
    registerDevice: (d) => registrations.push(d),
    updateDeviceState: (id, state) => updates.push({ id, state }),
  };
}

test("a device with no id is skipped loudly and registration completes", async () => {
  const handlers = loadHandlers();
  const api = makeApi();
  const logs = [];
  const log = (level, msg) => logs.push({ level, msg });
  const ctx = makeCtx();

  await handlers.registerDevicesWithDoimus(
    api,
    { devices: [goodDevice("tuya-a", "Peephole"), { name: "Ghost" }, goodDevice("tuya-b", "Plug")] },
    {},
    ctx,
    log,
  );

  const registered = api.registrations.map((d) => d.name);
  assert.deepEqual(registered, ["Peephole", "Plug"], "the good devices must still register");

  const torn = logs.find((l) => l.level === "error" && l.msg.includes("no id"));
  assert.ok(torn, "the torn entry must be an error log, not silence");

  const complete = logs.find((l) => l.msg === "Device registration complete.");
  assert.ok(complete, "registration must reach the end (start() continues past it)");

  // Both directions of the device map stay populated for the good devices.
  assert.ok(ctx.doimusDeviceMap.get("tuya-a"));
  assert.ok(ctx.doimusDeviceMap.get("tuya-b"));
});

test("a fully healthy list ends with the completion marker", async () => {
  const handlers = loadHandlers();
  const api = makeApi();
  const logs = [];
  const log = (level, msg) => logs.push({ level, msg });
  const ctx = makeCtx();

  await handlers.registerDevicesWithDoimus(
    api,
    { devices: [goodDevice("tuya-x", "Cam"), goodDevice("tuya-y", "Lamp")] },
    {},
    ctx,
    log,
  );

  assert.equal(api.registrations.length, 2);
  assert.ok(logs.find((l) => l.msg === "Device registration complete."));
  assert.ok(!logs.some((l) => l.level === "error"), "no errors on a clean list");
});

test("a device whose registration throws is skipped, not fatal", async () => {
  const handlers = loadHandlers();
  const api = makeApi();
  const logs = [];
  const log = (level, msg) => logs.push({ level, msg });
  const ctx = makeCtx();

  const broken = goodDevice("tuya-z", "Broken schema");
  // A schema without .find is contrived, but it is exactly the class of torn
  // vendor data that took start() down: any throw inside the per-device body
  // must skip the device, not the platform.
  broken.schema = null;
  await handlers.registerDevicesWithDoimus(
    api,
    { devices: [goodDevice("tuya-ok", "Good"), broken] },
    {},
    ctx,
    log,
  );

  assert.deepEqual(api.registrations.map((d) => d.name), ["Good"]);
  const skip = logs.find(
    (l) => l.level === "error" && l.msg.includes("failed to register"),
  );
  assert.ok(skip, "the failure must be logged as an error");
  assert.ok(logs.find((l) => l.msg === "Device registration complete."));
});

// ── the energy baseline is anchored on a real reading, not a placeholder ──

const TuyaDeviceManager = require("../src/shared/TuyaDeviceManager");

const noopLogger = {
  log() {},
  info() {},
  warn() {},
  debug() {},
  error() {},
};

// A manager whose `get` answers each path from `routes` (unknown paths fail).
function routedManager(routes) {
  const api = {
    log: noopLogger,
    get: async (path) =>
      routes[path] || { success: false, code: 1108, msg: "uri path invalid" },
  };
  return new TuyaDeviceManager(api, false);
}

// A metering device as the account list hands it over: the DP model with
// PLACEHOLDER values (a meter that is on and drawing 319 W reads off and 0).
function meteringDevice(id, name) {
  return {
    id,
    name,
    category: "cz",
    schema: [
      { code: "switch_1", mode: "rw", type: "Boolean", property: {} },
      { code: "ele", mode: "ro", type: "Integer", property: { scale: 3, unit: "kw.h" } },
      { code: "cur_power", mode: "ro", type: "Integer", property: { scale: 2 } },
      { code: "add_ele", mode: "ro", type: "Integer", property: { scale: 2 } },
    ],
    status: [
      { code: "switch_1", value: false },
      { code: "ele", value: 0 },
      { code: "cur_power", value: 0 },
      { code: "add_ele", value: 0 },
    ],
    online: true,
  };
}

test("registration reads the meter instead of trusting the placeholder list", async () => {
  const handlers = loadHandlers();
  const dm = routedManager({
    "/v1.0/devices/meter-1": {
      success: true,
      result: {
        online: false,
        status: [
          { code: "switch_1", value: true },
          { code: "cur_power", value: 31900 },
          { code: "add_ele", value: 5 },
        ],
      },
    },
    "/v2.0/cloud/thing/meter-1/shadow/properties": {
      success: true,
      result: {
        properties: [
          { code: "ele", value: 3350100 },
          { code: "add_ele", value: 5 },
        ],
      },
    },
  });
  dm.devices = [meteringDevice("meter-1", "Energy Meter")];

  const api = makeApi();
  await handlers.registerDevicesWithDoimus(api, dm, {}, makeCtx(), () => {});

  const state = api.registrations[0].state;
  assert.equal(state.energy, 3350100 / 1000, "energy is the real register, not the placeholder 0");
  assert.equal(state.power, 319, "power is the real reading");
  assert.equal(state.on, true, "a switch that is on must not register as off");
  assert.equal(state.online, false, "the fresh online flag wins over the list's");
});

test("a failed status read registers without an energy reading", async () => {
  const handlers = loadHandlers();
  const dm = routedManager({}); // every path fails
  dm.devices = [meteringDevice("meter-2", "Energy Meter")];

  const api = makeApi();
  await handlers.registerDevicesWithDoimus(api, dm, {}, makeCtx(), () => {});

  const state = api.registrations[0].state;
  assert.equal(
    "energy" in state,
    false,
    "a placeholder zero must never seed the hub's energy baseline",
  );
});

// The hub keeps a state key a re-registration no longer sends, so a camera that
// once carried an `on` value showed On forever — its DP model has no on/off
// datapoint, so nothing could ever write false. Registration must drop it.
test("a camera with no power DP has its stale on state dropped", async () => {
  const handlers = loadHandlers();
  const api = makeApi();
  const peephole = goodDevice("tuya-peep", "Peephole");
  peephole.schema = [{ code: "record_switch", type: "Boolean", mode: "rw" }];

  await handlers.registerDevicesWithDoimus(api, { devices: [peephole] }, {}, makeCtx(), () => {});

  const removed = api.updates.find((u) => u.state._remove_state?.includes("on"));
  assert.ok(removed, "the stale on key must be cleared for a camera without a power DP");
  assert.ok(!api.registrations[0].capabilities.includes("on"));
});

test("a camera with a writable power DP keeps on and drops nothing", async () => {
  const handlers = loadHandlers();
  const api = makeApi();
  const camera = goodDevice("tuya-cam", "Camera");
  camera.schema = [{ code: "switch", type: "Boolean", mode: "rw" }];

  await handlers.registerDevicesWithDoimus(api, { devices: [camera] }, {}, makeCtx(), () => {});

  assert.ok(api.registrations[0].capabilities.includes("on"));
  assert.equal(api.updates.length, 0, "nothing to clear for a camera that can be switched");
});

// Same stale-key class as `on`: the hub keeps an SD percentage the plugin no
// longer publishes, so a camera that reports no usable card must clear it.
test("a camera whose status reports no SD card drops the stale percentage", async () => {
  const handlers = loadHandlers();
  const api = makeApi();
  const camera = goodDevice("tuya-sd", "Camera");
  camera.schema = [{ code: "switch", type: "Boolean", mode: "rw" }];
  camera.status = [{ code: "sd_storge", value: "0|0|0" }];

  await handlers.registerDevicesWithDoimus(api, { devices: [camera] }, {}, makeCtx(), () => {});

  const removed = api.updates.find((u) => u.state._remove_state?.includes("sd_used_percent"));
  assert.ok(removed, "a zero-total SD report must clear a stale percentage");
});

test("a camera with a usable SD card keeps its percentage", async () => {
  const handlers = loadHandlers();
  const api = makeApi();
  const camera = goodDevice("tuya-sd2", "Camera");
  camera.schema = [{ code: "switch", type: "Boolean", mode: "rw" }];
  camera.status = [{ code: "sd_storge", value: "1000|650|350" }];

  await handlers.registerDevicesWithDoimus(api, { devices: [camera] }, {}, makeCtx(), () => {});

  assert.equal(api.registrations[0].state.sd_used_percent, 65);
  assert.equal(api.updates.length, 0, "a real card reading must not be cleared");
});
