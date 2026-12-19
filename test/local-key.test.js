"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { localKeyBuffer } = require("../src/local/key");

// Regression: the key was decoded as hex, so a 16-character Tuya key became 8
// bytes and AES threw "Invalid key length" mid-connection — which crashed the
// whole plugin process the moment a device answered.
test("a 16-character local key is used as its own bytes, not hex-decoded", () => {
  const key = localKeyBuffer("abcdef1234567890");
  assert.equal(key.length, 16, "AES-128 needs 16 bytes");
  assert.equal(key.toString("utf8"), "abcdef1234567890");
});

test("a 32-character hex key is still accepted as hex", () => {
  const key = localKeyBuffer("00112233445566778899aabbccddeeff");
  assert.equal(key.length, 16);
});

test("a key that cannot be valid is rejected so the device is skipped, not dialled", () => {
  assert.equal(localKeyBuffer(""), null);
  assert.equal(localKeyBuffer("short"), null);
  assert.equal(localKeyBuffer("0123456789abcde"), null); // 15 characters
  assert.equal(localKeyBuffer("0123456789abcdefg"), null); // 17 characters
  assert.equal(localKeyBuffer("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"), null); // 32, not hex
  assert.equal(localKeyBuffer(null), null);
  assert.equal(localKeyBuffer(undefined), null);
});

test("surrounding whitespace is tolerated", () => {
  assert.equal(localKeyBuffer("  abcdef1234567890  ").length, 16);
});
