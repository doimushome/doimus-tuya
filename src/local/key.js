"use strict";

/**
 * Decode a Tuya local key into the AES key bytes.
 *
 * A local key is **16 ASCII characters** (e.g. "abcdef1234567890"), so its AES
 * key is those 16 bytes. Decoding it as hex yields 8 bytes, and AES then throws
 * "Invalid key length" the moment the device answers — mid-connection, which
 * took the whole plugin process down.
 *
 * The 32-character hex form is still accepted, since some tools present the key
 * that way.
 *
 * Returns null for anything that cannot be a key, so callers skip the device
 * instead of dialling it with a broken key.
 */
function localKeyBuffer(raw) {
  const key = String(raw == null ? "" : raw).trim();
  if (key.length === 16) return Buffer.from(key, "utf8");
  if (key.length === 32 && /^[0-9a-fA-F]+$/.test(key)) return Buffer.from(key, "hex");
  return null;
}

module.exports = { localKeyBuffer };
