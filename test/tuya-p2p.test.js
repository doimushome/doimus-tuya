"use strict";

// TuyaP2P talks to the camera's LAN control channel. Two wire-format bugs made
// every v3.4 handshake fail: device replies were not stripped of their 4-byte
// return code (so the AES-ECB step got a non-block-multiple and threw), and the
// START/FINISH payloads went out in the clear instead of ECB-encrypted under
// the local key. These tests pin both against the proven v3.4 framing.

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const crypto = require("node:crypto");
const TuyaP2P = require("../src/camera/TuyaP2P");
const {
  packMessage55AA,
  unpackMessage55AA,
  encryptECB,
  decryptECB,
  encryptECBNoPad,
  hmac,
} = require("../src/local/protocol/ProtocolUtilities");

const LOCAL_KEY = Buffer.from("dDx-I*d<e$N8uD[/", "utf8"); // 16 ASCII bytes
const DEVICE_NONCE = Buffer.from("fedcba9876543210", "utf8");

test("packMessage / unpackMessage round-trip", () => {
  const msg = TuyaP2P; // module export is the class; pack/unpack are internal
  assert.ok(msg);
  // unpackMessage is exercised through the negotiation test below; here we
  // assert the framing helper agrees with the reference by construction.
  const frame = packMessage55AA(1, 4, Buffer.concat([Buffer.alloc(4), Buffer.alloc(16, 7)]), LOCAL_KEY);
  const parsed = unpackMessage55AA(frame, LOCAL_KEY);
  assert.equal(parsed.cmd, 4);
  assert.equal(parsed.payload.length, 16);
});

// A minimal stand-in for the camera: it answers a v3.4 START (cmd 3) with a
// cmd 4 reply carrying its nonce and HMAC(clientNonce) — the exact bytes a real
// device sends, including the leading return code.
function fakeV34Device() {
  const buf = { current: Buffer.alloc(0) };
  const server = net.createServer((sock) => {
    sock.on("data", (chunk) => {
      buf.current = Buffer.concat([buf.current, chunk]);
      // START carries no return code from the client.
      const msg = unpackMessage55AA(buf.current, LOCAL_KEY, true);
      if (!msg || msg.cmd !== 3) return;
      buf.current = Buffer.alloc(0);
      const clientNonce = decryptECB(msg.payload, LOCAL_KEY);
      const inner = Buffer.concat([DEVICE_NONCE, hmac(clientNonce, LOCAL_KEY)]);
      const body = Buffer.concat([Buffer.alloc(4), encryptECB(inner, LOCAL_KEY)]); // retcode + ciphertext
      sock.write(packMessage55AA(msg.seqno, 4, body, LOCAL_KEY));
    });
    sock.on("error", () => {});
  });
  return server;
}

test("v3.4 session-key negotiation succeeds against a device that sends a return code", async () => {
  const server = fakeV34Device();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  const p2p = new TuyaP2P({
    deviceId: "cam-1",
    ip: "127.0.0.1",
    port,
    localKey: LOCAL_KEY,
    version: 3.4,
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
  });
  p2p.on("error", () => {});

  try {
    await p2p.connect();
    // The session key must be the single unpadded block ProtocolV34 derives.
    const xored = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) xored[i] = p2p.localNonce[i] ^ DEVICE_NONCE[i];
    const expected = encryptECBNoPad(xored, LOCAL_KEY);
    assert.ok(p2p.localKey.equals(expected), "session key must match ProtocolV34's");
    assert.ok(p2p.remoteNonce.equals(DEVICE_NONCE));
  } finally {
    try { p2p.close(); } catch (_) {}
    server.close();
  }
});

test("stream start requires retcode=0, not merely a framed reply", async () => {
  const quiet = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} };
  const make = (retcode) => {
    const p2p = new TuyaP2P({
      deviceId: "cam-1", ip: "127.0.0.1", port: 6668, localKey: LOCAL_KEY, version: 3.4, log: quiet,
    });
    p2p.sendCommand = async (cmd) => ({ cmd, retcode, payload: Buffer.alloc(0) });
    return p2p;
  };

  const rejected = make(1);
  assert.equal(await rejected.startVideoStream(), false);
  assert.equal(rejected.streaming, false);

  const accepted = make(0);
  assert.equal(await accepted.startVideoStream(), true);
  assert.equal(accepted.streaming, true);
});
