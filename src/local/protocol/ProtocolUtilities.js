// SPDX-License-Identifier: MIT
//
// Follows the protocol documented in tinytuya (MIT) — https://github.com/jasonacox/tinytuya
// Copyright (c) 2024 Jason Cox
// Modified for Doimus: The local protocol layer was written independently and then checked against the upstream by building the same logical frame with both implementations and byte-comparing the results. No code copied.
//
// Full attribution and the upstream licence text: see NOTICE.

const crypto = require('crypto');
const zlib = require('zlib');

const PREFIX_55AA = 0x000055AA;
const SUFFIX_55AA = 0x0000AA55;
const PREFIX_6699 = 0x00006699;
const SUFFIX_6699 = 0x00009966;

const HEADER_SIZE_6699 = 18;

const NO_VERSION_HEADER_CMDS = new Set([3, 4, 5, 9, 0x0a, 0x10, 0x12, 0x40]);

function hmac(data, key) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function encryptECB(data, key) {
  // Node pads with PKCS#7 on its own — the reference client's frames are
  // padded exactly once.
  const cipher = crypto.createCipheriv('aes-128-ecb', key, '');
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function decryptECB(data, key) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, '');
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function encryptECBNoPad(data, key) {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, '');
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function encryptGCM(data, key, iv, aad) {
  const cipher = crypto.createCipheriv('aes-128-gcm', key, iv);
  if (aad) {
    cipher.setAAD(aad, { plaintextLength: data.length });
  }
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { ciphertext: encrypted, authTag };
}

function decryptGCM(ciphertext, key, iv, authTag, aad) {
  const decipher = crypto.createDecipheriv('aes-128-gcm', key, iv);
  decipher.setAuthTag(authTag);
  if (aad) {
    decipher.setAAD(aad, { plaintextLength: ciphertext.length });
  }
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function packMessage55AA(seqno, cmd, payload, hmacKey) {
  const checksumLen = hmacKey ? 32 : 4;
  const length = payload.length + checksumLen + 4;
  const header = Buffer.alloc(16);
  header.writeUInt32BE(PREFIX_55AA, 0);
  header.writeUInt32BE(seqno, 4);
  header.writeUInt32BE(cmd, 8);
  header.writeUInt32BE(length, 12);
  const body = Buffer.concat([header, payload]);
  let checksum;
  if (hmacKey) {
    checksum = hmac(body, hmacKey);
  } else {
    const crcVal = zlib.crc32(body);
    checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crcVal, 0);
  }
  const suffix = Buffer.alloc(4);
  suffix.writeUInt32BE(SUFFIX_55AA, 0);
  return Buffer.concat([body, checksum, suffix]);
}

function unpackMessage55AA(data, hmacKey, noRetcode) {
  if (data.length < 16) return null;
  const prefix = data.readUInt32BE(0);
  if (prefix !== PREFIX_55AA) return null;
  const seqno = data.readUInt32BE(4);
  const cmd = data.readUInt32BE(8);
  const payloadLen = data.readUInt32BE(12);
  const checksumLen = hmacKey ? 32 : 4;
  const totalLen = 16 + payloadLen;
  if (data.length < totalLen) return null;
  const rawPayload = data.subarray(16, totalLen - checksumLen - 4);
  const body = data.subarray(0, 16 + rawPayload.length);
  const storedChecksum = data.subarray(totalLen - checksumLen - 4, totalLen - 4);
  let hmacOk = true;
  if (hmacKey) {
    const expectedHmac = hmac(body, hmacKey);
    hmacOk = storedChecksum.equals(expectedHmac);
  } else {
    const expectedCrc = zlib.crc32(body);
    const storedCrc = storedChecksum.readUInt32BE(0);
    hmacOk = expectedCrc === storedCrc;
  }
  const suffix = data.readUInt32BE(totalLen - 4);
  if (suffix !== SUFFIX_55AA) return null;
  let retcode = 0;
  let payload = rawPayload;
  if (!noRetcode && rawPayload.length >= 4) {
    retcode = rawPayload.readUInt32BE(0);
    payload = rawPayload.subarray(4);
  }
  return { seqno, cmd, retcode, payload, hmacOk };
}

function packMessage6699(seqno, cmd, plaintext, hmacKey) {
  // GCM requires a unique nonce for every frame encrypted with a session key.
  // A timestamp rounded to 100ms repeats during the START/FINISH/query burst
  // and is not what Tuya's reference client transmits.
  const iv = crypto.randomBytes(12);
  // The 6699 length covers IV + ciphertext + GCM tag.  Unlike 55AA it does
  // not include the four-byte footer.
  const length = 12 + plaintext.length + 16;
  const header = Buffer.alloc(18);
  header.writeUInt32BE(PREFIX_6699, 0);
  header.writeUInt16BE(0, 4);
  header.writeUInt32BE(seqno, 6);
  header.writeUInt32BE(cmd, 10);
  header.writeUInt32BE(length, 14);
  const aad = header.subarray(4, 18);
  const { ciphertext, authTag } = encryptGCM(plaintext, hmacKey, iv, aad);
  const suffix = Buffer.alloc(4);
  suffix.writeUInt32BE(SUFFIX_6699, 0);
  return Buffer.concat([header, iv, ciphertext, authTag, suffix]);
}

