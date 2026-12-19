"use strict";

// The hub's copy of a device must not go stale just because a push update was
// missed, the channel dropped, or our own command's echo never arrived. The
// reconciliation layer re-reads state — on a timer, after a command, on a
// reconnect — and merges it, so freshness never depends on a restart or a
// re-link. These tests pin the merge semantics and the LAN-first ordering.

const test = require("node:test");
const assert = require("node:assert/strict");

const TuyaDeviceManager = require("../src/shared/TuyaDeviceManager");
const TuyaHomeDeviceManager = require("../src/cloud/device/TuyaHomeDeviceManager");
const TuyaHybridDeviceManager = require("../src/shared/TuyaHybridDeviceManager");

const Events = TuyaDeviceManager.Events;
const noopLogger = { log() {}, info() {}, warn() {}, debug() {}, error() {} };

function makeManager(api = { log: noopLogger, get: async () => ({ success: false }) }) {
  return new TuyaDeviceManager(api, false);
}

function blind(id, position) {
  return {
    id,
    name: "Blind",
    category: "cl",
    online: true,
    status: [{ code: "percent_control", value: position }],
  };
}

test("applyFreshStatuses merges a changed value and emits once", () => {
  const dm = makeManager();
  dm.devices.push(blind("d1", 1));

  const events = [];
  dm.on(Events.DEVICE_STATUS_UPDATE, (dev, status) => events.push({ id: dev.id, status }));

  const r = dm.applyFreshStatuses([
    { id: "d1", online: true, status: [{ code: "percent_control", value: 100 }] },
  ]);

  assert.equal(r.devices, 1);
  assert.equal(r.changed, 1);
  assert.equal(events.length, 1, "one emit for the changed device");
  assert.equal(dm.getDevice("d1").status.find((s) => s.code === "percent_control").value, 100);
});

test("applyFreshStatuses is silent when nothing moved", () => {
  const dm = makeManager();
  dm.devices.push(blind("d1", 100));

  const events = [];
  dm.on(Events.DEVICE_STATUS_UPDATE, () => events.push(1));

  const r = dm.applyFreshStatuses([
    { id: "d1", online: true, status: [{ code: "percent_control", value: 100 }] },
  ]);

  assert.equal(r.changed, 0);
  assert.equal(events.length, 0, "no emit when the value is unchanged");
});

test("applyFreshStatuses treats an online transition as a change", () => {
  const dm = makeManager();
  const dev = blind("d1", 100);
  dev.online = false;
  dm.devices.push(dev);

  const r = dm.applyFreshStatuses([{ id: "d1", online: true, status: [] }]);
  assert.equal(r.changed, 1);
  assert.equal(dm.getDevice("d1").online, true);
});

test("refreshDeviceState reads one device through getDeviceInfo", async () => {
  const calls = [];
  const api = {
    log: noopLogger,
    get: async (path) => {
      calls.push(path);
      return {
        success: true,
        result: { online: true, status: [{ code: "percent_control", value: 42 }] },
      };
    },
  };
  const dm = makeManager(api);
  dm.devices.push(blind("d1", 1));

  const r = await dm.refreshDeviceState("d1");

  assert.deepEqual(calls, ["/v1.0/devices/d1"]);
  assert.equal(r.refreshed, true);
  assert.equal(r.changed, 1);
  assert.equal(dm.getDevice("d1").status.find((s) => s.code === "percent_control").value, 42);
});

test("refreshDeviceState reports not-refreshed when the read fails", async () => {
  const api = { log: noopLogger, get: async () => ({ success: false, code: 2009 }) };
  const dm = makeManager(api);
  dm.devices.push(blind("d1", 1));

  const r = await dm.refreshDeviceState("d1");
  assert.equal(r.refreshed, false);
});

