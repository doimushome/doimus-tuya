"use strict";

// The P2P dial must prefer a LAN address over the WAN address the cloud
// reports, learn the LAN address with a bounded sweep, cache it, and abort
// cleanly when the viewer leaves mid-start — a battery camera must not be held
// awake by a scan, nor dialled after a stop.

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const MOD_PATH = path.resolve(__dirname, "../src/camera/camera-streaming.js");

function freshMod() {
  delete require.cache[MOD_PATH];
  return require(MOD_PATH);
}

test("isPrivateIp accepts RFC-1918 ranges and rejects public ones", () => {
  const mod = freshMod();
  for (const ip of ["192.168.50.165", "10.0.0.4", "172.16.0.1", "172.31.255.254"]) {
    assert.equal(mod.isPrivateIp(ip), true, ip);
  }
  for (const ip of ["81.56.65.193", "172.15.0.1", "172.32.0.1", "8.8.8.8", "", null, "not.an.ip"]) {
    assert.equal(mod.isPrivateIp(ip), false, String(ip));
  }
});

test("lanPrefixFor prefers the configured subnet and caches it", () => {
  const mod = freshMod();
  const ctx = { _options: { local: { subnet: "192.168.1.0/24" } } };
  assert.equal(mod.lanPrefixFor({ id: "d" }, ctx), "192.168.1");
  assert.equal(ctx._p2pSubnet, "192.168.1");
});

test("lanPrefixFor derives the prefix from a private address the account reported", () => {
  const mod = freshMod();
  const ctx = { _options: {} };
  assert.equal(mod.lanPrefixFor({ id: "d", ip: "10.4.5.6" }, ctx), "10.4.5");
});

test("lanPrefixFor returns null when nothing names a LAN subnet", () => {
  const mod = freshMod();
  const ctx = { _options: {} };
  assert.equal(mod.lanPrefixFor({ id: "d", ip: "81.56.65.193" }, ctx), null);
});

test("pickKnownAddress prefers lanIp, then the cache, then a private device ip", () => {
  const mod = freshMod();
  assert.equal(
    mod.pickKnownAddress({ id: "d", lanIp: "192.168.1.7", ip: "81.56.65.193" }, {}),
    "192.168.1.7",
  );
  const ctx = { _p2pLan: new Map([["d", "192.168.1.9"]]) };
  assert.equal(mod.pickKnownAddress({ id: "d", ip: "81.56.65.193" }, ctx), "192.168.1.9");
  assert.equal(mod.pickKnownAddress({ id: "d", ip: "10.0.0.2" }, {}), "10.0.0.2");
  assert.equal(mod.pickKnownAddress({ id: "d", ip: "81.56.65.193" }, {}), null);
});

test("resolveP2PAddress returns a known LAN address without scanning", async () => {
  const mod = freshMod();
  let swept = false;
  const deps = {
    sweep: async () => { swept = true; return []; },
    match: async () => new Map(),
  };
  const got = await mod.resolveP2PAddress(
    { id: "d", lanIp: "192.168.50.165", ip: "81.56.65.193" },
    { _options: {} },
    () => {},
    deps,
  );
  assert.equal(got, "192.168.50.165");
  assert.equal(swept, false, "a known address must not trigger a scan");
});

test("resolveP2PAddress finds and caches a LAN address by sweeping the subnet", async () => {
  const mod = freshMod();
  const device = { id: "cam-1", name: "video peephole camera", ip: "81.56.65.193", local_key: "0123456789abcdef" };
  const ctx = { _options: { local: { subnet: "192.168.1.0/24" } } };
  let matched = 0;
  const deps = {
    sweep: async (prefix) => { assert.equal(prefix, "192.168.1"); return ["192.168.50.62", "192.168.50.165"]; },
    match: async (dev, ips) => {
      matched++;
      assert.equal(dev.id, "cam-1");
      assert.deepEqual(ips, ["192.168.50.62", "192.168.50.165"]);
      return { ip: "192.168.50.165", version: "3.4" };
    },
    budgetMs: 5000,
  };
  const got = await mod.resolveP2PAddress(device, ctx, () => {}, deps);
  assert.equal(got, "192.168.50.165");
  assert.equal(matched, 1);
  assert.equal(ctx._p2pLan.get("cam-1"), "192.168.50.165");
});

