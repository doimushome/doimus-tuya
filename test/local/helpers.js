"use strict";

// Shared fakes for the local-layer loopback tests: decoding the frames a client
// puts on the wire, and building the device's replies.
//
// Client-to-device frames carry no return code; device-to-client frames always
// do, before the 15-byte version header.

const {
  packMessage55AA,
  unpackMessage55AA,
  encryptECB,
  decryptECB,
  NO_VERSION_HEADER_CMDS,
  VERSION_HEADER_LEN,
  buildVersionHeader,
} = require("../../src/local/protocol/ProtocolUtilities");

// opts.version — when set, a frame carrying a version header must start with it.
function decodeClientFrame(frame, key, opts) {
  const options = opts || {};
  const result = unpackMessage55AA(frame, null, true);
  if (!result) return null;
  let encrypted = result.payload;
  if (!NO_VERSION_HEADER_CMDS.has(result.cmd)) {
    if (result.payload.length < VERSION_HEADER_LEN) return null;
    if (
      options.version &&
      result.payload.subarray(0, 3).toString("utf8") !== options.version
    ) {
      return null;
    }
    encrypted = result.payload.subarray(VERSION_HEADER_LEN);
  }
  try {
    return { ...result, payload: decryptECB(encrypted, key) };
  } catch (_) {
    return null;
  }
}

// opts.conditionalHeader — leave the version header off the commands that skip it
// in both directions (device22's replies); otherwise it is always sent.
// opts.version — header version, default "3.3".
function deviceReply(cmd, jsonOrBuffer, seqno, key, opts) {
  const options = opts || {};
  const plain = Buffer.isBuffer(jsonOrBuffer)
    ? jsonOrBuffer
    : Buffer.from(JSON.stringify(jsonOrBuffer), "utf8");
  const parts = [Buffer.alloc(4)]; // return code
  if (!(options.conditionalHeader && NO_VERSION_HEADER_CMDS.has(cmd))) {
    parts.push(buildVersionHeader(options.version || "3.3"));
  }
  parts.push(encryptECB(plain, key));
  return packMessage55AA(seqno || 1, cmd, Buffer.concat(parts), null);
}

module.exports = { decodeClientFrame, deviceReply };
