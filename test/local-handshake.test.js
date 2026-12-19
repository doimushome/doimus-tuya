"use strict";

const crypto = require("node:crypto");
const test = require("node:test");
const assert = require("node:assert/strict");

const LocalDevice = require("../src/local/LocalDevice");
const {
  hmac,
  packMessage6699,
  unpackMessage6699,
} = require("../src/local/protocol/ProtocolUtilities");

const KEY = Buffer.from("abcdef1234567890");

function device(version) {
  return new LocalDevice({
    id: "gateway",
    key: KEY,
    ip: "192.0.2.1",
    version,
    log: () => {},
  });
}

test("3.4/3.5 START hands the encoder a raw client nonce", () => {
  for (const version of ["3.4", "3.5"]) {
    const local = device(version);
    let sent;
    local._sendCommand = (cmd, payload) => { sent = { cmd, payload }; };

    local._handleConnect();

    assert.equal(sent.cmd, 3);
    assert.equal(sent.payload, local.tmpLocalKey);
    assert.equal(sent.payload.length, 16);
    local.disconnect();
  }
});

test("3.4/3.5 verify RESP and send FINISH with the device-nonce HMAC", () => {
  for (const version of ["3.4", "3.5"]) {
    const local = device(version);
    local.tmpLocalKey = Buffer.from("1234567890abcdef");
    const deviceNonce = crypto.randomBytes(16);
    const response = Buffer.concat([deviceNonce, hmac(local.tmpLocalKey, KEY)]);
    const sent = [];
    local._sendCommand = (cmd, payload) => sent.push({ cmd, payload });

    local._handleKeyExchange(response);

    assert.equal(sent[0].cmd, 5);
    assert.deepEqual(sent[0].payload, hmac(deviceNonce, KEY));
    assert.equal(local.connected, true);
    local.disconnect();
  }
});

test("6699 length excludes the footer and frames round-trip", () => {
  const body = Buffer.from('{"dps":{"1":true}}');
  // A device reply carries its return code inside the ciphertext, ahead of the
  // payload. Our own outgoing frames do not (the reference sends retcode None),
  // so a frame worth unpacking is built the way a device builds one.
  const retcode = Buffer.alloc(4);
  retcode.writeUInt32BE(7, 0);
  const frame = packMessage6699(7, 16, Buffer.concat([retcode, body]), KEY);

  assert.equal(frame.readUInt32BE(14), frame.length - 18 - 4);
  const unpacked = unpackMessage6699(frame, KEY);
  assert.ok(unpacked);
  assert.equal(unpacked.hmacOk, true);
  assert.equal(unpacked.retcode, 7);
  assert.deepEqual(unpacked.payload, body);
});