test("resolveP2PAddress returns null (WAN fallback) when no subnet is known", async () => {
  const mod = freshMod();
  let swept = false;
  const deps = {
    sweep: async () => { swept = true; return []; },
    match: async () => new Map(),
  };
  const got = await mod.resolveP2PAddress(
    { id: "d", ip: "81.56.65.193", local_key: "0123456789abcdef" },
    { _options: {} },
    () => {},
    deps,
  );
  assert.equal(got, null);
  assert.equal(swept, false);
});

test("resolveP2PAddress can be told not to scan (non-camera path)", async () => {
  const mod = freshMod();
  let swept = false;
  const deps = {
    allowScan: false,
    sweep: async () => { swept = true; return []; },
    match: async () => new Map(),
  };
  const ctx = { _options: { local: { subnet: "192.168.1.0/24" } } };
  const got = await mod.resolveP2PAddress(
    { id: "d", ip: "81.56.65.193", local_key: "0123456789abcdef" },
    ctx,
    () => {},
    deps,
  );
  assert.equal(got, null);
  assert.equal(swept, false);
});

test("discoverLanAddress returns null when the sweep finds nothing", async () => {
  const mod = freshMod();
  let matched = false;
  const deps = {
    sweep: async () => [],
    match: async () => { matched = true; return null; },
    budgetMs: 1000,
  };
  const ctx = { _options: { local: { subnet: "192.168.1.0/24" } } };
  const got = await mod.discoverLanAddress({ id: "d", name: "c", local_key: "0123456789abcdef" }, ctx, () => {}, deps);
  assert.equal(got, null);
  assert.equal(matched, false, "no live hosts — the matcher must not run");
});

test("bumpP2PEpoch / p2pEpoch track a per-device counter", () => {
  const mod = freshMod();
  const ctx = {};
  assert.equal(mod.p2pEpoch(ctx, "a"), 0);
  assert.equal(mod.bumpP2PEpoch(ctx, "a"), 1);
  assert.equal(mod.bumpP2PEpoch(ctx, "a"), 2);
  assert.equal(mod.p2pEpoch(ctx, "a"), 2);
  assert.equal(mod.p2pEpoch(ctx, "b"), 0);
});

test("a stop during the boot wait cancels the pending P2P start (no dial)", async () => {
  const dials = [];
  const fakeP2P = class extends EventEmitter {
    constructor(opts) { super(); dials.push(opts); }
    connect() { return Promise.resolve(true); }
    startVideoStream() { return Promise.resolve(false); }
    close() {}
  };
  const originalLoad = Module._load;
  Module._load = function patched(request, ...rest) {
    if (request === "./TuyaP2P") return fakeP2P;
    return originalLoad.call(this, request, ...rest);
  };
  try {
    const mod = freshMod();
    const ctx = {
      _options: {},
      _p2pBootDelay: 5, // keep the test quick; the real delay is 5s
      deviceManager: { api: { post: async () => ({ success: true, result: {} }) } },
    };
    const device = {
      id: "cam-1",
      name: "video peephole camera",
      category: "ksdjml",
      schema: [],
      status: {},
      local_key: "0123456789abcdef",
      ip: "81.56.65.193",
    };
    const pending = mod.startP2P("doimus-cam", device, ctx, () => {}, {});
    // Let it pass the long-key check and enter the boot wait, then stop.
    await new Promise((r) => setTimeout(r, 2));
    mod.stopP2P("doimus-cam", ctx, () => {});
    await pending;
    assert.equal(dials.length, 0, "no P2P dial may start after a stop");
  } finally {
    Module._load = originalLoad;
    delete require.cache[MOD_PATH];
  }
});
