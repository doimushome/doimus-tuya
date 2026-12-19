"use strict";

// DP 149 `wireless_awake` is the camera's ground-truth awake flag. These tests
// pin how it is read (cached flag or device.status) and how the asleep→awake
// edge is reported once, so the wake loop and the relay allocation can both
// key off it without re-acting on every DP message.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const MOD_PATH = path.resolve(__dirname, "../src/camera/awake.js");
function fresh() {
  delete require.cache[MOD_PATH];
  return require(MOD_PATH);
}

test("isCameraAwake reads the recorded DP 149 flag", () => {
  const { isCameraAwake, recordAwake } = fresh();
  const ctx = {};
  const dev = { id: "dev-1", status: [] };
  assert.equal(isCameraAwake(dev, ctx), false, "asleep before any report");
  recordAwake(ctx, "dev-1", true);
  assert.equal(isCameraAwake(dev, ctx), true, "awake once recorded");
});

test("isCameraAwake falls back to the device.status flag", () => {
  const { isCameraAwake } = fresh();
  assert.equal(
    isCameraAwake({ id: "d", status: [{ code: "wireless_awake", value: true }] }, {}),
    true,
  );
  assert.equal(
    isCameraAwake({ id: "d", status: [{ code: "wireless_awake", value: "true" }] }, {}),
    true,
    "the broker sometimes stringifies the flag",
  );
  assert.equal(
    isCameraAwake({ id: "d", status: [{ code: "wireless_awake", value: false }] }, {}),
    false,
  );
});

test("isCameraAwake tolerates a non-array status and a missing device", () => {
  const { isCameraAwake } = fresh();
  assert.equal(isCameraAwake({ id: "d", status: {} }, {}), false);
  assert.equal(isCameraAwake({ id: "d" }, {}), false);
  assert.equal(isCameraAwake(null, {}), false);
});

test("hasAwakeSignal distinguishes cameras with and without DP 149", () => {
  const { hasAwakeSignal, recordAwake } = fresh();
  assert.equal(hasAwakeSignal(null, {}), false);
  assert.equal(hasAwakeSignal({ id: "no-dp", schema: [], status: [] }, {}), false,
    "a model without wireless_awake must not trigger a wake wait");
  assert.equal(hasAwakeSignal({ id: "schema", schema: [{ code: "wireless_awake", mode: "rw" }] }, {}), true);
  assert.equal(hasAwakeSignal({ id: "status", status: [{ code: "wireless_awake", value: false }] }, {}), true);

  const ctx = {};
  recordAwake(ctx, "ipc-only", true);
  assert.equal(hasAwakeSignal({ id: "ipc-only", schema: [], status: [] }, ctx), true,
    "an IPC report proves the DP exists even when the schema is empty");
});

test("recordAwake reports the asleep→awake edge once per wake-up", () => {
  const { recordAwake } = fresh();
  const ctx = {};
  assert.equal(recordAwake(ctx, "d", false).edge, false, "still asleep");
  assert.equal(recordAwake(ctx, "d", true).edge, true, "first awake report is the edge");
  assert.equal(recordAwake(ctx, "d", true).edge, false, "repeat awake is not an edge");
  assert.equal(recordAwake(ctx, "d", false).edge, false, "back asleep");
  assert.equal(recordAwake(ctx, "d", true).edge, true, "second wake-up is a new edge");
});

test("recordAwake remembers the latest value for later readers", () => {
  const { recordAwake, recordedAwake } = fresh();
  const ctx = {};
  recordAwake(ctx, "d", true);
  assert.equal(recordedAwake(ctx, "d"), true);
  recordAwake(ctx, "d", false);
  assert.equal(recordedAwake(ctx, "d"), false);
});

test("a recorded awake older than the staleness ceiling reads as asleep", () => {
  const { recordAwake, recordedAwake, isCameraAwake } = fresh();
  const ctx = {};
  const dev = { id: "d", status: [] };
  recordAwake(ctx, "d", true);
  assert.equal(isCameraAwake(dev, ctx), true);

  // A sleeping battery camera pushes no datapoint — including
  // awake=false — so age the flag out the way a real wait would.
  ctx._cameraAwake.get("d").at = Date.now() - 130000;
  assert.equal(recordedAwake(ctx, "d"), false, "stale awake reads as asleep");
  assert.equal(
    isCameraAwake(dev, ctx),
    false,
    "an allocation must not fire against a long-past wake window",
  );
});
