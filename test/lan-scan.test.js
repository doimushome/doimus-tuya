"use strict";

const net = require("node:net");
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const {
  matchAddresses,
  matchByKey,
  networkPrefix,
  resolveAddresses,
  sweepHosts,
  gatewayKeys,
  DEFAULT_PROBE_TIMEOUT_MS,
} = require("../src/local/lan-scan");

// A probe candidate that answers (emits state) only on the versions it speaks.
class FakeDevice extends EventEmitter {
  constructor(id, version, answers) {
    super();
    this.id = id;
    this.version = version;
    this.answers = answers;
  }
  connect() {
    if (this.answers) setTimeout(() => this.emit("change", { 1: true }), 1);
  }
  disconnect() {}
}

// A CIDR pasted straight onto ".1"..".254" sent every probe to a nonsense
// hostname, so the sweep reported no devices at all — on a LAN with devices on
// it. Both spellings have to mean the same /24.
test("a subnet may be written as a prefix or a CIDR", () => {
  assert.equal(networkPrefix("192.168.1"), "192.168.1");
  assert.equal(networkPrefix("192.168.1.0"), "192.168.1");
  assert.equal(networkPrefix("192.168.1.0/24"), "192.168.1");
  assert.equal(networkPrefix(" 10.0.0.0/16 "), "10.0.0");
  assert.equal(networkPrefix(""), "");
  assert.equal(networkPrefix("garbage"), "");
});

test("a CIDR sweep probes real addresses", async (t) => {
  const server = net.createServer((s) => s.destroy());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const live = await sweepHosts("127.0.0.0/24", { port, timeoutMs: 500, concurrency: 254 });

  assert.deepEqual(live, ["127.0.0.1"], "the listening address must be found");
});


// A wrong guess costs the address it was made against: the device refuses
// further connections for minutes. Narrowing the trial to one device is how the
// hub gets matched without burning the other addresses on guesses.
test("matchByKey can be narrowed to a single device", async () => {
  const dialled = [];
  const devices = [
    { id: "hub", name: "Hub", local_key: "a".repeat(16) },
    { id: "lamp", name: "Lamp", local_key: "b".repeat(16) },
  ];

  const placed = await matchByKey(devices, ["10.0.0.1", "10.0.0.2"], {
    only: "hub",
    candidates: ["3.3"],
    timeoutMs: 10,
    createDevice: (device, ip) => {
      dialled.push(device.id + "@" + ip);
      return {
        connect() {},
        disconnect() {},
        on() {},
        once() {},
        removeListener() {},
      };
    },
  });

  assert.deepEqual(dialled, ["hub@10.0.0.1", "hub@10.0.0.2"]);
  assert.equal(placed.size, 0);
});

test("matchByKey reports the version that answered, not just the address", async () => {
  const devices = [{ id: "hub", name: "Hub", local_key: "a".repeat(16) }];

  const placed = await matchByKey(devices, ["10.0.0.1"], {
    candidates: ["3.4"],
    timeoutMs: 200,
    createDevice: (device, ip, version) => {
      // Answers as soon as it is asked — the address is this device's.
      const stub = new EventEmitter();
      stub.id = device.id;
      stub.connect = () => setTimeout(() => stub.emit("change", { 1: true }), 1);
      stub.disconnect = () => {};
      return stub;
    },
  });

  // The version here is proof, not a guess: without it the next connect sweeps
  // every protocol at a device that has already refused the wrong ones.
  assert.deepEqual(placed.get("hub"), { ip: "10.0.0.1", version: "3.4" });
});

test("matchAddresses puts a discovered address onto the device it names", () => {
  const devices = [
    { id: "d1", name: "Plug" },
    { id: "d2", name: "Light" },
  ];
  const announcements = [
    { id: "d1", ip: "192.168.50.11", version: "3.3", productKey: "PK1" },
  ];

  const { devices: out, unmatched } = matchAddresses(devices, announcements);

  assert.equal(out[0].ip, "192.168.50.11");
  assert.equal(out[0].version, "3.3");
  assert.equal(out[0].productKey, "PK1");
  assert.equal(out[0].lanMatched, true);

  // An unseen device keeps no address — it is not guessed at.
  assert.equal(out[1].ip, "");
  assert.equal(out[1].lanMatched, false);
  assert.deepEqual(unmatched, ["d2"]);
});

test("matchAddresses ignores announcements without an id or address", () => {
  const { devices: out } = matchAddresses(
    [{ id: "d1", name: "Plug" }],
    [{ id: "", ip: "192.168.1.9" }, { id: "d1", ip: "" }, null],
  );
  assert.equal(out[0].ip, "");
  assert.equal(out[0].lanMatched, false);
});

test("matchAddresses keeps the device's own version when discovery has none", () => {
  const { devices: out } = matchAddresses(
    [{ id: "d1", name: "Plug", version: "auto" }],
    [{ id: "d1", ip: "10.0.0.7" }],
  );
  assert.equal(out[0].version, "auto");
  assert.equal(out[0].ip, "10.0.0.7");
});

