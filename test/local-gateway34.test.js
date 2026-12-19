"use strict";

// A v3.4 gateway is the hardest local session to get right, and the one the
// reference's whole key-exchange dance exists for. This fake is deliberately
// strict: it implements the DEVICE side of the handshake by hand (node:crypto
// only — not the repo's helpers, so a self-consistent loopback cannot hide a
// bug) and it slams the door on anything that is not the reference's sequence:
//
//   * a frame that is not a 3.4 handshake before the session key is derived
//     (a wrong-version or stale-session-key client) closes the connection;
//   * the START payload has to decrypt under the LOCAL key to exactly the
//     16-byte client nonce — a START encrypted with a leftover session key,
//     which is how a reconnect used to go out, decrypts to 48 bytes of garbage
//     and is refused;
//   * the FINISH has to carry HMAC(local_key, device_nonce);
//   * the reference's sequence numbers, 1 / 2 / 3 with no gaps.
//
// It also counts connections, so the probe behaviour (one dial per candidate,
// no reconnect churn mid-sweep) is observable.

const net = require("node:net");
const crypto = require("node:crypto");
const test = require("node:test");
const assert = require("node:assert/strict");

const LocalDevice = require("../src/local/LocalDevice");
const { detectProtocol } = require("../src/local/protocol-detect");

const KEY = Buffer.from("abcdef1234567890");
const CHILD = "a000000000000001";

function ecbEncrypt(key, data) {
  const c = crypto.createCipheriv("aes-128-ecb", key, "");
  return Buffer.concat([c.update(data), c.final()]);
}
function ecbDecrypt(key, data) {
  const d = crypto.createDecipheriv("aes-128-ecb", key, "");
  d.setAutoPadding(false);
  const out = Buffer.concat([d.update(data), d.final()]);
  const pad = out[out.length - 1];
  return pad > 0 && pad <= 16 ? out.subarray(0, out.length - pad) : out;
}
function ecbNoPad(key, data) {
  const c = crypto.createCipheriv("aes-128-ecb", key, "");
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}
function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}
function versionHeader(v) {
  const h = Buffer.alloc(15);
  h.write(v, 0, 3, "utf8");
  return h;
}
function pack55(cmd, seqno, payload, key) {
  const header = Buffer.alloc(16);
  header.writeUInt32BE(0x000055aa, 0);
  header.writeUInt32BE(seqno, 4);
  header.writeUInt32BE(cmd, 8);
  header.writeUInt32BE(payload.length + 32 + 4, 12);
  const body = Buffer.concat([header, payload]);
  const suffix = Buffer.alloc(4);
  suffix.writeUInt32BE(0x0000aa55, 0);
  return Buffer.concat([body, hmac(key, body), suffix]);
}

/**
 * @param {object} [opts]
 * @param {number} [opts.closeAfterHandshake] drop the socket once this many
 *   handshakes have completed (to force an auto-reconnect).
 */
function startFake34Gateway(opts = {}) {
  const state = {
    connections: 0,
    // A frame from a client that is not speaking 3.4 at all: expected while the
    // sweep works through the older candidates.
    wrongVersion: 0,
    // A broken 3.4 handshake: the client sent the wrong key or the wrong HMAC.
    // With a correct key this must stay at zero.
    badHandshake: 0,
    handshakes: 0,
    frames: [], // { cmd, seqno } for every client frame the device accepted
    childQueries: 0,
  };
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    state.connections += 1;
    let buf = Buffer.alloc(0);
    let sessionKey = null;
    let remoteNonce = null;
    const slam = (why) => {
      if (why === "bad-handshake") state.badHandshake += 1;
      else state.wrongVersion += 1;
      socket.destroy();
    };

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 16) break;
        if (buf.readUInt32BE(0) !== 0x000055aa) return slam("wrong-version");
        const seqno = buf.readUInt32BE(4);
        const cmd = buf.readUInt32BE(8);
        const length = buf.readUInt32BE(12);
        const total = 16 + length;
        if (buf.length < total) break;
        const frame = buf.subarray(0, total);
        buf = buf.subarray(total);
        const payload = frame.subarray(16, total - 32 - 4);

        if (cmd === 3) {
          const clientNonce = ecbDecrypt(KEY, payload);
          if (clientNonce.length !== 16) return slam("bad-handshake"); // stale session key
          state.frames.push({ cmd, seqno });
          remoteNonce = crypto.randomBytes(16);
          socket.write(
            pack55(
              4,
              seqno,
              Buffer.concat([
                Buffer.alloc(4),
                ecbEncrypt(KEY, Buffer.concat([remoteNonce, hmac(KEY, clientNonce)])),
              ]),
              KEY,
            ),
          );
          sessionKey = ecbNoPad(
            KEY,
            Buffer.from(clientNonce.map((b, i) => b ^ remoteNonce[i])),
          );
          state.handshakes += 1;
          if (opts.closeAfterHandshake && state.handshakes === opts.closeAfterHandshake) {
            setTimeout(() => socket.destroy(), 50);
          }
          continue;
        }
        if (cmd === 5) {
          if (!sessionKey) return slam("bad-handshake");
          if (!ecbDecrypt(KEY, payload).equals(hmac(KEY, remoteNonce))) {
            return slam("bad-handshake");
          }
          state.frames.push({ cmd, seqno });
          continue;
        }
        // Any other frame before the session key is a wrong-version client.
        if (!sessionKey) return slam("wrong-version");

        let plain;
        try {
          plain = ecbDecrypt(sessionKey, payload);
        } catch (_) {
          return slam("bad-handshake");
        }
        if (plain.length >= 15 && plain.subarray(0, 3).toString("utf8") === "3.4") {
          plain = plain.subarray(15);
        }
        state.frames.push({ cmd, seqno });
        const text = plain.toString("utf8");
        const reply = (json) =>
          pack55(
            8,
            seqno,
            Buffer.concat([
              Buffer.alloc(4),
              ecbEncrypt(
                sessionKey,
                Buffer.concat([versionHeader("3.4"), Buffer.from(JSON.stringify(json))]),
              ),
            ]),
            sessionKey,
          );
        if (cmd === 9) {
          socket.write(
            pack55(
              9,
              seqno,
              Buffer.concat([
                Buffer.alloc(4),
                ecbEncrypt(sessionKey, Buffer.concat([versionHeader("3.4"), Buffer.from("{}")])),
              ]),
              sessionKey,
            ),
          );
        } else if (cmd === 16 && text.includes(CHILD)) {
          state.childQueries += 1;
          socket.write(reply({ cid: CHILD, dps: { 1: "close" } }));
        } else if (cmd === 16) {
          // A gateway reports no state for itself.
          socket.write(reply({ dps: {} }));
        } else {
          socket.write(reply({}));
        }
      }
    });
    socket.on("error", () => {});
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({
        server,
        port: server.address().port,
        state,
        // Close the listener and drop any socket the client left open, or the
        // runner keeps the process alive waiting on the connection.
        close: () => {
          for (const s of sockets) s.destroy();
          server.close();
        },
      }),
    );
  });
}

