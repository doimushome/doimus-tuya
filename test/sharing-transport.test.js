"use strict";

// Device Sharing ("System B") transport — the frames and the credential.
//
// The frame shapes here are a VERBATIM capture from a live account on
// 2026-10-05, not a hand-written approximation. The credential in them is a
// synthetic stand-in — a real account's user code never lives in this tree.
// The captured shape matters more than usual: the gate test
// that proved this transport works first reported success on a battery frame,
// because its detector matched the digits "212" inside the timestamp
// `1791189822120`. A plausible-looking synthetic frame would not have caught
// that, and neither would a fixture invented from the documentation.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  parseIpcMessage,
  normalizeDps,
  REFRESH_FAILED_WARNING_CODE,
} = require("../src/camera/ipc-status");
const {
  sharingPath,
  loadSharing,
  saveSharing,
  clearSharing,
} = require("../src/cloud/sharing/store");

// ---------------------------------------------------------------------------
// Captured frames
// ---------------------------------------------------------------------------

// A real DP 145 battery report. Its timestamp contains "212" — this is the
// frame that made the old `/212/.test(text)` detector cry wolf.
const LIVE_BATTERY_FRAME = {
  protocol: 4,
  data: {
    devId: "bf00000000000000000002",
    dataId: "00000000-0000-4000-8000-000000000000",
    productKey: "vnidlamnjwqqqano",
    status: [{ dpId: 145, t: 1791191753580, value: 64 }],
  },
  t: 1791191754018,
};

// A real DP 212 motion image. The value is base64 of the {bucket, files}
// envelope the motion pipeline resolves through movement-configs; `cmd` is
// "ipc_human" and `alarm` is true, i.e. this is the motion-triggered variant.
//
// The payload is regenerated rather than pasted so the decode round-trips
// cleanly: the captured value was truncated in the terminal log, and half an
// envelope is not a fixture.
const LIVE_PICTURE_ENVELOPE = {
  v: "4.0",
  bucket: "ty-eu-storage30",
  cmd: "ipc_human",
  type: "image",
  with: "resource",
  alarm: true,
  time: 1791191758,
  files: [["/2e02c6-190950040-zhzaf6ecc7333-abcdef", "AbCdEf0123456789AbCdEf0123456789"]],
};
const LIVE_PICTURE_FRAME = {
  protocol: 4,
  data: {
    devId: "bf00000000000000000002",
    productKey: "vnidlamnjwqqqano",
    status: [
      {
        dpId: 212,
        t: 1791191759508,
        value: Buffer.from(JSON.stringify(LIVE_PICTURE_ENVELOPE)).toString("base64"),
      },
    ],
  },
  t: 1791191759508,
};

// Lifecycle frames, which carry no datapoints at all.
const LIVE_ONLINE_FRAME = {
  protocol: 20,
  data: { bizCode: "online", bizData: { devId: "bf00000000000000000002", time: 1791191752661 } },
  t: 1791191752908,
};

const frame = (o) => Buffer.from(JSON.stringify(o));

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

test("the System B battery frame parses into a status item", () => {
  const parsed = parseIpcMessage(frame(LIVE_BATTERY_FRAME));
  assert.equal(parsed.protocol, 4);
  assert.deepEqual(parsed.items, [{ code: "wireless_electricity", value: 64 }]);
});

test("the System B picture frame yields the payload's own cmd, not a guess", () => {
  // This is the whole point of DP 212: the code has to come out as `ipc_human`,
  // because MOTION_PICTURE_DPS is keyed by those names and the motion pipeline
  // will not recognise a hardcoded "movement_detect_pic" here.
  const parsed = parseIpcMessage(frame(LIVE_PICTURE_FRAME));
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].code, "ipc_human");
  assert.equal(parsed.items[0].value, LIVE_PICTURE_FRAME.data.status[0].value);
});

test("the picture value decodes to the {bucket, files} envelope the pipeline needs", () => {
  const parsed = parseIpcMessage(frame(LIVE_PICTURE_FRAME));
  const envelope = JSON.parse(
    Buffer.from(parsed.items[0].value, "base64").toString("utf8"),
  );
  assert.equal(envelope.bucket, "ty-eu-storage30");
  assert.equal(envelope.alarm, true);
  assert.equal(envelope.files.length, 1);
  assert.equal(envelope.files[0].length, 2, "files are [path, key] pairs");
});

test("a lifecycle frame carries no datapoints and produces nothing", () => {
  assert.equal(parseIpcMessage(frame(LIVE_ONLINE_FRAME)), null);
});

test("normalizeDps accepts both transports and rejects everything else", () => {
  // System A: object map.
  assert.deepEqual(normalizeDps({ dps: { 145: 64 } }), { 145: 64 });
  // System B: array of {dpId, value}.
  assert.deepEqual(normalizeDps({ status: [{ dpId: 145, value: 64 }] }), { 145: 64 });
  // Both together — a mixed frame still parses.
  assert.deepEqual(normalizeDps({ dps: { 145: 1 }, status: [{ dpId: 149, value: true }] }), {
    145: 1,
    149: true,
  });
  // Neither: no datapoints.
  assert.equal(normalizeDps({ bizCode: "online" }), null);
  assert.equal(normalizeDps({}), null);
});

