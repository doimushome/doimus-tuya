"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { detectProtocol, waitForState, PROTOCOL_CANDIDATES } = require("../src/local/protocol-detect");

class FakeDevice extends EventEmitter {
  constructor(id, version, answers) {
    super();
    this.id = id;
    this.version = version;
    this.answers = answers;
    this.connected = false;
    this.disconnected = false;
  }
  connect() {
    this.connected = true;
    if (this.answers) setTimeout(() => this.emit("change", { on: true }), 1);
  }
  disconnect() {
    this.disconnected = true;
  }
  queryState() {}
}

test("detectProtocol picks the first candidate that returns state", async () => {
  const created = [];
  const found = await detectProtocol({
    createDevice: (version) => {
      created.push(version);
      return new FakeDevice("dev1", version, version === "3.4");
    },
    timeoutMs: 40,
    log: () => {},
  });

  assert.equal(found.version, "3.4");
  assert.deepEqual(created, ["3.3", "3.1", "3.2", "3.4"]);
  assert.equal(found.device.disconnected, false, "the winner stays connected");
});

test("detectProtocol disconnects every losing candidate", async () => {
  const devices = [];
  await detectProtocol({
    createDevice: (version) => {
      const d = new FakeDevice("dev1", version, false);
      devices.push(d);
      return d;
    },
    timeoutMs: 20,
    log: () => {},
  });

  assert.equal(devices.length, PROTOCOL_CANDIDATES.length);
  assert.ok(devices.every((d) => d.disconnected), "losing attempts must be closed");
});

test("detectProtocol returns null when nothing answers", async () => {
  const found = await detectProtocol({
    createDevice: (version) => new FakeDevice("dev1", version, false),
    timeoutMs: 10,
    log: () => {},
  });
  assert.equal(found, null);
});

test("detectProtocol survives a candidate that cannot be built", async () => {
  const found = await detectProtocol({
    createDevice: (version) => {
      if (version === "3.3") throw new Error("unknown protocol");
      return new FakeDevice("dev1", version, version === "3.1");
    },
    timeoutMs: 30,
    log: () => {},
  });

  assert.equal(found.version, "3.1");
});

test("a device that emits state is not re-tried", async () => {
  let calls = 0;
  await detectProtocol({
    createDevice: (version) => {
      calls++;
      return new FakeDevice("dev1", version, true);
    },
    timeoutMs: 30,
    log: () => {},
  });
  assert.equal(calls, 1, "the first candidate answered, so no further probes");
});

// Regression: an unhandled 'error' event throws in Node and took the whole
// plugin process down mid-scan (a refused connection is routine when probing a
// sleeping address), so a failed probe is a failed candidate.
test("an erroring candidate counts as a failed probe instead of crashing", async () => {
  const found = await detectProtocol({
    createDevice: (version) => {
      const device = new FakeDevice("dev1", version, false);
      setTimeout(() => device.emit("error", new Error("ECONNREFUSED")), 1);
      return device;
    },
    timeoutMs: 60,
    log: () => {},
  });
  assert.equal(found, null);
});

// A gateway has no data points of its own — localtuya's FAQ says a ZigBee
// gateway added on its own fails with "no datapoints could be found" — so
// requiring state from the gateway itself made every hub read as a dead
// address. An answer for a sub-device is the only proof it is there.
class FakeGateway extends EventEmitter {
  constructor() {
    super();
    this.id = "hub";
    this.asked = [];
  }
  connect() {}
  disconnect() {}
  queryState() {}
  queryStateChild(nodeId) {
    this.asked.push(nodeId);
  }
}

test("a gateway is recognised from a sub-device answering", async () => {
  const found = await detectProtocol({
    createDevice: () => {
      const gateway = new FakeGateway();
      setTimeout(() => gateway.emit("childChange", { 1: true }, "cid-1", {}), 1);
      return gateway;
    },
    timeoutMs: 60,
    children: ["cid-1"],
    log: () => {},
  });
  assert.ok(found);
  assert.equal(found.version, PROTOCOL_CANDIDATES[0]);
});

test("the sub-device is asked after the handshake, not before", async () => {
  const gateway = new FakeGateway();
  // 3.4/3.5 have no session key before 'connect', so a query sent earlier would
  // go out unencrypted and be ignored by the device.
  setTimeout(() => gateway.emit("connect"), 5);
  await waitForState(gateway, 60, ["cid-1", "cid-2"]);
  assert.deepEqual(gateway.asked, ["cid-1", "cid-2"]);
});

test("a silent address is still a failed probe", async () => {
  assert.equal(await waitForState(new FakeGateway(), 40, ["cid-1"]), false);
});
