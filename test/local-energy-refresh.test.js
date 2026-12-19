"use strict";

// A metering device withholds current, power and voltage until it is asked for
// them, so the local layer has to ask. These tests drive a real socket and read
// the frames we actually put on the wire, because "we send the request" is only
// true if a device would see it.

const net = require("node:net");
const test = require("node:test");
const assert = require("node:assert/strict");

const { isFrameComplete, extractFrame } = require("../src/local/protocol/ProtocolUtilities");
const LocalDevice = require("../src/local/LocalDevice");
const { localKeyBuffer } = require("../src/local/key");
const { decodeClientFrame } = require("./local/helpers");

const KEY = "abcdef1234567890";
const KEY_BUF = localKeyBuffer(KEY);

/** A v3.3 device that records what it is asked and answers nothing. */
function startRecorder() {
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
        if (decoded) frames.push(decoded);
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, frames });
    });
  });
}

test("a metering device is asked for its forced data points on connect", async (t) => {
  const { server, port, frames } = await startRecorder();
  t.after(() => server.close());

  const device = new LocalDevice({
    id: "plug-1",
    key: KEY_BUF,
    ip: "127.0.0.1",
    port,
    version: "3.3",
    forceDps: [18, 19, 20],
    log: () => {},
    debug: false,
  });
  device.on("error", () => {});
  device.on("disconnect", () => {});

  device.connect();
  await new Promise((resolve) => setTimeout(resolve, 250));

  const refresh = frames.find((f) => f.cmd === 18);
  assert.ok(refresh, "the device must be asked to refresh its metering dps");
  assert.deepEqual(
    JSON.parse(refresh.payload.toString("utf8")),
    { dpId: [18, 19, 20] },
    "the request must name the data points it wants",
  );

  device.disconnect();
});

test("the cumulative energy register is force-refreshed too", async (t) => {
  // add_ele is the plug's lifetime kWh register. It is withheld like the
  // instantaneous readings, so a device that never asks for it keeps reporting
  // the value it read when it was first registered — the register freezes while
  // the meter keeps climbing.
  const { server, port, frames } = await startRecorder();
  t.after(() => server.close());

  const device = new LocalDevice({
    id: "contatore",
    key: KEY_BUF,
    ip: "127.0.0.1",
    port,
    version: "3.3",
    forceDps: [18, 19, 20, 6],
    log: () => {},
    debug: false,
  });
  device.on("error", () => {});
  device.on("disconnect", () => {});

  device.connect();
  await new Promise((resolve) => setTimeout(resolve, 250));

  const refresh = frames.find((f) => f.cmd === 18);
  assert.ok(refresh, "the device must be asked to refresh its metering dps");
  assert.deepEqual(
    JSON.parse(refresh.payload.toString("utf8")).dpId,
    [18, 19, 20, 6],
    "the lifetime energy register must be refreshed alongside the cur_* readings",
  );

  device.disconnect();
});

test("the cumulative energy codes are all force-refreshed", () => {
  // One list, so the LAN refresh and the cloud poll cannot disagree about which
  // DP carries the lifetime total.
  const { ENERGY_FORCE_CODES } = require("../src/local/LocalDeviceManager");
  for (const code of [
    "cur_current",
    "cur_power",
    "cur_voltage",
    "add_ele",
    "ele",
    "total_forward_energy",
    "meter_power",
    "electricity",
  ]) {
    assert.ok(
      ENERGY_FORCE_CODES.has(code),
      `${code} carries energy and must be force-refreshed`,
    );
  }
});

test("a device with no forced data points is not asked for any", async (t) => {
  const { server, port, frames } = await startRecorder();
  t.after(() => server.close());

  const device = new LocalDevice({
    id: "blind-1",
    key: KEY_BUF,
    ip: "127.0.0.1",
    port,
    version: "3.3",
    log: () => {},
    debug: false,
  });
  device.on("error", () => {});
  device.on("disconnect", () => {});

  device.connect();
  await new Promise((resolve) => setTimeout(resolve, 250));

  assert.equal(
    frames.filter((f) => f.cmd === 18).length,
    0,
    "a curtain has nothing to force, and asking anyway is what the reference warns off",
  );

  device.disconnect();
});
