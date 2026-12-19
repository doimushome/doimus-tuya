"use strict";

// A device that does not push its state has to be asked for it, and a device
// that answers with its own sequence numbers has to have them followed. Both are
// only true if the frames say so, so these tests read the wire.

const net = require("node:net");
const test = require("node:test");
const assert = require("node:assert/strict");

const { isFrameComplete, extractFrame } = require("../src/local/protocol/ProtocolUtilities");
const LocalDevice = require("../src/local/LocalDevice");
const { localKeyBuffer } = require("../src/local/key");
const { decodeClientFrame, deviceReply } = require("./local/helpers");

const KEY = "abcdef1234567890";
const KEY_BUF = localKeyBuffer(KEY);

// The device answers with a sequence number of its own, far ahead of ours.
const DEVICE_SEQNO = 5000;

/** A v3.3 device: records what it is asked, answers queries and heartbeats. */
function startDevice() {
  const frames = [];
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (isFrameComplete(buf)) {
        const extracted = extractFrame(buf);
        if (!extracted) break;
        buf = extracted.remaining;
        const decoded = decodeClientFrame(extracted.frame, KEY_BUF);
        if (!decoded) continue;
        frames.push(decoded);

        if (decoded.cmd === 10) {
          socket.write(deviceReply(8, { dps: { 1: true } }, DEVICE_SEQNO, KEY_BUF));
        } else if (decoded.cmd === 9) {
          socket.write(deviceReply(9, {}, DEVICE_SEQNO + 1, KEY_BUF));
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, frames });
    });
  });
}

test("a device that does not push state is polled again", async (t) => {
  const { server, port, frames } = await startDevice();
  t.after(() => server.close());

  const device = new LocalDevice({
    id: "plug-1",
    key: KEY_BUF,
    ip: "127.0.0.1",
    port,
    version: "3.3",
    pingGap: 0.1, // the heartbeat interval, in seconds
    log: () => {},
    debug: false,
  });
  device.on("error", () => {});
  device.on("disconnect", () => {});

  device.connect();
  await new Promise((resolve) => setTimeout(resolve, 700));

  const queries = frames.filter((f) => f.cmd === 10);
  assert.ok(
    queries.length >= 2,
    `the device must be polled again after the first query, saw ${queries.length}`,
  );

  device.disconnect();
});

test("a device's own sequence numbers are followed", async (t) => {
  const { server, port, frames } = await startDevice();
  t.after(() => server.close());

  const device = new LocalDevice({
    id: "plug-2",
    key: KEY_BUF,
    ip: "127.0.0.1",
    port,
    version: "3.3",
    pingGap: 0.1,
    log: () => {},
    debug: false,
  });
  device.on("error", () => {});
  device.on("disconnect", () => {});

  device.connect();
  await new Promise((resolve) => setTimeout(resolve, 400));

  const first = frames[0];
  assert.equal(first.seqno, 1, "the first frame starts our own count");
  const after = frames.filter((f) => f.seqno > DEVICE_SEQNO);
  assert.ok(
    after.length > 0,
    "frames sent after the device answered must continue from its sequence number",
  );

  device.disconnect();
});
