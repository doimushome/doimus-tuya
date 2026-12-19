"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  parseMotionMetadata,
  parseMotionMetadataValue,
  decryptTuyaMotionImage,
  decodeSpDpPayload,
  deriveKeys,
  tryDecodeCameraImage,
  extractAlarmCode,
} = require("../src/shared/image-utils");

const noop = () => {};

// A metadata payload as Tuya documents it for movement_detect_pic: base64 of
// { bucket, files: [[filePath, aesKey]] }.
function metadataPayload(bucket = "bkt", file = "path/1.jpg", key = "0123456789abcdef") {
  return Buffer.from(JSON.stringify({ bucket, files: [[file, key]] })).toString("base64");
}

// `header` pads the blob so the ciphertext starts at 4 + 16 + header.
function encryptedBlob(jpeg, key, headerBytes = 44, iv = "abcdefghijklmnop") {
  const cipher = crypto.createCipheriv("aes-128-cbc", Buffer.from(key, "utf8"), Buffer.from(iv, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(jpeg), cipher.final()]);
  return Buffer.concat([Buffer.alloc(4, 0), Buffer.from(iv, "utf8"), Buffer.alloc(headerBytes, 0), ciphertext]);
}

function fakeJpeg(length = 64) {
  const body = Buffer.alloc(Math.max(0, length - 4), 0x11);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), body, Buffer.from([0xff, 0xd9])]);
}

// ── parseMotionMetadata ──

test("parseMotionMetadata — movement_detect_pic base64 JSON coordinates", () => {
  const status = [{ code: "movement_detect_pic", value: metadataPayload("tuya-bucket", "2026/09/a.jpg", "keykeykeykeykey1") }];
  const meta = parseMotionMetadata(status, noop, "Peephole");
  assert.deepEqual(meta, { bucket: "tuya-bucket", filePath: "2026/09/a.jpg", encKey: "keykeykeykeykey1" });
});

test("parseMotionMetadata — plain (non-base64) JSON value", () => {
  const status = [{ code: "movement_detect_pic", value: JSON.stringify({ bucket: "b", files: [["f.jpg", null]] }) }];
  const meta = parseMotionMetadata(status, noop, "Peephole");
  assert.deepEqual(meta, { bucket: "b", filePath: "f.jpg", encKey: null });
});

test("parseMotionMetadata — initiative_message numeric key", () => {
  const status = [{ code: "initiative_message", value: "x", "1680000000000": metadataPayload() }];
  assert.equal(parseMotionMetadata(status, noop, "Cam").bucket, "bkt");
});

test("parseMotionMetadata — inline hex data/iv is not S3 metadata", () => {
  const status = [{ code: "initiative_message", value: JSON.stringify({ files: [{ data: "ab".repeat(32), iv: "cd".repeat(16) }] }) }];
  assert.equal(parseMotionMetadata(status, noop, "Cam"), null);
});

test("parseMotionMetadata — unrelated status yields null", () => {
  const status = [{ code: "switch_1", value: true }, { code: "movement_detect_pic", value: "not-base64-json" }];
  assert.equal(parseMotionMetadata(status, noop, "Cam"), null);
});

test("parseMotionMetadataValue — rejects junk and missing files", () => {
  assert.equal(parseMotionMetadataValue(undefined), null);
  assert.equal(parseMotionMetadataValue("not json"), null);
  assert.equal(parseMotionMetadataValue(Buffer.from(JSON.stringify({ bucket: "b" })).toString("base64")), null);
});

// ── decryptTuyaMotionImage ──

test("decryptTuyaMotionImage — AES-128-CBC at the reference offset 64", () => {
  const jpeg = fakeJpeg();
  const blob = encryptedBlob(jpeg, "0123456789abcdef");
  const out = decryptTuyaMotionImage(blob, "0123456789abcdef", {}, { id: "d1", name: "Peephole" }, noop);
  assert.ok(out);
  assert.equal(out[0], 0xff);
  assert.equal(out[1], 0xd8);
  assert.equal(out.length, jpeg.length);
});