test("a System B frame without the dpId wrapper is ignored rather than crashing", () => {
  // Entries with no dpId are skipped, and a frame left with nothing usable
  // reads as "no datapoints" rather than an empty map that would look healthy.
  assert.equal(normalizeDps({ status: [null, {}, { value: 1 }] }), null);
  assert.deepEqual(normalizeDps({ status: [{ value: 1 }, { dpId: 145, value: 64 }] }), {
    145: 64,
  });
});

test("System A frames still parse — live view's broker is unchanged", () => {
  const a = parseIpcMessage(
    frame({ protocol: 4, t: 1, data: { devId: "d1", dps: { 145: 20, 149: true } } }),
  );
  assert.deepEqual(a.items, [
    { code: "wireless_electricity", value: 20 },
    { code: "wireless_awake", value: true },
  ]);
});

test("REFRESH_FAILED_WARNING_CODE is distinct from the unlinked code", () => {
  // If these ever collide, a transient renewal blip would tell the user to go
  // re-scan a QR — advice that cannot help and reintroduces the treadmill.
  assert.equal(REFRESH_FAILED_WARNING_CODE, "tuya_camera_ipc_refresh_failed");
  assert.notEqual(REFRESH_FAILED_WARNING_CODE, "tuya_camera_ipc_unlinked");
});

// ---------------------------------------------------------------------------
// Credential store
// ---------------------------------------------------------------------------

function scratchDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "doimus-sharing-"));
}

function withScratch(run) {
  const dir = scratchDir();
  const prior = process.env.DOIMUS_DATA;
  process.env.DOIMUS_DATA = dir;
  try {
    return run(dir);
  } finally {
    if (prior === undefined) delete process.env.DOIMUS_DATA;
    else process.env.DOIMUS_DATA = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const CREDENTIAL = {
  userCode: "UC_TEST_01",
  tokenInfo: {
    access_token: "AT",
    refresh_token: "RT",
    uid: "eu000000000000000000",
    expireAt: Date.now() + 7_200_000,
  },
};

test("a saved credential survives a fresh read — the whole point of persisting it", () => {
  withScratch(() => {
    assert.equal(loadSharing(), null, "nothing saved yet");
    assert.equal(saveSharing(CREDENTIAL), true);
    const loaded = loadSharing();
    assert.equal(loaded.userCode, "UC_TEST_01");
    assert.equal(loaded.tokenInfo.refresh_token, "RT");
    assert.equal(loaded.tokenInfo.uid, "eu000000000000000000");
  });
});

test("the credential file is written 0600", () => {
  withScratch((dir) => {
    saveSharing(CREDENTIAL);
    const mode = fs.statSync(path.join(dir, "doimus-tuya-sharing.json")).mode & 0o777;
    assert.equal(mode, 0o600, `expected 0600, got 0${mode.toString(8)}`);
  });
});

test("the absolute expireAt round-trips, so a restart knows without a network call", () => {
  withScratch(() => {
    const expires = Date.now() + 7_200_000;
    saveSharing({ ...CREDENTIAL, tokenInfo: { ...CREDENTIAL.tokenInfo, expireAt: expires } });
    assert.equal(loadSharing().tokenInfo.expireAt, expires);
  });
});

test("a credential without a refresh token is not loadable", () => {
  // Without the refresh token there is nothing to renew, so treating it as a
  // usable credential would boot straight into a channel that cannot recover.
  withScratch(() => {
    saveSharing({ userCode: "UC_TEST_01", tokenInfo: { access_token: "AT", uid: "u" } });
    assert.equal(loadSharing(), null);
  });
});

test("a corrupt file reads as absent rather than throwing", () => {
  withScratch((dir) => {
    fs.writeFileSync(path.join(dir, "doimus-tuya-sharing.json"), "{not json");
    assert.equal(loadSharing(), null);
  });
});

test("clearing removes the credential so the next start falls back", () => {
  withScratch(() => {
    saveSharing(CREDENTIAL);
    assert.equal(clearSharing(), true);
    assert.equal(loadSharing(), null);
    // Idempotent: unlinking twice is not an error.
    assert.equal(clearSharing(), false);
  });
});

test("save overwrites cleanly and leaves no temp file behind", () => {
  withScratch((dir) => {
    saveSharing(CREDENTIAL);
    saveSharing({ ...CREDENTIAL, tokenInfo: { ...CREDENTIAL.tokenInfo, refresh_token: "RT2" } });
    assert.equal(loadSharing().tokenInfo.refresh_token, "RT2");
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "a crashed write must not leave a partial credential");
  });
});

test("the data dir defaults to ~/.doimus, never /tmp", () => {
  // The hub sweeps /tmp/doimus-* on boot, so a credential written there is lost
  // between runs — which is the bug this store exists to avoid inheriting.
  const prior = process.env.DOIMUS_DATA;
  delete process.env.DOIMUS_DATA;
  try {
    const p = sharingPath();
    assert.ok(p.includes(path.join(".doimus")), `expected ~/.doimus, got ${p}`);
    assert.ok(!p.startsWith(os.tmpdir()), `must not live in tmp, got ${p}`);
  } finally {
    if (prior !== undefined) process.env.DOIMUS_DATA = prior;
  }
});