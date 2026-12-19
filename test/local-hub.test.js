"use strict";

// Zigbee gear behind a gateway is the point of the local layer: those devices
// have no address and no key of their own, so everything for them travels over
// the gateway's connection, tagged with the device's id.
//
// A fake v3.3 gateway with one sub-device behind it covers that whole path.

const net = require("node:net");
const test = require("node:test");
const assert = require("node:assert/strict");

const { isFrameComplete, extractFrame } = require("../src/local/protocol/ProtocolUtilities");
const LocalDevice = require("../src/local/LocalDevice");
const LocalDeviceManager = require("../src/local/LocalDeviceManager");
const TuyaDeviceManager = require("../src/shared/TuyaDeviceManager");
const { localKeyBuffer } = require("../src/local/key");
const { decodeClientFrame, deviceReply } = require("./local/helpers");

const KEY = "abcdef1234567890";
const KEY_BUF = localKeyBuffer(KEY);
const CHILD = "a000000000000001";

/** A v3.3 gateway: its own dps, and one Zigbee sub-device behind it. */
function startFakeGateway(hubDps, childDps) {
  const received = [];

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
          // DP_QUERY — for the gateway itself, or for a sub-device when the
          // query names one.
          const body = text.includes(CHILD)
            ? { cid: CHILD, dps: childDps }
            : { dps: hubDps };
          socket.write(deviceReply(8, body, decoded.seqno, KEY_BUF));
        } else if (decoded.cmd === 7 || decoded.cmd === 13) {
          received.push(JSON.parse(text));
          socket.write(deviceReply(decoded.cmd, decoded.payload, decoded.seqno, KEY_BUF));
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

/** What the account reports: a gateway, and a sub-device that has no address. */
function provisioned(port) {
  return [
    {
      id: "hub-1",
      name: "Hub",
      category: "wg2",
      local_key: KEY,
      ip: "127.0.0.1",
      port,
      version: "3.3",
      dpModel: { dps: [{ code: "switch_1", dpId: 1, type: "Boolean" }] },
    },
    {
      id: "blind-1",
      name: "Blind",
      category: "clkg",
      node_id: CHILD,
      ip: "203.0.113.9", // the gateway's WAN address, as the account reports it
      dpModel: {
        dps: [
          {
            code: "control",
            dpId: 1,
            type: "Enum",
            values: '{"range":["open","stop","close"]}',
          },
        ],
      },
    },
  ];
}

function makeManager(port) {
  return new LocalDeviceManager(
    {
      provisioned: provisioned(port),
      devices: [],
      autoDiscoverDevices: false,
      discoverTimeout: 0.01,
      childAnnounceDelayMs: 0,
    },
    false,
    () => {},
  );
}

function collectUpdates(manager) {
  const updates = [];
  manager.on(TuyaDeviceManager.Events.DEVICE_STATUS_UPDATE, (device, status) =>
    updates.push({ id: device.id, status }),
  );
  return updates;
}

test("a Zigbee sub-device's state arrives over its gateway", async (t) => {
  const { server, port } = await startFakeGateway({ 1: true }, { 1: "close" });
  t.after(() => server.close());

  const manager = makeManager(port);
  t.after(() => manager.stopLocalDevices());
  const updates = collectUpdates(manager);

  await manager.pullDevices();
  await new Promise((r) => setTimeout(r, 500));

  const blind = updates.find((u) => u.id === "blind-1");
  assert.ok(blind, "the sub-device's state should be reported");
  assert.deepEqual(
    blind.status,
    [{ code: "control", value: "close" }],
    "the state must be attributed to the sub-device, under its own code",
  );
});

test("the gateway's own state is not confused with its sub-device's", async (t) => {
  const { server, port } = await startFakeGateway({ 1: true }, { 1: "close" });
  t.after(() => server.close());

  const manager = makeManager(port);
  t.after(() => manager.stopLocalDevices());
  const updates = collectUpdates(manager);

  await manager.pullDevices();
  await new Promise((r) => setTimeout(r, 500));

  const hub = updates.find((u) => u.id === "hub-1");
  assert.ok(hub, "the gateway's own state should be reported");
  assert.deepEqual(hub.status, [{ code: "switch_1", value: true }]);
});

test("a command for a sub-device goes out through the gateway, tagged with its id", async (t) => {
  const { server, port, received } = await startFakeGateway({ 1: true }, { 1: "close" });
  t.after(() => server.close());

  const manager = makeManager(port);
  t.after(() => manager.stopLocalDevices());

  await manager.pullDevices();
  await new Promise((r) => setTimeout(r, 300));

  await manager.sendCommands("blind-1", [{ code: "control", value: "open" }]);
  await new Promise((r) => setTimeout(r, 200));

  const child = received.find((r) => r && r.cid === CHILD);
  assert.ok(child, "the command must carry the sub-device's id over the gateway's connection");
  // Gateways also expect a unix-seconds timestamp next to the child payload.
  // The value is the wall clock, so pin its shape rather than its value.
  const { t: stamp, ...rest } = child;
  assert.equal(typeof stamp, "number", "the child payload must carry a timestamp");
  assert.ok(
    Math.abs(Date.now() / 1000 - stamp) < 120,
    "the child payload's timestamp must be the current time",
  );
  assert.deepEqual(rest, { cid: CHILD, dps: { 1: "open" } });
});

test("a sub-device is never dialled at the address the account reports for it", async (t) => {
  const { server, port } = await startFakeGateway({ 1: true }, { 1: "close" });
  t.after(() => server.close());

  const manager = makeManager(port);
  t.after(() => manager.stopLocalDevices());

  await manager.pullDevices();
  await new Promise((r) => setTimeout(r, 300));

  assert.equal(manager.localDevices.size, 1, "only the gateway gets a connection");
  assert.ok(manager.localDevices.has("hub-1"));
  assert.equal(manager.localDevices.has("blind-1"), false);
});

// The sub-device payload differs by protocol version: v3.3 carries the child id
// inline, v3.4+ wraps it — and the command ids differ too. A gateway silently
// ignores the wrong shape, so this is worth pinning down.
test("the sub-device payload matches the gateway's protocol version", () => {
  const capture = (version) => {
    const gateway = new LocalDevice({
      id: "gateway",
      key: KEY_BUF,
      ip: "127.0.0.1",
      version,
      name: "gateway",
      log: () => {},
    });
    const sent = [];
    gateway._sendCommand = (cmd, payload) =>
      sent.push({ cmd, body: JSON.parse(payload.toString("utf8")) });
    return { gateway, sent };
  };

  const old = capture("3.3");
  old.gateway.updateChild(CHILD, { 1: "open" });
  assert.equal(old.sent[0].cmd, 7);
  assert.equal(old.sent[0].body.cid, CHILD);
  assert.deepEqual(old.sent[0].body.dps, { 1: "open" });
  assert.equal(typeof old.sent[0].body.t, "number");
  old.gateway.queryStateChild(CHILD);
  assert.equal(old.sent[1].cmd, 10);
  assert.equal(old.sent[1].body.cid, CHILD);
  // A query carries no datapoints.
  assert.equal(old.sent[1].body.dps, undefined);
  assert.equal(typeof old.sent[1].body.t, "number");

  const modern = capture("3.4");
  modern.gateway.updateChild(CHILD, { 1: "open" });
  assert.equal(modern.sent[0].cmd, 13);
  assert.equal(modern.sent[0].body.protocol, 5);
  assert.equal(typeof modern.sent[0].body.t, "number");
  // ctype 0 marks a control; a gateway ignores a child command without it.
  assert.deepEqual(modern.sent[0].body.data, { cid: CHILD, dps: { 1: "open" }, ctype: 0 });
  modern.gateway.queryStateChild(CHILD);
  assert.equal(modern.sent[1].cmd, 16);
  // For 3.4+ a child query is not wrapped in the command envelope.
  assert.deepEqual(modern.sent[1].body, { cid: CHILD });
});

// The account's list is not authoritative: a gateway is the only thing that
// knows what is joined to it, so it has to be asked directly.
test("a gateway is asked for its sub-devices, and the answer is understood", () => {
  const gateway = new LocalDevice({
    id: "gateway",
    key: KEY_BUF,
    ip: "127.0.0.1",
    version: "3.4",
    name: "gateway",
    log: () => {},
  });
  const sent = [];
  gateway._sendCommand = (cmd, payload) =>
    sent.push({ cmd, body: payload ? JSON.parse(payload.toString("utf8")) : null });

  gateway.querySubDevices();
  assert.equal(sent[0].cmd, 64);
  assert.equal(sent[0].body.reqType, "subdev_online_stat_query");
  assert.deepEqual(sent[0].body.data, { cids: [] });

  const seen = [];
  gateway.on("subdevices", (report) => seen.push(report));

  // The shape this hub actually sends, padded tail and all.
  gateway._handleSubDeviceStatus(
    Buffer.from(
      '{"reqType":"subdev_online_stat_report","data":{"online":["6000000000000002"],' +
        '"offline":["a000000000000001"]}}\x01\x1e\x82\xe8',
      "latin1",
    ),
  );
  assert.deepEqual(seen[0], {
    online: ["6000000000000002"],
    offline: ["a000000000000001"],
  });

  // The first answer is an empty frame; ids can also be junk.
  gateway._handleSubDeviceStatus(Buffer.alloc(0));
  gateway._handleSubDeviceStatus(Buffer.from("not json", "utf8"));
  gateway._handleSubDeviceStatus(
    Buffer.from(JSON.stringify({ data: { cids: ["not-a-child-id"] } }), "utf8"),
  );
  assert.equal(seen.length, 1, "an answer without valid child ids must be ignored");
});