function makeDevice(port, version = "3.4", extra = {}) {
  return new LocalDevice(
    Object.assign(
      { id: "bf00000000000000000003", key: KEY, ip: "127.0.0.1", port, version, log: () => {} },
      extra,
    ),
  );
}

test("a v3.4 gateway completes the handshake and its child answers", async (t) => {
  const { close, port, state } = await startFake34Gateway();
  t.after(close);

  const found = await detectProtocol({
    createDevice: (version) => makeDevice(port, version),
    timeoutMs: 2500,
    children: [CHILD],
    log: () => {},
  });
  if (found) t.after(() => found.device.disconnect());

  assert.ok(found, "the gateway must be recognised");
  assert.equal(found.version, "3.4", "a 3.4 gateway speaks 3.4");
  assert.equal(state.badHandshake, 0, "a correct key must never fail the handshake");
  assert.ok(state.childQueries >= 1, "the gateway must be asked about its child");
});

test("the v3.4 handshake uses the reference's exact sequence numbers", async (t) => {
  const { close, port, state } = await startFake34Gateway();
  t.after(close);

  const found = await detectProtocol({
    createDevice: (version) => makeDevice(port, version),
    timeoutMs: 2500,
    children: [CHILD],
    log: () => {},
  });
  if (found) t.after(() => found.device.disconnect());
  assert.ok(found);

  const seqOf = (cmd) => (state.frames.find((f) => f.cmd === cmd) || {}).seqno;
  assert.equal(seqOf(3), 1, "START is sequenced 1");
  assert.equal(seqOf(5), 2, "FINISH is sequenced 2, immediately after START");
  const firstQuery = state.frames.find((f) => f.cmd === 16);
  assert.ok(firstQuery, "a query follows the handshake");
  assert.equal(firstQuery.seqno, 3, "the first query is sequenced 3");
});

test("a reconnect negotiates a fresh session key instead of reusing the old one", async (t) => {
  // Close the socket once the first handshake completes, forcing the device's
  // own reconnect path. If the second START is encrypted with the first
  // session key, the fake decrypts garbage and slams it instead of answering.
  const { close, port, state } = await startFake34Gateway({ closeAfterHandshake: 1 });
  t.after(close);

  const device = makeDevice(port);
  t.after(() => device.disconnect());
  const connects = [];
  device.on("connect", () => connects.push(Date.now()));
  device.on("error", () => {});

  device.connect();
  await new Promise((r) => setTimeout(r, 2600));

  assert.ok(state.handshakes >= 2, `the reconnect must handshake again (saw ${state.handshakes})`);
  assert.equal(state.badHandshake, 0, "the reconnected START must still use the local key");
  assert.ok(connects.length >= 2, "the device is usable again after the drop");
});

test("a device that slams the door is probed once per candidate, and the sweep still reaches 3.4", async (t) => {
  const { close, port, state } = await startFake34Gateway();
  t.after(close);

  const found = await detectProtocol({
    createDevice: (version) => makeDevice(port, version),
    timeoutMs: 2000,
    children: [CHILD],
    log: () => {},
  });
  if (found) t.after(() => found.device.disconnect());

  assert.ok(found, "the later candidate must still be reached");
  assert.equal(found.version, "3.4");
  // 3.3, 3.1 and 3.2 are refused (they only speak the older protocols), then
  // 3.4 answers. One connection each: a reconnect loop would restart the walk
  // and dial the same candidate several times.
  assert.equal(
    state.connections,
    4,
    `each candidate is dialled exactly once, saw ${state.connections}`,
  );
});

test("START is encrypted with the local key, not a session key left over from before", () => {
  const device = makeDevice(1);
  device.sessionKey = Buffer.alloc(16, 0xaa);
  device.protocol.sessionKey = Buffer.alloc(16, 0xaa);
  let sent = null;
  device._sendCommand = (cmd, payload, key) => {
    sent = { cmd, key };
  };

  device._handleConnect();

  assert.equal(sent.cmd, 3, "the handshake starts with a key-exchange START");
  assert.equal(device.sessionKey, null, "no stale session key survives into a new connection");
  assert.equal(device.protocol.sessionKey, null);
  assert.equal(sent.key, undefined, "START passes no session key, so the encoder uses the local key");
  assert.equal(device.tmpLocalKey.length, 16);
  device.disconnect();
});
