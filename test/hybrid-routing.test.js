"use strict";

// Hybrid routing: a command for a device the local layer has connected goes out
// over the LAN; everything else — no local device, a device that is offline, or
// a local write that fails — must fall back to the cloud. These fakes stand in
// for the two device managers so the decision is exercised without hardware.

const test = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");

const TuyaHybridDeviceManager = require("../src/shared/TuyaHybridDeviceManager");

function makeManagers({ localDevices = [], localThrows = false } = {}) {
  const calls = { local: [], cloud: [] };

  const cloud = new EventEmitter();
  cloud.api = { log: () => {}, forceIPv4: false };
  cloud.devices = [{ id: "remote-1", name: "Cloud only" }];
  cloud.getDevice = (id) => cloud.devices.find((d) => d.id === id) || null;
  cloud.sendCommands = async (id, commands) => {
    calls.cloud.push({ id, commands });
    return { via: "cloud" };
  };

  const local = new EventEmitter();
  local.devices = localDevices;
  local.getDevice = (id) => local.devices.find((d) => d.id === id) || null;
  local.sendCommands = async (id, commands) => {
    calls.local.push({ id, commands });
    if (localThrows) throw new Error("socket gone");
    return { via: "local" };
  };
  local.stopLocalDevices = () => {};
  local.pullDevices = async () => local.devices;

  const hybrid = new TuyaHybridDeviceManager(cloud, local, false);
  return { hybrid, cloud, local, calls };
}

test("a command for a locally-connected device goes out over the LAN", async () => {
  const { hybrid, calls } = makeManagers({
    localDevices: [{ id: "blind-1", name: "Blind", online: true }],
  });

  const res = await hybrid.sendCommands("blind-1", [{ code: "position", value: 10 }]);

  assert.equal(calls.local.length, 1, "the local layer must carry the command");
  assert.equal(calls.cloud.length, 0, "the cloud must not be used when the device is local");
  assert.deepEqual(calls.local[0], { id: "blind-1", commands: [{ code: "position", value: 10 }] });
  assert.deepEqual(res, { via: "local" });
});

test("a device the local layer reports offline is controlled through the cloud", async () => {
  const { hybrid, calls } = makeManagers({
    localDevices: [{ id: "blind-1", name: "Blind", online: false }],
  });

  await hybrid.sendCommands("blind-1", [{ code: "position", value: 10 }]);

  assert.equal(calls.local.length, 0, "an offline local device must not be dialled");
  assert.equal(calls.cloud.length, 1, "the cloud is the fallback");
});

test("a device the local layer never registered goes to the cloud", async () => {
  const { hybrid, calls } = makeManagers({ localDevices: [] });

  await hybrid.sendCommands("remote-1", [{ code: "switch_1", value: true }]);

  assert.equal(calls.local.length, 0);
  assert.equal(calls.cloud.length, 1);
  assert.equal(calls.cloud[0].id, "remote-1");
});

test("a local write that fails falls back to the cloud", async () => {
  const { hybrid, calls } = makeManagers({
    localDevices: [{ id: "blind-1", name: "Blind", online: true }],
    localThrows: true,
  });

  await hybrid.sendCommands("blind-1", [{ code: "position", value: 10 }]);

  assert.equal(calls.local.length, 1, "the local layer is tried first");
  assert.equal(calls.cloud.length, 1, "and the cloud is the fallback when it fails");
});

test("getDevice prefers the local view, then falls back to the cloud's", () => {
  const { hybrid } = makeManagers({
    localDevices: [{ id: "blind-1", name: "Blind", online: true }],
  });

  assert.equal(hybrid.getDevice("blind-1").name, "Blind");
  assert.equal(hybrid.getDevice("remote-1").name, "Cloud only");
  assert.equal(hybrid.getDevice("nope"), null);
});

test("devices merges both layers without duplicating shared ids", () => {
  const { hybrid } = makeManagers({
    localDevices: [
      { id: "blind-1", name: "Blind", online: true },
      { id: "remote-1", name: "Local copy", online: true },
    ],
  });

  const ids = hybrid.devices.map((d) => d.id);
  assert.deepEqual(ids, ["blind-1", "remote-1"], "each id appears once");
  assert.equal(hybrid.devices[0].name, "Blind");
});