test("decryptTuyaMotionImage — falls back to a neighbouring header offset", () => {
  // header 48 → ciphertext at 68, so offset 64 is rejected (misaligned).
  const jpeg = fakeJpeg();
  const blob = encryptedBlob(jpeg, "0123456789abcdef", 48);
  const ctx = {};
  const out = decryptTuyaMotionImage(blob, "0123456789abcdef", ctx, { id: "d1", name: "Peephole" }, noop);
  assert.ok(out && out[0] === 0xff && out[1] === 0xd8);
  assert.equal(ctx._snapshotOffsetCache.get("d1"), 68);
});

test("decryptTuyaMotionImage — plain JPEG passes through", () => {
  const jpeg = fakeJpeg();
  assert.equal(decryptTuyaMotionImage(jpeg, null, {}, { id: "d1", name: "Peephole" }, noop), jpeg);
});

test("decryptTuyaMotionImage — unsupported key length yields null", () => {
  const blob = encryptedBlob(fakeJpeg(), "0123456789abcdef");
  assert.equal(decryptTuyaMotionImage(blob, "12345", {}, { id: "d1", name: "Peephole" }, noop), null);
});

test("decryptTuyaMotionImage — no key yields null", () => {
  assert.equal(decryptTuyaMotionImage(Buffer.alloc(200), null, {}, { id: "d1", name: "Peephole" }, noop), null);
});

// ── deriveKeys ──

test("deriveKeys — the 16-char key becomes 16 UTF-8 bytes, no sha256", () => {
  const keys = deriveKeys("0123456789abcdef");
  assert.equal(keys.raw.length, 16);
  assert.equal(keys.raw.toString("utf8"), "0123456789abcdef");
  assert.equal(keys.md5.length, 16);
  assert.equal(keys.sha256, undefined);
});

// ── decodeSpDpPayload (per-DP encrypted picture payloads) ──

function ecb(payload, key = "0123456789abcdef") {
  const cipher = crypto.createCipheriv("aes-128-ecb", Buffer.from(key, "utf8"), null);
  return Buffer.concat([cipher.update(payload), cipher.final()]).toString("base64");
}

test("decodeSpDpPayload — decrypts coordinates to bucket/object/key", () => {
  const value = ecb(Buffer.from("tuya-bkt;2026/09/a.jpg;filekeyfilekey1", "utf8"));
  assert.deepEqual(decodeSpDpPayload(value, "0123456789abcdef", noop), {
    bucket: "tuya-bkt",
    filePath: "2026/09/a.jpg",
    encKey: "filekeyfilekey1",
  });
});

test("decodeSpDpPayload — decrypts an inline JPEG", () => {
  const jpeg = fakeJpeg();
  const out = decodeSpDpPayload(ecb(jpeg), "0123456789abcdef", noop);
  assert.ok(out && out.jpeg);
  assert.equal(out.jpeg[0], 0xff);
  assert.equal(out.jpeg[1], 0xd8);
});

test("decodeSpDpPayload — plain base64 coordinates need no decryption", () => {
  const value = Buffer.from("bkt;path/1.jpg").toString("base64");
  assert.deepEqual(decodeSpDpPayload(value, "0123456789abcdef", noop), {
    bucket: "bkt",
    filePath: "path/1.jpg",
    encKey: null,
  });
});

test("decodeSpDpPayload — unusable input yields null", () => {
  assert.equal(decodeSpDpPayload("", "0123456789abcdef", noop), null);
  assert.equal(decodeSpDpPayload("AAAA", "0123456789abcdef", noop), null);
  assert.equal(decodeSpDpPayload("AAAA", null, noop), null);
});

test("parseMotionMetadata — sp_dp coordinates on a picture DP", () => {
  const value = ecb(Buffer.from("bkt;dir/a.jpg;k", "utf8"));
  const meta = parseMotionMetadata(
    [{ code: "movement_detect_pic", value }],
    noop,
    "Cam",
    "0123456789abcdef",
  );
  assert.deepEqual(meta, { bucket: "bkt", filePath: "dir/a.jpg", encKey: "k" });
});