function unpackMessage6699(data, hmacKey) {
  if (data.length < HEADER_SIZE_6699) return null;
  const prefix = data.readUInt32BE(0);
  if (prefix !== PREFIX_6699) return null;
  const seqno = data.readUInt32BE(6);
  const cmd = data.readUInt32BE(10);
  const totalLen = data.readUInt32BE(14);
  if (data.length < 18 + totalLen + 4) return null;
  // `fullLen` points immediately after the authentication tag; the footer is
  // outside the length field.
  const fullLen = 18 + totalLen;
  const iv = data.subarray(18, 30);
  const tag = data.subarray(fullLen - 16, fullLen);
  const ciphertext = data.subarray(30, fullLen - 16);
  const aad = data.subarray(4, 18);
  let payload;
  try {
    payload = decryptGCM(ciphertext, hmacKey, iv, tag, aad);
  } catch (_) {
    return { seqno, cmd, payload: null, hmacOk: false };
  }
  // Every TCP frame carries the four-byte return code, zero or not. Taking it
  // off only when it happened to be zero left a non-zero code in front of the
  // payload, which also pushed the version header out of reach so replies to a
  // rejected command never decoded.
  let retcode = 0;
  if (payload.length >= 4) {
    retcode = payload.readUInt32BE(0);
    payload = payload.subarray(4);
  }
  const suffix = data.readUInt32BE(fullLen);
  return { seqno, cmd, retcode, payload, hmacOk: suffix === SUFFIX_6699 };
}

function isFrameComplete(buffer) {
  if (buffer.length < 4) return false;
  const prefix = buffer.readUInt32BE(0);
  if (prefix === PREFIX_55AA) {
    if (buffer.length < 16) return false;
    const payloadLen = buffer.readUInt32BE(12);
    return buffer.length >= 16 + payloadLen;
  }
  if (prefix === PREFIX_6699) {
    if (buffer.length < 18) return false;
    const payloadLen = buffer.readUInt32BE(14);
    return buffer.length >= 18 + payloadLen + 4;
  }
  return false;
}

function extractFrame(buffer) {
  for (let i = 0; i < buffer.length - 3; i++) {
    const possiblePrefix = buffer.readUInt32BE(i);
    if (possiblePrefix === PREFIX_55AA || possiblePrefix === PREFIX_6699) {
      const remaining = buffer.subarray(i);
      if (isFrameComplete(remaining)) {
        let frameLen;
        if (possiblePrefix === PREFIX_55AA) {
          const payloadLen = remaining.readUInt32BE(12);
          frameLen = 16 + payloadLen;
        } else {
          const payloadLen = remaining.readUInt32BE(14);
          frameLen = 18 + payloadLen + 4;
        }
        return {
          frame: remaining.subarray(0, frameLen),
          remaining: buffer.subarray(i + frameLen),
        };
      }
      return null;
    }
  }
  return null;
}

/**
 * Strip the four-byte return code that fronts a device→plugin payload.
 *
 * Every reply a device sends carries a big-endian return code before the real
 * payload. Failing to strip it left the payload four bytes too long, so an
 * AES-ECB step (the v3.4 session-key response) got a length that was not a
 * block multiple and threw "wrong final block length" — the handshake never
 * completed.
 *
 * `onlyIfJson` keeps the return code when what follows it is not the JSON
 * payload itself: the discovery frames answer with the payload, and only some
 * of them carry a return code in front of it.
 */
function stripRetcode(payload, onlyIfJson = false) {
  if (!Buffer.isBuffer(payload) || payload.length < 4) return payload;
  if (onlyIfJson && (payload[0] === 0x7b || payload[4] !== 0x7b)) return payload;
  return payload.slice(4);
}

// The version header — and the "source header" that occupies the same slot — is
// 3 ASCII version bytes followed by 12 bytes. Fifteen, not sixteen: writing 16
// was self-consistent (we read back exactly what we wrote, so the loopback test
// stayed green) but a real device sends 15, which left every reply decoded one
// byte off and rejected.
const VERSION_HEADER_LEN = 15;

function buildVersionHeader(version) {
  const header = Buffer.alloc(VERSION_HEADER_LEN);
  header.write(version, 0, 3, 'utf8');
  return header;
}

module.exports = {
  VERSION_HEADER_LEN,
  buildVersionHeader,
  PREFIX_55AA,
  SUFFIX_55AA,
  PREFIX_6699,
  SUFFIX_6699,
  NO_VERSION_HEADER_CMDS,
  hmac,
  encryptECB,
  decryptECB,
  encryptECBNoPad,
  encryptGCM,
  decryptGCM,
  packMessage55AA,
  unpackMessage55AA,
  packMessage6699,
  unpackMessage6699,
  isFrameComplete,
  extractFrame,
  stripRetcode,
};
