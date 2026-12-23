"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const LocalDeviceManager = require("../src/local/LocalDeviceManager");
const { Events } = require("../src/shared/TuyaDeviceManager");

/** Stands in for a LocalDevice: only the events and calls the manager uses. */
class FakeConnection extends EventEmitter {
  constructor(id) {
    super();
    this.id = id;
    this.disconnected = false;
    this.asked = 0;
    this.queried = [];
    this.registered = [];
  }
  disconnect() {
    this.disconnected = true;
  }
  querySubDevices() {
    this.asked++;
  }
  queryStateChild(cid) {
    this.queried.push(cid);
  }
  registerChild(cid) {
    this.registered.push(cid);
  }
}

function managerWith(devices, extra) {
  const manager = new LocalDeviceManager(
    Object.assign({ autoDiscoverDevices: false, devices: devices || [] }, extra || {}),
    false,
    () => {},
  );
  manager.initLocalDevices();
  return manager;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function attach(manager, deviceId) {
  const device = manager.getDevice(deviceId);
  const connection = new FakeConnection(deviceId);
  manager._attachLocalHandlers(device, connection);
  return { device, connection };
}

test("a local device entry with no id is ignored", () => {
  const manager = managerWith([{ dpMapping: {} }]);
  assert.equal(manager.devices.length, 0);
  assert.equal(manager.getDevice(undefined), undefined);
});

test("an unknown child frame does not resolve to a phantom device", () => {
  const manager = managerWith([
    { tuyaDeviceId: "gateway", tuyaKey: "0123456789abcdef", ip: "10.0.0.1", protocolVersion: "3.4" },
    { dpMapping: {} },
  ]);
  assert.equal(manager._childOf("gateway", "a000000000000001"), null);
});

test("a stored version is kept while the device never reaches the socket", () => {
  const manager = managerWith([
    { tuyaDeviceId: "d1", tuyaKey: "0123456789abcdef", ip: "10.0.0.1", protocolVersion: "3.5" },
  ]);
  const { device, connection } = attach(manager, "d1");
  // An offline device: the socket is never accepted, so this says nothing
  // about the protocol and must not throw a working version away.
  connection.emit("disconnect");
  connection.emit("disconnect");
  connection.emit("disconnect");
  assert.equal(device.version, "3.5");
});

test("a version that is accepted but never answers gives way to detection", () => {
  const manager = managerWith([
    { tuyaDeviceId: "d1", tuyaKey: "0123456789abcdef", ip: "10.0.0.1", protocolVersion: "3.5" },
  ]);
  const { device, connection } = attach(manager, "d1");
  const redialled = [];
  manager._createConnection = (id) => redialled.push(id);

  connection.emit("connect");
  connection.emit("disconnect");
  assert.equal(device.version, "3.5", "one bad run is not proof");

  connection.emit("connect");
  connection.emit("disconnect");
  assert.equal(device.version, "auto", "twice with no answer means the guess was wrong");
  assert.deepEqual(redialled, ["d1"], "and the device is redialled by detection");
  assert.equal(connection.disconnected, true, "the old connection stops retrying");
});

test("an answer on the guessed version keeps it", () => {
  const manager = managerWith([
    { tuyaDeviceId: "d1", tuyaKey: "0123456789abcdef", ip: "10.0.0.1", protocolVersion: "3.5" },
  ]);
  const { device, connection } = attach(manager, "d1");
  connection.emit("connect");
  connection.emit("change", { 1: true });
  connection.emit("disconnect");
  assert.equal(device.version, "3.5");
  assert.equal(manager.getDevice("d1").online, false);
});

test("detection that answers on nothing stops dialling the address", () => {
  const manager = managerWith([
    { tuyaDeviceId: "d1", tuyaKey: "0123456789abcdef", ip: "10.0.0.1", protocolVersion: "auto" },
  ]);
  const { connection } = attach(manager, "d1");
  for (let i = 0; i < 2; i++) {
    connection.emit("connect");
    connection.emit("disconnect");
  }
  assert.equal(connection.disconnected, false, "two failures are not enough to give up");

  connection.emit("connect");
  connection.emit("disconnect");
  assert.equal(connection.disconnected, true, "given up rather than flapping forever");
});

test("a matched address is reported as one, and an unmatched device as none", () => {
  const manager = managerWith([
    {
      tuyaDeviceId: "hub1",
      tuyaKey: "0123456789abcdef",
      ip: "192.168.50.13",
      lanMatched: true,
      protocolVersion: "3.4",
    },
    // The cloud only ever reports the WAN address, so an unmatched device has
    // an address that is not usable locally.
    { tuyaDeviceId: "cam1", tuyaKey: "0123456789abcdef", ip: "203.0.113.9" },
  ]);

  assert.equal(manager.getDevice("hub1").lanMatched, true);
  assert.equal(manager.getDevice("hub1").version, "3.4");
  assert.equal(manager.getDevice("cam1").lanMatched, false);
});

test("every device is asked what sub-devices it has, whatever its category says", async () => {
  const manager = managerWith(
    [{ tuyaDeviceId: "d1", tuyaKey: "0123456789abcdef", ip: "10.0.0.1", category: "cz" }],
    { childAnnounceDelayMs: 0 },
  );
  const { connection } = attach(manager, "d1");
  // A real device is already marked connected by the time it says so.
  connection.connected = true;
  connection.emit("connect");
  // The ordinary state query goes out during the handshake, and the sub-device
  // frames follow it rather than racing it.
  await tick();
  assert.equal(connection.asked, 1, "a gateway is not recognisable by its category");
});

test("re-detection asks a gateway only the versions a gateway can speak", () => {
  const manager = managerWith([
    { tuyaDeviceId: "hub1", tuyaKey: "0123456789abcdef", ip: "10.0.0.1", category: "wg2" },
    { tuyaDeviceId: "d1", tuyaKey: "0123456789abcdef", ip: "10.0.0.2", category: "cz" },
  ]);
  manager._registerDeviceConfig({ id: "child1", node_id: "7000000000000003" });
  manager._wireChildren();
  manager._createConnection = () => null;

  const gateway = attach(manager, "hub1");
  gateway.device.version = "3.5";
  gateway.connection.emit("connect");
  gateway.connection.emit("disconnect");
  gateway.connection.emit("connect");
  gateway.connection.emit("disconnect");
  assert.deepEqual(
    gateway.device.candidates,
    ["3.4", "3.5"],
    "sweeping 3.1-3.3 at a gateway only poisons it",
  );

  // A plain device has no such shortcut open to it.
  const plain = attach(manager, "d1");
  plain.device.version = "3.5";
  plain.connection.emit("connect");
  plain.connection.emit("disconnect");
  plain.connection.emit("connect");
  plain.connection.emit("disconnect");
  assert.equal(plain.device.candidates, undefined);
});

test("a gateway's report turns into child state", async () => {
  const manager = managerWith(
    [{ tuyaDeviceId: "hub1", tuyaKey: "0123456789abcdef", ip: "10.0.0.1", category: "wg2" }],
    { childAnnounceDelayMs: 0 },
  );
  manager._registerDeviceConfig({
    id: "child1",
    node_id: "7000000000000003",
    name: "Blind",
  });
  manager._wireChildren();

  const { device, connection } = attach(manager, "hub1");
  const updates = [];
  manager.on(Events.DEVICE_INFO_UPDATE, (d, patch) => updates.push([d.id, patch]));

  // The gateway is asked for each known child's state, and for its own list.
  connection.connected = true;
  connection.emit("connect");
  await tick();
  assert.deepEqual(connection.registered, ["7000000000000003"]);
  assert.deepEqual(connection.queried, ["7000000000000003"]);
  assert.equal(connection.asked, 1);

  // The list is the only local source of truth for reachability.
  connection.emit("subdevices", { online: ["7000000000000003"], offline: ["c000000000000004"] });
  const child = manager.getDevice("child1");
  assert.equal(child.online, true);
  assert.deepEqual(
    updates.filter(([id]) => id === "child1"),
    [["child1", { online: true }]],
  );
  assert.equal(device.online, true, "the gateway itself is online too");
});

// The same shortcut the re-detection path takes has to apply the first time an
// address is dialled: a gateway drops the connection on the older protocols and
// then refuses handshakes for a while, so sweeping 3.1-3.3 at it is what made it
// answer on nothing at all.
test("first detection of a gateway asks only the versions a gateway speaks", async () => {
  const manager = managerWith([
    {
      tuyaDeviceId: "hub1",
      tuyaKey: "0123456789abcdef",
      ip: "10.0.0.1",
      category: "wg2",
      protocolVersion: "auto",
    },
  ]);
  manager._registerDeviceConfig({ id: "child1", node_id: "7000000000000003" });
  manager._wireChildren();

  const created = [];
  manager._buildLocalDevice = (device, version) => {
    created.push(version);
    const connection = new FakeConnection(device.id);
    connection.connect = () => {};
    connection.queryState = () => {};
    if (version === "3.4") {
      setTimeout(() => connection.emit("change", { 1: true }), 1);
    } else {
      setTimeout(() => connection.emit("error", new Error("refused")), 1);
    }
    return connection;
  };

  await manager._connectAutoVersion(manager.getDevice("hub1"));

  assert.deepEqual(created, ["3.4"], "the legacy protocols are never swept at a gateway");
  assert.equal(manager.getDevice("hub1").version, "3.4");
});

test("a non-gateway is still swept from the top of the candidate list", async () => {
  const manager = managerWith([
    { tuyaDeviceId: "plug1", tuyaKey: "0123456789abcdef", ip: "10.0.0.2", protocolVersion: "auto" },
  ]);

  const created = [];
  manager._buildLocalDevice = (device, version) => {
    created.push(version);
    const connection = new FakeConnection(device.id);
    connection.connect = () => {};
    connection.queryState = () => {};
    if (version === "3.4") {
      setTimeout(() => connection.emit("change", { 1: true }), 1);
    } else {
      setTimeout(() => connection.emit("error", new Error("refused")), 1);
    }
    return connection;
  };

  await manager._connectAutoVersion(manager.getDevice("plug1"));

  assert.deepEqual(created, ["3.3", "3.1", "3.2", "3.4"], "a plain device keeps the full order");
  assert.equal(manager.getDevice("plug1").version, "3.4");
});
