"use strict";

// Tuya's "device22" quirk: some devices — gateways especially — ignore a plain
// DP_QUERY and only answer when the request names the data points it wants, via
// CONTROL_NEW with an explicit map of nulls. left unanswered, such a device
// looks exactly like a dead one, which is what made a gateway appear
// unreachable while accepting every connection.

const net = require("node:net");
const test = require("node:test");
const assert = require("node:assert/strict");

const { isFrameComplete, extractFrame } = require("../src/local/protocol/ProtocolUtilities");
const LocalDevice = require("../src/local/LocalDevice");
const { localKeyBuffer } = require("../src/local/key");
const { decodeClientFrame, deviceReply } = require("./local/helpers");

const KEY = "abcdef1234567890";
const KEY_BUF = localKeyBuffer(KEY);

/**
 * A gateway with the device22 habit: a plain DP_QUERY (10) is answered only
 * with `refuseQueryWith` (nothing at all when null), while CONTROL_NEW (13)
 * carrying a dps map is answered with state.
 */
function startDevice22Gateway(dps, options) {
  const opts = options || {};
  const requests = [];

  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (isFrameComplete(buf)) {
        const extracted = extractFrame(buf);
        if (!extracted) break;
        buf = extracted.remaining;

        const decoded = decodeClientFrame(extracted.frame, KEY_BUF, { version: "3.3" });
        if (!decoded) continue;
        const text = decoded.payload.toString("utf8");

        if (decoded.cmd === 10) {
          requests.push({ cmd: 10 });
          if (opts.answerPlainQuery) {
            socket.write(deviceReply(8, { dps }, decoded.seqno, KEY_BUF, { conditionalHeader: true }));
          } else if (opts.refuseQueryWith) {
            socket.write(deviceReply(10, Buffer.from(opts.refuseQueryWith, "utf8"), decoded.seqno, KEY_BUF, { conditionalHeader: true }));
          }
        } else if (decoded.cmd === 13) {
          let body = {};
          try {
            body = JSON.parse(text);
          } catch (_) {
            body = {};
          }
          requests.push({ cmd: 13, dps: body.dps || {} });
          socket.write(deviceReply(8, { dps }, decoded.seqno, KEY_BUF, { conditionalHeader: true }));
        }
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, requests });
    });
  });
}

function connectAndAwaitState(device, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no state before the timeout")), timeoutMs);
    device.on("error", () => {
      /* a probe failure is not what this test is about */
    });
    device.once("change", (dps) => {
      clearTimeout(timer);
      resolve(dps);
    });
    device.connect();
  });
}

test("a device22 query names the data points instead of asking blindly", async () => {
  const { server, port, requests } = await startDevice22Gateway({ 1: true, 2: false });
  const device = new LocalDevice({
    id: "hub-1",
    key: KEY_BUF,
    ip: "127.0.0.1",
    port,
    version: "3.3",
    name: "Hub",
    device22: true,
    dpsToRequest: [1, 2],
    log: () => {},
  });

  try {
    const dps = await connectAndAwaitState(device);
    assert.deepEqual(dps, { 1: true, 2: false }, "the gateway's state arrives");

    const query = requests.find((r) => r.cmd === 13);
    assert.ok(query, "the query used CONTROL_NEW (13), not a plain DP_QUERY");
    assert.deepEqual(Object.keys(query.dps), ["1", "2"], "the query named the known dp ids");
    assert.deepEqual(
      Object.values(query.dps),
      [null, null],
      "a device22 query asks for data points with no values",
    );
    assert.equal(requests.filter((r) => r.cmd === 10).length, 0, "no plain query was sent");
  } finally {
    device.disconnect();
    server.close();
  }
});

test("a device that answers 'data unvalid' is asked again the device22 way", async () => {
  const { server, port, requests } = await startDevice22Gateway(
    { 1: true },
    { refuseQueryWith: "data unvalid" },
  );
  const device = new LocalDevice({
    id: "hub-1",
    key: KEY_BUF,
    ip: "127.0.0.1",
    port,
    version: "3.3",
    name: "Hub",
    dpsToRequest: [1],
    log: () => {},
  });

  try {
    const dps = await connectAndAwaitState(device);
    assert.deepEqual(dps, { 1: true }, "state arrives after switching");
    assert.deepEqual(
      requests.map((r) => r.cmd),
      [10, 13],
      "it tried a plain query, was told, then asked the device22 way",
    );
  } finally {
    device.disconnect();
    server.close();
  }
});

test("an ordinary device is still queried the ordinary way", async () => {
  const { server, port, requests } = await startDevice22Gateway({ 1: true }, { answerPlainQuery: true });
  const device = new LocalDevice({
    id: "light-1",
    key: KEY_BUF,
    ip: "127.0.0.1",
    port,
    version: "3.3",
    name: "Light",
    dpsToRequest: [1],
    log: () => {},
  });

  try {
    await connectAndAwaitState(device);
    assert.deepEqual(requests.map((r) => r.cmd), [10], "a plain DP_QUERY is enough here");
  } finally {
    device.disconnect();
    server.close();
  }
});
