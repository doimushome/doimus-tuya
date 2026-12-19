"use strict";

// A device whose local key was rotated (re-paired, or relinked to the account)
// accepts the socket but cannot decrypt anything, so from the local layer it
// looks exactly like a device that answers on no protocol. Rather than leaving
// it dead forever, the manager must ask the provisioning path for fresh
// credentials and reconnect — while a manager with no such hook must behave
// exactly as before.

const test = require("node:test");
const assert = require("node:assert/strict");

const LocalDeviceManager = require("../src/local/LocalDeviceManager");

const OLD_KEY = "0123456789abcdef";
const NEW_KEY = "fedcba9876543210";

function managerWithDevice(refetchDevice) {
  const manager = new LocalDeviceManager(
    {
      autoDiscoverDevices: false,
      provisioned: [
        { id: "dev-1", local_key: OLD_KEY, ip: "10.0.0.5", name: "Plug", version: "auto" },
      ],
    },
    false,
    () => {},
    refetchDevice,
  );
  manager.initLocalDevices();
  return manager;
}

// Stand-in for the live connection the manager would otherwise be holding.
const fakeLocalDevice = () => ({ disconnect() {} });

// Three silent handshakes on every version is what it takes to reach the point
// where the manager used to give up.
async function failHandshakeRepeatedly(manager, device) {
  for (let i = 0; i < 3; i++) {
    await manager._protocolGuessFailed(device, fakeLocalDevice());
  }
}

test("a rotated local key is refetched and the device reconnects with it", async () => {
  const refetch = async (id) => ({ id, local_key: NEW_KEY, ip: "10.0.0.9", node_id: "" });
  const manager = managerWithDevice(refetch);
  const device = manager.getDevice("dev-1");

  const reconnected = [];
  manager._createConnection = (id) => {
    reconnected.push(id);
    return null;
  };
  manager._stopConnection = () => {};

  await failHandshakeRepeatedly(manager, device);

  assert.equal(device.local_key, NEW_KEY, "the device must hold the new key");
  assert.equal(device.ip, "10.0.0.9", "and the address that came with it");
  assert.deepEqual(reconnected, ["dev-1"], "and be dialled again");
});

test("without a refetch callback the device is left alone, as before", async () => {
  const manager = managerWithDevice(null);
  const device = manager.getDevice("dev-1");

  const reconnected = [];
  manager._createConnection = (id) => {
    reconnected.push(id);
    return null;
  };

  await failHandshakeRepeatedly(manager, device);

  assert.equal(device.local_key, OLD_KEY, "the stored key must be untouched");
  assert.deepEqual(reconnected, [], "and nothing is reconnected");
  assert.equal(manager.localDevices.has("dev-1"), false);
});

test("a device the cloud still reports the same key for is not dialled again", async () => {
  // The key only rotated if the cloud hands back a different one; reconnecting
  // on the same key would just fail again and loop.
  const refetch = async (id) => ({ id, local_key: OLD_KEY, ip: "10.0.0.5" });
  const manager = managerWithDevice(refetch);
  const device = manager.getDevice("dev-1");

  const reconnected = [];
  manager._createConnection = (id) => {
    reconnected.push(id);
    return null;
  };
  manager._stopConnection = () => {};

  await failHandshakeRepeatedly(manager, device);

  assert.deepEqual(reconnected, [], "an unchanged key must not cause a reconnect loop");
  assert.equal(device.local_key, OLD_KEY);
});
