"use strict";

// The local reconcile sweep runs on a timer to keep the hub's copy of device
// state fresh. On the local path a state query is a LAN frame, and for a
// sleeping battery camera that frame is a wake. The sweep used to send one
// every 60 seconds, forever, with nobody watching the stream — the drain this
// plugin already documents elsewhere as having flattened a peephole's battery
// in a day.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const LocalDeviceManager = require("../src/local/LocalDeviceManager");

/** Stands in for a LocalDevice: records every state query it is asked for. */
class FakeConnection extends EventEmitter {
  constructor(id) {
    super();
    this.id = id;
    this.queried = [];
    this.registered = [];
    this.subDeviceQueries = 0;
    this.connected = true;
  }
  queryState() {
    this.queried.push("self");
  }
  queryStateChild(cid) {
    this.queried.push(cid);
  }
  registerChild(cid) {
    this.registered.push(cid);
  }
  querySubDevices() {
    this.subDeviceQueries++;
  }
}

function managerWith(devices, extra) {
  const m = new LocalDeviceManager(
    Object.assign({ autoDiscoverDevices: false, devices: devices || [] }, extra || {}),
    false,
    () => {},
  );
  m.initLocalDevices();
  return m;
}

/** Give each provisioned device a live fake connection. */
function connect(manager) {
  for (const device of manager.devices) {
    manager.localDevices.set(device.id, new FakeConnection(device.id));
  }
}

const CAMERA = {
  tuyaDeviceId: "peephole1",
  tuyaKey: "0123456789abcdef",
  ip: "10.0.0.3",
  category: "sp", // camera / peephole category
};
const PLUG = {
  tuyaDeviceId: "plug1",
  tuyaKey: "0123456789abcdef",
  ip: "10.0.0.2",
  category: "cz",
};

test("reconcile skips cameras and still queries everything else", async () => {
  const manager = managerWith([CAMERA, PLUG]);
  connect(manager);

  // The camera must be recognisable as one: the DP model is what the real
  // link supplies, and isCameraDevice falls back to it when the category is
  // unmapped. Set the category explicitly so the test does not depend on that.
  const cam = manager.getDevice("peephole1");
  assert.ok(cam, "camera device should exist");

  const res = await manager.refreshAllDeviceStatus();

  const camConn = manager.localDevices.get("peephole1");
  assert.deepEqual(
    camConn.queried,
    [],
    "reconcile must not send a state query to a camera (it wakes it)",
  );

  const plugConn = manager.localDevices.get("plug1");
  assert.deepEqual(plugConn.queried, ["self"], "mains devices are still refreshed");

  assert.equal(res.skipped, 1, "the skipped camera should be reported");
  assert.equal(res.devices, 1, "only the non-camera was queried");
});

test("reconcile reports nothing skipped when there are no cameras", async () => {
  const manager = managerWith([PLUG]);
  connect(manager);

  const res = await manager.refreshAllDeviceStatus();

  assert.equal(res.skipped, 0);
  assert.equal(res.devices, 1);
  assert.deepEqual(manager.localDevices.get("plug1").queried, ["self"]);
});

test("reconcile skips a camera child behind a gateway but not other children", async () => {
  // A sub-device is only recognised as one when it carries a 16-hex node id
  // (the wire address a gateway uses to reach it) and no address of its own.
  const manager = managerWith([
    {
      tuyaDeviceId: "hub1",
      tuyaKey: "0123456789abcdef",
      ip: "10.0.0.1",
      category: "wg2",
    },
  ]);
  manager._registerDeviceConfig({
    id: "childcam",
    node_id: "aaaaaaaaaaaaaaa1",
    category: "sp",
  });
  manager._registerDeviceConfig({
    id: "childplug",
    node_id: "bbbbbbbbbbbbbbb2",
    category: "cz",
  });
  manager._wireChildren();
  connect(manager);

  const res = await manager.refreshAllDeviceStatus();

  const hubConn = manager.localDevices.get("hub1");
  assert.ok(
    !hubConn.queried.includes("aaaaaaaaaaaaaaa1"),
    "reconcile must not query a camera child (it wakes it)",
  );
  assert.ok(
    hubConn.queried.includes("bbbbbbbbbbbbbbb2"),
    "non-camera children are still queried",
  );
  assert.ok(res.skipped >= 1, "the camera child should be counted as skipped");
});
