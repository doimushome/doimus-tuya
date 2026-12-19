"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  IpcStatusHub,
  parseIpcMessage,
  statusItemsFromDps,
} = require("../src/camera/ipc-status");

test("parseIpcMessage — protocol 4 dps payload maps dp ids to codes", () => {
  const payload = Buffer.from(
    JSON.stringify({ protocol: 4, t: 1, data: { devId: "d1", dps: { 145: 20, 149: true } } }),
  );
  const parsed = parseIpcMessage(payload);
  assert.equal(parsed.protocol, 4);
  assert.deepEqual(parsed.items, [
    { code: "wireless_electricity", value: 20 },
    { code: "wireless_awake", value: true },
  ]);
});

test("parseIpcMessage — flat dps shape", () => {
  const parsed = parseIpcMessage(
    Buffer.from(JSON.stringify({ dps: { 115: "AAAA" } })),
  );
  assert.deepEqual(parsed.items, [{ code: "movement_detect_pic", value: "AAAA" }]);
});

test("parseIpcMessage — ignores payloads without dps", () => {
  assert.equal(parseIpcMessage(Buffer.from("not json")), null);
  assert.equal(
    parseIpcMessage(
      Buffer.from(JSON.stringify({ data: { header: { type: "answer" } } })),
    ),
    null,
  );
});

test("statusItemsFromDps — drops unknown dp ids", () => {
  assert.deepEqual(statusItemsFromDps({ 999: 1, 145: 5 }), [
    { code: "wireless_electricity", value: 5 },
  ]);
  assert.deepEqual(statusItemsFromDps(undefined), []);
});

test("statusItemsFromDps — alarm image dp uses the payload's cmd", () => {
  const payload = Buffer.from(
    JSON.stringify({
      v: "4.0",
      bucket: "ty-eu-storage30",
      cmd: "ipc_human",
      files: [["/a/b.jpeg", "key"]],
    }),
  ).toString("base64");
  assert.deepEqual(statusItemsFromDps({ 212: payload }), [
    { code: "ipc_human", value: payload },
  ]);
});

test("statusItemsFromDps — alarm image without a cmd falls back to motion", () => {
  const payload = Buffer.from(JSON.stringify({ bucket: "b" })).toString("base64");
  assert.deepEqual(statusItemsFromDps({ 212: payload }), [
    { code: "movement_detect_pic", value: payload },
  ]);
});

test("statusItemsFromDps — SD card dps map to codes", () => {
  // Numeric keys iterate in ascending order, so 109 precedes 110.
  assert.deepEqual(statusItemsFromDps({ 110: 1, 109: "100|25|75" }), [
    { code: "sd_storge", value: "100|25|75" },
    { code: "sd_status", value: 1 },
  ]);
});

test("statusItemsFromDps — a device-model map overrides the built-in table", () => {
  assert.deepEqual(
    statusItemsFromDps({ 145: 19 }, { 145: "battery_percentage" }),
    [{ code: "battery_percentage", value: 19 }],
  );
});

// ── Channel lifecycle ────────────────────────────────────────────────
//
// The channel rebuilds itself whenever the sharing token is renewed, which
// happens every two hours. A rebuild tears the old client down on purpose,
// and that teardown fires the same 'close' handler a dropped broker does —
// so the reconnect it schedules rebuilds the channel again, and again, once
// per backoff step. Measured on a live hub: the channel was torn down and
// re-subscribed every two minutes for hours, and the peephole's motion
// reports were lost in the gaps.

/** A stand-in for an mqtt.js client: only what the channel drives. */
class FakeClient {
  constructor() {
    this.handlers = new Map();
    this.connected = false;
    this.ended = false;
  }
  on(event, fn) {
    this.handlers.set(event, fn);
    return this;
  }
  emit(event, ...args) {
    const fn = this.handlers.get(event);
    if (fn) fn(...args);
  }
  subscribe(topic, opts, cb) {
    setImmediate(() => cb(null));
  }
  end() {
    if (this.ended) return;
    this.ended = true;
    this.connected = false;
    // mqtt.js fires 'close' after end() returns, not inside it.
    setImmediate(() => this.emit("close"));
  }
}

/** A stand-in for the mqtt module, recording every client it hands out. */
function fakeMqtt(clients) {
  return {
    connect() {
      const client = new FakeClient();
      clients.push(client);
      setImmediate(() => {
        client.connected = true;
        client.emit("connect");
      });
      return client;
    },
  };
}

function makeHub(clients) {
  const hub = new IpcStatusHub(
    { ipcReconnectBaseMs: 5, ipcReconnectMaxMs: 10 },
    null,
    { reportWarning() {} },
    () => {},
  );
  hub.mqttFactory = () => fakeMqtt(clients);
  hub._sharingBroker = async () => ({
    url: "ssl://broker:8883",
    clientId: "cloud_test",
    username: "u",
    password: "p",
    devTopic: "cloud/device/{devId}/in/account",
  });
  return hub;
}

const settle = (ms = 25) => new Promise((r) => setTimeout(r, ms));

test("a rebuild does not leave a reconnect behind — the channel stops churning", async () => {
  const clients = [];
  const hub = makeHub(clients);
  await hub.start([{ id: "dev1" }]);
  await settle();
  assert.equal(clients.length, 1, "the channel opened one broker connection");

  // What the 2-hourly token renewal does.
  hub._rebuild("sharing token renewed");
  await settle();
  assert.equal(clients.length, 2, "the rebuild opened the replacement connection");
  assert.equal(hub.client.connected, true, "the replacement client is live");
  assert.equal(hub._subscribed.size, 2, "the replacement client is subscribed");

  // The deliberate teardown's close must not schedule another rebuild.
  await settle(100);
  assert.equal(
    clients.length,
    2,
    "the channel rebuilt itself after a deliberate teardown",
  );
  hub.stop();
});

test("a dropped broker connection still reconnects", async () => {
  const clients = [];
  const hub = makeHub(clients);
  await hub.start([{ id: "dev1" }]);
  await settle();
  assert.equal(clients.length, 1);

  // The broker dropped the live client: that IS a failure, and it must
  // recover — once, without cascading.
  clients[0].emit("close");
  await settle(100);
  assert.equal(clients.length, 2, "a dropped broker connection did not recover");
  hub.stop();
});
