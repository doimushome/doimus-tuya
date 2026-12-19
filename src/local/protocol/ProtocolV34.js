// SPDX-License-Identifier: MIT
//
// Follows the protocol documented in tinytuya (MIT) — https://github.com/jasonacox/tinytuya
// Copyright (c) 2024 Jason Cox
// Modified for Doimus: The local protocol layer was written independently and then checked against the upstream by building the same logical frame with both implementations and byte-comparing the results. No code copied.
//
// Full attribution and the upstream licence text: see NOTICE.

const { encryptECB, decryptECB, encryptECBNoPad, NO_VERSION_HEADER_CMDS, packMessage55AA, unpackMessage55AA, VERSION_HEADER_LEN, buildVersionHeader } = require('./ProtocolUtilities');

class ProtocolV34 {
  constructor() {
    this.sessionKey = null;
  }

  encodeFrame(cmd, data, seqNo, sessionKey, deviceKey) {
    const key = sessionKey || this.sessionKey || deviceKey;
    // The version header goes inside the ciphertext on the way out too — that
    // is where a gateway looks for it, and where this class reads it back.
    const plaintext = NO_VERSION_HEADER_CMDS.has(cmd)
      ? data
      : Buffer.concat([buildVersionHeader('3.4'), data]);
    return packMessage55AA(seqNo || 0, cmd, encryptECB(plaintext, key), key);
  }

  decodeFrame(frame, deviceKey, sessionKey) {
    const key = sessionKey || this.sessionKey || deviceKey;
    // The HMAC covers the return code too, so it is verified before the return
    // code comes off.
    const result = unpackMessage55AA(frame, key);
    if (!result) return null;

    let decrypted;
    try {
      decrypted = decryptECB(result.payload, key);
    } catch (_) {
      return null;
    }

    // Unlike 3.3, the version header here travels inside the ciphertext, so it
    // only becomes visible after decrypting.
    if (
      decrypted.length >= VERSION_HEADER_LEN &&
      decrypted.subarray(0, 3).toString('utf8') === '3.4'
    ) {
      decrypted = decrypted.subarray(VERSION_HEADER_LEN);
    }

    return { ...result, payload: decrypted };
  }

  processKeyExchangeStep2(step2Payload, localNonce, realKey) {
    // decodeFrame has already decrypted the reply, so what arrives here is the
    // device nonce itself. Decrypting it a second time XORs the client nonce
    // against garbage and yields a session key the gateway cannot decrypt our
    // frames with — the gateway then closes the connection without replying.
    const remoteNonce = step2Payload.subarray(0, 16);
    const xored = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) {
      xored[i] = localNonce[i] ^ remoteNonce[i];
    }
    this.sessionKey = encryptECBNoPad(xored, realKey);
    return this.sessionKey;
  }
}

module.exports = ProtocolV34;
