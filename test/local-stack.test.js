"use strict";

// Loopback test of the local stack against a fake Tuya v3.3 device.
//
// This is the test that was missing: it exercises the real socket handshake,
// framing, key handling and protocol detection without needing a device on the
// LAN — so it runs anywhere, including inside the dev container. Both bugs found
// while chasing real hardware (a stale ProtocolFactory import and a hex-decoded
// local key) fail this test.

const net = require("node:net");
const test = require("node:test");
const assert = require("node:assert/strict");

const { isFrameComplete, extractFrame } = require("../src/local/protocol/ProtocolUtilities");
const LocalDevice = require("../src/local/LocalDevice");
const { detectProtocol } = require("../src/local/protocol-detect");
const { localKeyBuffer } = require("../src/local/key");
const { decodeClientFrame, deviceReply } = require("./local/helpers");

const KEY = "abcdef1234567890";
const KEY_BUF = localKeyBuffer(KEY);

/** A minimal Tuya v3.3 device: answers a status query with dps. */
function startFakeDevice(dps, options) {
  const opts = options || {};
  const received = [];

  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (isFrameComplete(buf)) {
        const extracted = extractFrame(buf);
        if (!extracted) break;
        buf = extracted.remaining;

        const decoded = decodeClientFrame(extracted.frame, opts.key || KEY_BUF, { version: "3.3" });
        if (!decoded) continue;

        if (decoded.cmd === 10) {
          // DP_QUERY -> status frame.
          socket.write(deviceReply(8, { dps }, decoded.seqno, opts.key || KEY_BUF));
        } else if (decoded.cmd === 7 || decoded.cmd === 13) {
          // SET -> remember it and echo.
          try {
            received.push(JSON.parse(decoded.payload.toString("utf8")));
          } catch (_) {
            received.push(decoded.payload.toString("utf8"));
          }
          socket.write(deviceReply(decoded.cmd, decoded.payload, decoded.seqno, opts.key || KEY_BUF));
        }
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, received });
    });
  });
}

function deviceFactory(port, key) {
  return (version) =>
    new LocalDevice({
      id: "fake-device",
      key: key || KEY_BUF,
      ip: "127.0.0.1",
      port: port,
      version: version,
      name: "fake device",
      log: () => {},
    });
}

test("the local stack completes a handshake and identifies the protocol", async (t) => {
  const { server, port } = await startFakeDevice({ 1: true, 2: 250 });
  t.after(() => server.close());

  const found = await detectProtocol({
    createDevice: deviceFactory(port),
    timeoutMs: 1500,
    log: () => {},
  });

  assert.ok(found, "the fake device should have been detected");
  assert.equal(found.version, "3.3", "the protocol the device actually speaks must be picked");
  found.device.disconnect();
});

test("state read from the device reaches the caller", async (t) => {
  const { server, port } = await startFakeDevice({ 1: true, 2: 250 });
  t.after(() => server.close());

  const device = new LocalDevice({
    id: "fake-device",
    key: KEY_BUF,
    ip: "127.0.0.1",
    port: port,
    version: "3.3",
    name: "fake device",
    log: () => {},
  });
  t.after(() => device.disconnect());

  const state = await new Promise((resolve) => {
    device.once("change", (changed) => resolve(changed));
    device.connect();
  });

  assert.deepEqual(state, { 1: true, 2: 250 });
});

test("a command is framed and sent to the device", async (t) => {
  const { server, port, received } = await startFakeDevice({ 1: true });
  t.after(() => server.close());

  const device = new LocalDevice({
    id: "fake-device",
    key: KEY_BUF,
    ip: "127.0.0.1",
    port: port,
    version: "3.3",
    name: "fake device",
    log: () => {},
  });
  t.after(() => device.disconnect());

  await new Promise((resolve) => {
    device.once("connect", resolve);
    device.connect();
  });
  device.update({ 1: false });

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(received.length, 1, "the device should have received the command");
  // 3.1-3.3 want the datapoints marked with who is speaking and when.
  assert.deepEqual(received[0].dps, { 1: false }, "the command carries the datapoints");
  assert.equal(received[0].devId, "fake-device");
  assert.equal(typeof received[0].t, "number");
});

// Regression: with a key that cannot be decoded nothing must be dialled, and a
// device that never answers must be a failed probe — not an unhandled 'error'
// event, which used to take the whole plugin process down.
test("a wrong key fails cleanly instead of crashing the process", async (t) => {
  const { server, port } = await startFakeDevice({ 1: true });
  t.after(() => server.close());

  const wrong = localKeyBuffer("0000000000000000");
  const found = await detectProtocol({
    createDevice: deviceFactory(port, wrong),
    timeoutMs: 600,
    log: () => {},
  });

  assert.equal(found, null, "a device that will not decode must not be reported as found");
});

test("a closed port fails cleanly", async () => {
  const found = await detectProtocol({
    createDevice: deviceFactory(1), // nothing listens here
    timeoutMs: 600,
    log: () => {},
  });
  assert.equal(found, null);
});
