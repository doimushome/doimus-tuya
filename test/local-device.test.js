"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const LocalDevice = require("../src/local/LocalDevice");

function make(version) {
  return new LocalDevice({
    id: "d1",
    key: Buffer.alloc(16),
    ip: "127.0.0.1",
    version: version,
    name: "test device",
    log: () => {},
  });
}

// Regression: LocalDevice destructured a `ProtocolFactory` that the module no
// longer exports, so *every* construction threw and local control could never
// work — the failure was invisible until a device was actually dialled.
test("a LocalDevice can be built for every supported protocol version", () => {
  for (const version of ["3.1", "3.2", "3.3", "3.4", "3.5"]) {
    const device = make(version);
    assert.ok(device.protocol, `no protocol built for ${version}`);
    device.disconnect();
  }
});

test("an unsupported protocol version is rejected rather than silently ignored", () => {
  assert.throws(() => make("9.9"), /Unknown protocol version/);
});

test("the version defaults to 3.1", () => {
  const device = new LocalDevice({
    id: "d1",
    key: Buffer.alloc(16),
    ip: "127.0.0.1",
    log: () => {},
  });
  assert.equal(device.version, "3.1");
  device.disconnect();
});

// Regression: the child-payload helper was destructured under a name the module
// does not export, so hub sub-devices would have thrown the moment they were
// addressed. The command ids follow the gateway's protocol, as they do for any
// other device: 7/10 below 3.4, 13/16 at 3.4 and above.
test("child payloads are wired for hub sub-devices", () => {
  const device = make("3.3");
  let sent = null;
  device._sendCommand = (cmd, payload) => {
    sent = { cmd: cmd, payload: payload };
  };

  device.updateChild("cid-1", { 1: true });
  assert.equal(sent.cmd, 7, "a child command on a v3.3 gateway uses cmd 7");
  assert.ok(sent.payload != null, "the child payload must be produced");

  device.queryStateChild("cid-1");
  assert.equal(sent.cmd, 10, "a child query on a v3.3 gateway uses cmd 10");
  assert.ok(sent.payload != null, "the child query payload must be produced");

  device.disconnect();

  const modern = make("3.4");
  let modernCmd = null;
  modern._sendCommand = (cmd) => {
    modernCmd = cmd;
  };
  modern.updateChild("cid-1", { 1: true });
  assert.equal(modernCmd, 13, "a child command on a v3.4 gateway uses cmd 13");
  modern.disconnect();
});

test("the socket idle timeout follows the relaxed heartbeat gap", () => {
  const device = make("3.4");
  const timeouts = [];
  device.socket = { destroyed: false, setTimeout: (ms) => timeouts.push(ms) };
  device.answered = true;
  device._lastChangeAt = Date.now() - 4 * 60 * 1000; // past the idle threshold
  device._schedulePing();
  assert.deepEqual(timeouts, [50 * 1000], "a 45s idle beat needs a timeout above it");
  device._stopPinging();
  device.socket = null;
});