// ── tryDecodeCameraImage ──

test("tryDecodeCameraImage — defers movement_detect_pic metadata to the S3 path", () => {
  const device = { name: "Peephole", local_key: "0123456789abcdef" };
  const status = [{ code: "movement_detect_pic", value: metadataPayload() }];
  assert.equal(tryDecodeCameraImage(device, status, noop), null);
});

test("tryDecodeCameraImage — decodes an inline AES-128-ECB doorbell_pic", () => {
  const jpeg = fakeJpeg();
  const cipher = crypto.createCipheriv("aes-128-ecb", Buffer.from("0123456789abcdef", "utf8"), null);
  const value = Buffer.concat([cipher.update(jpeg), cipher.final()]).toString("base64");
  const device = { name: "Doorbell", local_key: "0123456789abcdef" };
  const out = tryDecodeCameraImage(device, [{ code: "doorbell_pic", value }], noop);
  assert.ok(out && out[0] === 0xff && out[1] === 0xd8);
  assert.equal(out.length, jpeg.length);
});

// ── extractAlarmCode ──

test("extractAlarmCode — returns the picture DP's code from a wake/alarm burst", () => {
  const status = [
    { code: "wireless_awake", value: true },
    { code: "ipc_human", value: "eyJ2Ijoi..." },
    { code: "sd_storge", value: "30531200|17592064" },
  ];
  assert.equal(extractAlarmCode(status), "ipc_human");
});

test("extractAlarmCode — null when no picture DP is present or value is empty", () => {
  assert.equal(extractAlarmCode([{ code: "battery", value: 85 }]), null);
  assert.equal(extractAlarmCode([{ code: "ipc_human", value: "" }]), null);
  assert.equal(extractAlarmCode(null), null);
  assert.equal(extractAlarmCode(undefined), null);
});

// ── captured payload shape (regression fixture) ──
// A DP-212 alarm-image payload captured from a peephole camera on the Smart Life
// app broker, with the coordinates and key replaced by synthetic ones. Its
// base64 body is
// {v,bucket,cmd:"ipc_linger",type:"image",with:"resource",alarm,time,files}.
// This pins the exact coordinates the movement-configs fetch depends on so a
// future change cannot silently break the decode of a live payload.
const REAL_DP212_PAYLOAD =
  "eyJ2IjoiNC4wIiwiYnVja2V0IjoidHktZXUtc3RvcmFnZTMwIiwiY21kIjoiaXBjX2xpbmdlciIsInR5cGUiOiJpbWFnZSIsIndpdGgiOiJyZXNvdXJjZSIsImFsYXJtIjp0cnVlLCJ0aW1lIjoxNzkwMzU4NzU1LCJmaWxlcyI6W1siLzJlMDJjNi0wMDAwMDAwMDAtMDAwMDAwMDAwMDAwMDAwMDAwMDAvdW5pZnkvMTc5MDM1ODc1NS5qcGVnIiwiMDEyMzQ1Njc4OWFiY2RlZiJdXX0=";

test("real DP-212 payload — decodes to the exact S3 coordinates and key", () => {
  const meta = parseMotionMetadataValue(REAL_DP212_PAYLOAD);
  assert.deepEqual(meta, {
    bucket: "ty-eu-storage30",
    filePath: "/2e02c6-000000000-00000000000000000000/unify/1790358755.jpeg",
    encKey: "0123456789abcdef",
  });
  // The code is the DP's own `cmd`, as ipc-status.js maps DP 212.
  const status = [{ code: "ipc_linger", value: REAL_DP212_PAYLOAD }];
  assert.equal(extractAlarmCode(status), "ipc_linger");
  assert.equal(parseMotionMetadata(status, noop, "Peephole").bucket, "ty-eu-storage30");
});
