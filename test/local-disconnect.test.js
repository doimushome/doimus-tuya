"use strict";

// Everything that keeps a device's reported state honest hangs off `disconnect`:
// marking it offline in the hub, and re-detecting a protocol guess that turned
// out to be wrong. It used to be emitted only by an explicit `disconnect()`, so a
// device that rebooted or was unplugged stayed "online" forever and was never
// re-detected. These tests drive the real socket, because the old ones emitted
// the event by hand and could not have caught that.

const net = require("node:net");
const test = require("node:test");
const assert = require("node:assert/strict");

const LocalDevice = require("../src/local/LocalDevice");
const { localKeyBuffer } = require("../src/local/key");

const KEY = "abcdef1234567890";

function startServer(onSocket) {
  const server = net.createServer(onSocket);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

test("a device that drops off the network is announced disconnected", async (t) => {
  // Accepting and then dropping is what a device rebooting, or being unplugged,
  // looks like from here.
  const { server, port } = await startServer((socket) => {
    setTimeout(() => socket.destroy(), 30);
  });
  t.after(() => server.close());

  const device = new LocalDevice({
    id: "dev-1",
    key: localKeyBuffer(KEY),
    ip: "127.0.0.1",
    port,
    version: "3.3",
    log: () => {},
    debug: false,
  });

  const seen = [];
  device.on("disconnect", () => seen.push("disconnect"));
  device.on("error", () => {});

  device.connect();
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.equal(seen.length, 1, "the drop must be announced exactly once");

  device.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(seen.length, 1, "an explicit disconnect must not announce it again");
});

test("a socket that is accepted and closed during handshake still reports socketConnect", async (t) => {
  const { server, port } = await startServer((socket) => {
    setTimeout(() => socket.destroy(), 30);
  });
  t.after(() => server.close());

  const device = new LocalDevice({
    id: "dev-3",
    key: localKeyBuffer(KEY),
    ip: "127.0.0.1",
    port,
    version: "3.4",
    log: () => {},
    debug: false,
  });

  const seen = [];
  device.on("socketConnect", () => seen.push("socketConnect"));
  device.on("connect", () => seen.push("connect"));
  device.on("disconnect", () => {});
  device.on("error", () => {});

  device.connect();
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.deepEqual(seen, ["socketConnect"], "a failed handshake must still prove the address reached a socket");
  device.disconnect();
});

test("a device that never accepts a socket is not announced as connected", async (t) => {
  // A closed port: the connection is refused, which is an offline device rather
  // than a protocol problem, and must not look like a working connection.
  const { server, port } = await startServer(() => {});
  await new Promise((resolve) => server.close(resolve));
  t.after(() => server.close());

  const device = new LocalDevice({
    id: "dev-2",
    key: localKeyBuffer(KEY),
    ip: "127.0.0.1",
    port,
    version: "3.3",
    log: () => {},
    debug: false,
  });

  let connected = false;
  device.on("connect", () => { connected = true; });
  device.on("disconnect", () => {});
  device.on("error", () => {});

  device.connect();
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.equal(connected, false, "a refused connection must never report connected");
  device.disconnect();
});