test("matchAddresses on an empty sweep reports everything unmatched", () => {
  const { devices: out, unmatched } = matchAddresses([{ id: "d1" }, { id: "d2" }], []);
  assert.equal(out.length, 2);
  assert.deepEqual(unmatched, ["d1", "d2"]);
});

// A hub never answers 3.3/3.1/3.2, and each refusal puts it out of service for
// minutes — so a scan that reaches its address must get there without dialling
// the protocols it cannot speak. The gateway knowledge comes from the caller.
test("matchByKey sweeps a gateway with its own protocols, not the legacy ones", async () => {
  const dialled = [];
  const placed = await matchByKey(
    [{ id: "hub", name: "Hub", local_key: "h".repeat(16) }],
    ["10.0.0.1"],
    {
      timeoutMs: 30,
      isGateway: (device) => device.id === "hub",
      createDevice: (device, ip, version) => {
        dialled.push(version);
        return new FakeDevice(device.id, version, version === "3.5");
      },
    },
  );

  assert.deepEqual(dialled, ["3.4", "3.5"], "only the hub's protocols may be dialled");
  assert.deepEqual(placed.get("hub"), { ip: "10.0.0.1", version: "3.5" });
});

// The other half of the same rule: nothing is reordered globally, so a device
// the scan cannot call a gateway is still tried in the community order — the
// older devices on the same LAN must not be pushed behind 3.4/3.5.
test("matchByKey keeps the global order for a device that is not a gateway", async () => {
  const dialled = [];
  await matchByKey(
    [{ id: "plug", name: "Plug", local_key: "p".repeat(16) }],
    ["10.0.0.1"],
    {
      timeoutMs: 30,
      isGateway: () => false,
      createDevice: (device, ip, version) => {
        dialled.push(version);
        return new FakeDevice(device.id, version, version === "3.3");
      },
    },
  );

  assert.deepEqual(dialled, ["3.3"], "an ordinary device is still tried 3.3 first");
});

// A gateway is the device whose key its sub-devices carry. A hub listed without
// its children cannot be told apart from any other device, so it is not claimed.
test("gatewayKeys names the device its sub-devices share a key with", () => {
  const keys = gatewayKeys([
    { id: "hub", local_key: "KEY" },
    { id: "blind", local_key: "KEY", node_id: "a000000000000001" },
    { id: "plug", local_key: "OTHER" },
  ]);
  assert.deepEqual([...keys], ["KEY"]);
});

// One device announcing on UDP used to skip the key trial for the rest, which
// left a quiet Zigbee gateway (and every child behind it) without a local
// address for the life of the process.
test("resolveAddresses still key-matches an unannounced gateway after another device announced", async () => {
  const devices = [
    { id: "plug", name: "Plug", local_key: "p".repeat(16), ip: "" },
    { id: "hub", name: "Hub", local_key: "h".repeat(16), ip: "" },
    { id: "blind", name: "Blind", local_key: "h".repeat(16), node_id: "a000000000000001", ip: "" },
  ];
  class AnnounceDiscovery extends EventEmitter {
    start() {
      setTimeout(() => this.emit("discover", { id: "plug", ip: "10.0.0.5", version: "3.4" }), 1);
    }
    async probeHosts() {}
    stop() {}
  }

  const result = await resolveAddresses(devices, "10.0.0.0/24", {
    discovery: new AnnounceDiscovery(),
    announceWaitMs: 10,
    timeoutMs: 30,
    sweepHosts: async () => ["10.0.0.5", "10.0.0.9"],
    createDevice: (device, ip, version) =>
      new FakeDevice(device.id, version, device.id === "hub" && ip === "10.0.0.9"),
  });

  const byId = Object.fromEntries(result.devices.map((d) => [d.id, d]));
  assert.equal(byId.plug.ip, "10.0.0.5");
  assert.equal(byId.plug.lanMatched, true);
  assert.equal(byId.hub.ip, "10.0.0.9", "the gateway must be matched by its key");
  assert.equal(byId.hub.lanMatched, true);
  assert.equal(byId.blind.lanMatched, false, "a child carries no address of its own");
  assert.equal(result.matched, 2);
});

// The old 1.2 s sat below the reference's own timeouts, so a device that took
// the socket but answered slowly was discarded as silent. A device answering
// just past the old limit must now be found by the default probe.
test("the default probe waits longer than the old 1.2 s", async () => {
  assert.equal(
    DEFAULT_PROBE_TIMEOUT_MS,
    5000,
    "the default matches the reference's 5 s connection timeout",
  );

  const found = await matchByKey(
    [{ id: "slow", name: "Slow", local_key: "s".repeat(16) }],
    ["10.0.0.1"],
    {
      candidates: ["3.4"],
      createDevice: (device, ip, version) => {
        const stub = new EventEmitter();
        stub.id = device.id;
        stub.connect = () => setTimeout(() => stub.emit("change", { 1: true }), 1300);
        stub.disconnect = () => {};
        return stub;
      },
    },
  );

  assert.deepEqual(found.get("slow"), { ip: "10.0.0.1", version: "3.4" });
});
