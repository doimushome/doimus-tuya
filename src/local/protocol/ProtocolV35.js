// SPDX-License-Identifier: MIT
//
// Follows the protocol documented in tinytuya (MIT) — https://github.com/jasonacox/tinytuya
// Copyright (c) 2024 Jason Cox
// Modified for Doimus: The local protocol layer was written independently and then checked against the upstream by building the same logical frame with both implementations and byte-comparing the results. No code copied.
//
// Full attribution and the upstream licence text: see NOTICE.

const { encryptGCM, NO_VERSION_HEADER_CMDS, packMessage6699, unpackMessage6699, VERSION_HEADER_LEN, buildVersionHeader } = require('./ProtocolUtilities');

class ProtocolV35 {
  constructor() {
    this.sessionKey = null;
  }

  encodeFrame(cmd, data, seqNo, sessionKey, deviceKey) {
    const key = sessionKey || this.sessionKey || deviceKey;
    if (NO_VERSION_HEADER_CMDS.has(cmd)) {
      return packMessage6699(seqNo || 0, cmd, data, key);
    }
    const plaintext = Buffer.concat([buildVersionHeader('3.5'), data]);
    return packMessage6699(seqNo || 0, cmd, plaintext, key);
  }

  decodeFrame(frame, deviceKey, sessionKey) {
    const key = sessionKey || this.sessionKey || deviceKey;
    const result = unpackMessage6699(frame, key);
    if (!result) return null;
    // A frame whose tag did not verify is not a frame: hand the caller nothing
    // rather than a payload-less result it would try to parse.
    if (result.payload === null || result.hmacOk === false) return null;
    let payload = result.payload;
    // The return code and the version header both travel inside the ciphertext
    // here; the return code has already been taken off by the unpacker.
    if (
      !NO_VERSION_HEADER_CMDS.has(result.cmd) &&
      payload.length >= VERSION_HEADER_LEN &&
      payload.subarray(0, 3).toString('utf8') === '3.5'
    ) {
      payload = payload.subarray(VERSION_HEADER_LEN);
    }
    return { ...result, payload };
  }

  processKeyExchangeStep2(step2Payload, localNonce, realKey) {
    // Already decrypted by decodeFrame: this is the device nonce, not
    // ciphertext. A second decryption here breaks the session key.
    const remoteNonce = step2Payload.subarray(0, 16);
    const xored = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) {
      xored[i] = localNonce[i] ^ remoteNonce[i];
    }
    const iv = Buffer.from(localNonce.subarray(0, 12));
    const { ciphertext } = encryptGCM(xored, realKey, iv);
    this.sessionKey = ciphertext.subarray(0, 16);
    return this.sessionKey;
  }
}

module.exports = ProtocolV35;
