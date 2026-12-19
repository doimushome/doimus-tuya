"use strict";

// A P2P camera's reachability. The OpenAPI reports a sleeping camera offline —
// and kept the Magic S1 offline for days while it streamed fine — which the hub
// renders as an unreachable device with every control disabled. These tests pin
// the precedence rule that applies the app's own device list to it.

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  cameraOnline,
  cameraStatusWithShadow,
} = require("../src/shared/plugin-utils");
const {
  hasOfflineHold,
  holdOffline,
  clearOfflineHold,
} = require("../src/shared/online-hysteresis");

// ── precedence ──────────────────────────────────────────────────────

test("cameraOnline — the app list value wins for a camera", () => {
  const camera = { id: "cam-1", category: "mobilecam", online: false };
  assert.equal(cameraOnline(camera, { "cam-1": true }), true);
  assert.equal(cameraOnline(camera, { "cam-1": false }), false);
});

test("cameraOnline — a camera the list does not mention keeps the OpenAPI value", () => {
  const camera = { id: "cam-1", category: "mobilecam", online: false };
  assert.equal(cameraOnline(camera, {}), false);
  assert.equal(cameraOnline(camera, null), false);
  assert.equal(cameraOnline(camera, undefined), false);
});

test("cameraOnline — a non-camera is never overridden by the camera map", () => {
  const plug = { id: "plug-1", category: "cz", online: true };
  assert.equal(cameraOnline(plug, { "plug-1": false }), true);
});

test("cameraOnline — a missing device yields undefined", () => {
  assert.equal(cameraOnline(null, { x: true }), undefined);
});

// ── the cloud shadow ───────────────────────────────────────────────

const MAGIC = {
  id: "bf00000000000000000001",
  category: "mobilecam",
  status: [
    { code: "basic_private", value: false },
    { code: "basic_nightvision", value: "0" },
    { code: "sd_status", value: "0" },
    { code: "wireless_electricity", value: 0 },
    { code: "movement_detect_pic", value: "" },
  ],
};

test("cameraStatusWithShadow — the shadow supplies the real values", () => {
  const shadow = new Map([
    [
      MAGIC.id,
      [
        { code: "basic_private", value: true },
        { code: "sd_status", value: 1 },
        { code: "wireless_electricity", value: 100 },
        { code: "sd_storge", value: "30523392|33920|30489472" },
        { code: "wireless_powermode", value: "1" },
      ],
    ],
  ]);
  const merged = cameraStatusWithShadow(MAGIC, shadow);
  const byCode = Object.fromEntries(merged.map((s) => [s.code, s.value]));

  assert.equal(byCode.basic_private, true, "privacy mode is readable");
  assert.equal(byCode.sd_status, 1);
  assert.equal(byCode.wireless_electricity, 100);
  assert.equal(byCode.sd_storge, "30523392|33920|30489472");
  // Codes the shadow carries but is not allowed to supply are dropped.
  assert.equal(byCode.wireless_powermode, undefined);
  // The status list's own codes survive the merge.
  assert.equal(byCode.basic_nightvision, "0");
});

test("cameraStatusWithShadow — an event code is never replayed from the shadow", () => {
  const shadow = new Map([
    [
      MAGIC.id,
      [{ code: "movement_detect_pic", value: "stale-image-key" }],
    ],
  ]);
  const merged = cameraStatusWithShadow(MAGIC, shadow);
  assert.equal(
    merged.find((s) => s.code === "movement_detect_pic").value,
    "",
    "the live push owns motion, not the shadow",
  );
});

test("cameraStatusWithShadow — a missing shadow leaves the status alone", () => {
  assert.equal(cameraStatusWithShadow(MAGIC, new Map()), MAGIC.status);
  assert.equal(cameraStatusWithShadow(MAGIC, null), MAGIC.status);
  assert.equal(
    cameraStatusWithShadow(MAGIC, new Map([["other", []]])),
    MAGIC.status,
  );
});

test("offline hold — a brief channel loss publishes nothing until the grace expires", async () => {
  const ctx = {};
  let published = 0;
  holdOffline(ctx, "cam-1", () => { published += 1; }, 20);
  assert.equal(hasOfflineHold(ctx, "cam-1"), true);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(published, 0, "a broker reconnect must not grey out the card");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(published, 1, "a real outage still reports offline");
  assert.equal(hasOfflineHold(ctx, "cam-1"), false);
});

test("offline hold — a returning IPC channel cancels the pending offline", async () => {
  const ctx = {};
  let published = 0;
  holdOffline(ctx, "cam-1", () => { published += 1; }, 20);
  assert.equal(clearOfflineHold(ctx, "cam-1"), true);
  assert.equal(clearOfflineHold(ctx, "cam-1"), false, "clearing twice is harmless");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(published, 0);
});

test("offline hold — repeated losses share one timer", async () => {
  const ctx = {};
  let published = 0;
  holdOffline(ctx, "cam-1", () => { published += 1; }, 20);
  holdOffline(ctx, "cam-1", () => { published += 1; }, 20);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(published, 1);
});
