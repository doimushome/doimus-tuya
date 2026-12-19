// SPDX-License-Identifier: MIT
//
// Follows the protocol documented in tinytuya (MIT) — https://github.com/jasonacox/tinytuya
// Copyright (c) 2024 Jason Cox
// Modified for Doimus: The local protocol layer was written independently and then checked against the upstream by building the same logical frame with both implementations and byte-comparing the results. No code copied.
//
// Full attribution and the upstream licence text: see NOTICE.

const crypto = require('crypto');
const { encryptECB, decryptECB, NO_VERSION_HEADER_CMDS, packMessage55AA, unpackMessage55AA, VERSION_HEADER_LEN, buildVersionHeader } = require('./ProtocolUtilities');

// 3.1 control commands are the only 3.1 traffic that is protected, and it does
// it in the older way: base64 of AES-ECB, tagged with a slice of the MD5 of the
// ciphertext and the local key. Everything else on 3.1 goes out in the clear.
const CONTROL_CMD = 7;

class ProtocolV31V32 {
  constructor(version) {
    this.version = version;
  }

  encodeFrame(cmd, data, seqNo, sessionKey, deviceKey) {
    if (this.version === '3.1') {
      let payload = data;
      if (cmd === CONTROL_CMD) {
        const base64 = encryptECB(data, deviceKey).toString('base64');
        const digest = crypto
          .createHash('md5')
          .update(Buffer.concat([
            Buffer.from('data=', 'utf8'),
            Buffer.from(base64, 'utf8'),
            Buffer.from('||lpv=3.1||', 'utf8'),
            deviceKey,
          ]))
          .digest('hex');
        payload = Buffer.from(`3.1${digest.substring(8, 24)}${base64}`, 'latin1');
      }
      return packMessage55AA(seqNo || 0, cmd, payload, null);
    }

    const encrypted = encryptECB(data, deviceKey);
    // Session-key, heartbeat, dp-query and ext-stream frames carry no version
    // header even on 3.2 — prepending one made the device reject them.
    const payload = NO_VERSION_HEADER_CMDS.has(cmd)
      ? encrypted
      : Buffer.concat([buildVersionHeader(this.version), encrypted]);
    return packMessage55AA(seqNo || 0, cmd, payload, null);
  }

  decodeFrame(frame, deviceKey, sessionKey) {
    const result = unpackMessage55AA(frame, null);
    if (!result) return null;

    if (this.version === '3.1') {
      const payload = result.payload;
      if (
        payload.length > 3 + 16 &&
        payload.subarray(0, 3).toString('utf8') === '3.1'
      ) {
        // Three version bytes, then sixteen MD5 characters, then base64.
        try {
          const encrypted = Buffer.from(payload.subarray(19).toString('latin1'), 'base64');
          return { ...result, payload: decryptECB(encrypted, deviceKey) };
        } catch (_) {
          return null;
        }
      }
      return result;
    }

    let encrypted = result.payload;
    if (!NO_VERSION_HEADER_CMDS.has(result.cmd)) {
      if (result.payload.length < VERSION_HEADER_LEN) return null;
      const versionStr = result.payload.subarray(0, 3).toString('utf8');
      if (versionStr !== this.version) return null;
      encrypted = result.payload.subarray(VERSION_HEADER_LEN);
    }

    try {
      const decrypted = decryptECB(encrypted, deviceKey);
      return { ...result, payload: decrypted };
    } catch (_) {
      return null;
    }
  }
}

module.exports = ProtocolV31V32;