test("refreshAllDeviceStatus honours skipIds", async () => {
  const dm = makeManager();
  dm.fetchDeviceStatuses = async () => [
    { id: "a", status: [{ code: "switch_1", value: true }], online: true },
    { id: "b", status: [{ code: "switch_1", value: true }], online: true },
  ];
  dm.devices.push({ id: "a", name: "A", category: "cz", online: true, status: [{ code: "switch_1", value: false }] });
  dm.devices.push({ id: "b", name: "B", category: "cz", online: true, status: [{ code: "switch_1", value: false }] });

  const events = [];
  dm.on(Events.DEVICE_STATUS_UPDATE, (d) => events.push(d.id));

  const r = await dm.refreshAllDeviceStatus({ skipIds: new Set(["a"]) });
  assert.equal(r.devices, 1, "only the non-skipped device was considered");
  assert.equal(r.changed, 1);
  assert.deepEqual(events, ["b"]);
});

test("home manager fetchDeviceStatuses reads every home", async () => {
  const paths = [];
  const api = {
    log: noopLogger,
    get: async (path) => {
      paths.push(path);
      return {
        success: true,
        result: [{ id: "d1", status: [{ code: "percent_control", value: 5 }], online: true }],
      };
    },
  };
  const dm = new TuyaHomeDeviceManager(api, false);
  dm.ownerIDs = ["home1", "home2"];

  const out = await dm.fetchDeviceStatuses();

  assert.deepEqual(paths, ["/v1.0/homes/home1/devices", "/v1.0/homes/home2/devices"]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { id: "d1", status: [{ code: "percent_control", value: 5 }], online: true });
});

function fakeLocal(overrides = {}) {
  return Object.assign(
    {
      devices: [],
      localDevices: new Map(),
      getDevice: () => null,
      on() {},
      refreshAllDeviceStatus: async () => ({ devices: 0, changed: 0 }),
      refreshDeviceState: async () => ({ refreshed: false, changed: 0 }),
    },
    overrides,
  );
}

test("hybrid refreshDeviceState prefers the local layer when it can answer", async () => {
  const cloud = makeManager();
  const local = fakeLocal({
    getDevice: () => ({ id: "d1", name: "T" }),
    refreshDeviceState: async () => ({ refreshed: true, changed: 1 }),
  });
  const hybrid = new TuyaHybridDeviceManager(cloud, local, false);

  const r = await hybrid.refreshDeviceState("d1");
  assert.deepEqual(r, { refreshed: true, changed: 1 });
});

test("hybrid refreshDeviceState falls back to the cloud when local cannot answer", async () => {
  const api = {
    log: noopLogger,
    get: async () => ({
      success: true,
      result: { online: true, status: [{ code: "percent_control", value: 7 }] },
    }),
  };
  const cloud = makeManager(api);
  cloud.devices.push(blind("d1", 1));
  const local = fakeLocal({ getDevice: () => ({ id: "d1", name: "T" }), refreshDeviceState: async () => ({ refreshed: false, changed: 0 }) });
  const hybrid = new TuyaHybridDeviceManager(cloud, local, false);

  const r = await hybrid.refreshDeviceState("d1");
  assert.equal(r.refreshed, true);
  assert.equal(r.changed, 1);
});

test("hybrid refresh skips locally-connected ids in the cloud pass", async () => {
  const cloud = makeManager();
  cloud.fetchDeviceStatuses = async () => [
    { id: "lan", status: [{ code: "switch_1", value: true }], online: true },
    { id: "wan", status: [{ code: "switch_1", value: true }], online: true },
  ];
  cloud.devices.push({ id: "lan", name: "L", category: "cz", online: true, status: [{ code: "switch_1", value: false }] });
  cloud.devices.push({ id: "wan", name: "W", category: "cz", online: true, status: [{ code: "switch_1", value: false }] });

  const local = fakeLocal({ localDevices: new Map([["lan", { connected: true }]]) });
  const hybrid = new TuyaHybridDeviceManager(cloud, local, false);

  const events = [];
  hybrid.on(Events.DEVICE_STATUS_UPDATE, (d) => events.push(d.id));

  await hybrid.refreshAllDeviceStatus();

  assert.ok(events.includes("wan"), "cloud-only device is refreshed from the API");
  assert.ok(!events.includes("lan"), "locally-served device is not also read from the cloud");
});
