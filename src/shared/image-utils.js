const crypto = require("crypto");
const { localKeyBuffer } = require("../local/key");

// Hard cap on downloaded image payloads — a misbehaving or malicious
// endpoint must not be able to exhaust plugin memory. Camera images are
// typically < 2MB; 20MB is generous headroom.
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15000;

/**
 * Download a URL with a hard byte cap and timeout. Resolves to a Buffer,
 * or null on failure/oversize/timeout. Redirects (up to 3) are followed.
 * HTTPS only — blocks http:// and non-http schemes (SSRF hardening).
 */
async function downloadUrl(url, { timeoutMs = DOWNLOAD_TIMEOUT_MS, maxBytes = MAX_DOWNLOAD_BYTES } = {}, redirectsLeft = 3) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== "https:") {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: "manual" });
    clearTimeout(timer);

    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get("location")) {
      if (redirectsLeft <= 0) return null;
      const redirect = new URL(res.headers.get("location"), url).toString();
      return downloadUrl(redirect, { timeoutMs, maxBytes }, redirectsLeft - 1);
    }
    if (res.status !== 200) {
      try { await res.body?.cancel(); } catch (_) {}
      return null;
    }

    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        return null;
      }
      chunks.push(chunk);
    }
    if (total > maxBytes) return null;
    return Buffer.concat(chunks);
  } catch (_) {
    clearTimeout(timer);
    return null;
  }
}

/**
 * Decode the S3 coordinates a Tuya camera embeds in a datapoint value.
 *
 * The value is a base64-encoded JSON object — the shape Tuya's own docs
 * describe for `movement_detect_pic` and the Node-RED reference decoder
 * consumes — or, on some firmware, that JSON as a plain string:
 *   { bucket, files: [[filePath, aesKey]] }
 *
 * Returns { bucket, filePath, encKey } or null. No network requests.
 */
function parseMotionMetadataValue(value) {
  if (typeof value !== "string" || value.length === 0) return null;

  let meta = null;
  try {
    meta = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  } catch (_) {
    // Not base64-encoded JSON — fall through to the plain-JSON form.
  }
  if (!meta) {
    try {
      meta = JSON.parse(value);
    } catch (_) {
      return null;
    }
  }

  if (!meta || !meta.bucket || !meta.files || !meta.files[0] || !meta.files[0][0]) {
    return null;
  }
  return {
    bucket: meta.bucket,
    filePath: meta.files[0][0],
    encKey: meta.files[0][1] || null,
  };
}

/**
 * Extracts bucket, file_path, and optional encryption key without
 * performing any network requests.
 *
 * The coordinates arrive either on the DP value itself (`movement_detect_pic`
 * — the classic IPC DP — and some `initiative_message` payloads) or, for
 * newer `initiative_message` firmware, under a numeric key.
 */
function parseMotionMetadata(status, log, deviceName, localKey) {
  for (const item of status) {
    if (!item || typeof item.code !== "string") continue;

    // 1. The value already holds the coordinates (base64 JSON or plain JSON).
    let meta = parseMotionMetadataValue(item.value);

    // 2. A per-DP encrypted picture payload decrypts to `bucket;object;key`.
    if (!meta && localKey && MOTION_PICTURE_DPS.includes(item.code)) {
      const decoded = decodeSpDpPayload(item.value, localKey, log);
      if (decoded && decoded.bucket) meta = decoded;
    }

    // 3. Numeric key holding base64 JSON (newer initiative_message firmware).
    if (!meta) {
      const metaKey = Object.keys(item).find(
        (k) =>
          /^\d+$/.test(k) && typeof item[k] === "string" && item[k].length > 20,
      );
      if (metaKey) meta = parseMotionMetadataValue(item[metaKey]);
    }

    if (meta) {
      log("debug", `Motion metadata found on ${item.code} for "${deviceName}"`);
      return meta;
    }

    if (item.code === "initiative_message") {
      log(
        "debug",
        `initiative_message without recognisable metadata for "${deviceName}"`,
      );
    }
  }
  return null;
}

function detectImageMime(data) {
  if (!data || data.length < 4) return "application/octet-stream";
  if (data[0] === 0xff && data[1] === 0xd8) return "image/jpeg";
  if (
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38
  ) {
    return "image/gif";
  }
  if (
    data.length > 12 &&
    data.slice(0, 4).toString("ascii") === "RIFF" &&
    data.slice(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return "application/octet-stream";
}

function extractSnapshotUrlFromStatus(status) {
  for (const item of status || []) {
    if (!item || typeof item.value !== "string" || item.value.length < 8)
      continue;

    // HTTPS only: device-controlled URLs must not point the plugin at
    // plaintext or internal http endpoints (SSRF hardening).
    const raw = item.value.trim();
    if (/^https:\/\//i.test(raw)) {
      return raw;
    }

    try {
      const decoded = Buffer.from(raw, "base64").toString("utf8").trim();
      if (/^https:\/\//i.test(decoded)) {
        return decoded;
      }
    } catch (_) {
      // ignore invalid base64
    }
  }
  return null;
}

async function downloadImageFromUrl(url, log, deviceName) {
  if (!url) return null;
  const data = await downloadUrl(url);
  if (!data) return null;
  const mime = detectImageMime(data);
  if (!mime.startsWith("image/")) {
    log(
      "debug",
      `Snapshot URL payload is not an image for "${deviceName}": mime=${mime} size=${data.length}`,
    );
    return null;
  }
  return { data, mime };
}

/**
 * Fetch and decrypt a camera image via Tuya movement-configs API + S3.
 * Network-heavy — call after a delay to let the camera finish uploading.
 */
async function fetchMotionImageFromS3(device, metadata, dm, ctx, log) {
  const { bucket, filePath, encKey } = metadata;

  log(
    "info",
    `Fetching motion image: device="${device.name}" bucket=${bucket} file=${filePath}`,
  );

  // Step 1: Get S3 presigned URL from Tuya movement-configs API
  const configRes = await dm.api.get(
    `/v1.0/devices/${device.id}/movement-configs`,
    { bucket, file_path: filePath },
  );

  if (!configRes.success || !configRes.result) {
    log(
      "warn",
      `Movement-configs API failed for "${device.name}": code=${configRes.code} msg=${configRes.msg}`,
    );
    return null;
  }

  // Result may be a string (URL) or an object with url property.
  const s3Url =
    typeof configRes.result === "string"
      ? configRes.result
      : configRes.result.url;

  if (!s3Url) {
    log(
      "warn",
      `Movement-configs returned no URL for "${device.name}": ${JSON.stringify(configRes.result)}`,
    );
    return null;
  }

  // Step 2: Download from S3 presigned URL
  try {
    const raw = await downloadUrl(s3Url, { timeoutMs: 20000 });
    if (!raw) {
      log(
        "warn",
        `S3 fetch failed for "${device.name}": timeout or oversized payload`,
      );
      return null;
    }

    const jpeg = decryptTuyaMotionImage(raw, encKey, ctx, device, log);
    if (jpeg) return jpeg;
  } catch (e) {
    log("warn", `S3 fetch failed for "${device.name}": ${e.message}`);
  }
  return null;
}

const AES_CBC_BY_KEY_LENGTH = {
  16: "aes-128-cbc",
  24: "aes-192-cbc",
  32: "aes-256-cbc",
};

/**
 * Decrypt a Tuya camera still downloaded from the movement-configs URL.
 *
 * Layout, per Tuya's IPC docs and the Node-RED reference decoder:
 *   [4 bytes version][16 bytes IV][header][AES-CBC ciphertext, PKCS7]
 * The header is 64 bytes on the reference; a few neighbouring sizes are
 * probed only as a fallback, and the working one is cached per device.
 * A response that is already a plain JPEG is returned untouched.
 *
 * `encKey` is the 16/24/32-character key from the metadata's `files[0][1]`,
 * used verbatim as UTF-8 bytes. Returns a JPEG Buffer or null.
 */
function decryptTuyaMotionImage(raw, encKey, ctx, device, log) {
  if (raw[0] === 0xff && raw[1] === 0xd8) {
    log(
      "info",
      `Motion image fetched: device="${device.name}" size=${raw.length}B`,
    );
    return raw;
  }

  if (!encKey || raw.length < 80) {
    log(
      "debug",
      `S3 response not JPEG (no usable key) for "${device.name}": magic=${raw.slice(0, 4).toString("hex")}`,
    );
    return null;
  }

  const aesKey = Buffer.from(encKey, "utf8");
  const algorithm = AES_CBC_BY_KEY_LENGTH[aesKey.length];
  if (!algorithm) {
    log(
      "warn",
      `S3 motion image has an unsupported AES key length (${aesKey.length}) for "${device.name}"`,
    );
    return null;
  }

  const iv = raw.slice(4, 20);

  // Cache the first working offset per device to skip probing next time.
  if (!ctx._snapshotOffsetCache) ctx._snapshotOffsetCache = new Map();
  if (ctx._snapshotOffsetCache.size > 100) ctx._snapshotOffsetCache.clear();
  const cachedOffset = ctx._snapshotOffsetCache.get(device.id);
  const offsets =
    cachedOffset != null ? [cachedOffset] : [64, 68, 72, 60, 56, 76, 80];

  for (const offset of offsets) {
    const ciphertext = raw.slice(offset);
    if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) continue;

    try {
      const decipher = crypto.createDecipheriv(algorithm, aesKey, iv);
      decipher.setAutoPadding(true);
      const jpeg = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]);

      if (jpeg[0] === 0xff && jpeg[1] === 0xd8) {
        ctx._snapshotOffsetCache.set(device.id, offset);
        log(
          "info",
          `Motion image decrypted: device="${device.name}" size=${jpeg.length}B offset=${offset} algo=${algorithm}`,
        );
        return jpeg;
      }
    } catch (_) {
      // Try next offset.
    }
  }

  log(
    "debug",
    `AES decrypt failed for "${device.name}": tried offsets=${offsets.join(",")} totalLen=${raw.length}`,
  );
  return null;
}

// DPs that carry a picture (or the coordinates of one) on a camera.
const MOTION_PICTURE_DPS = ["movement_detect_pic", "doorbell_pic", "ipc_human"];

// `bucket;object[;key]` — the movement-configs coordinates Tuya's per-DP
// encrypted picture payloads decrypt to. Reject anything that looks like JSON
// (the other metadata shape) so the two paths stay distinct.
function parseCoordinates(text) {
  if (typeof text !== "string" || !text.includes(";")) return null;
  if (/[\s{}[\]"]/.test(text)) return null;
  const parts = text.split(";").map((s) => s.trim()).filter((s) => s.length > 0);
  if (parts.length < 2) return null;
  return { bucket: parts[0], filePath: parts[1], encKey: parts[2] || null };
}

/**
 * Decode a camera picture DP the device encrypts per-DP
 * (`valueConvert: sp_dp_encryption` in the device model).
 *
 * The plaintext is either the JPEG itself or the coordinates the
 * movement-configs API wants — `bucket;object;key`, where the key decrypts the
 * file that API returns a link for. Returns { jpeg } or { bucket, filePath,
 * encKey }, or null when nothing decodes.
 */
function decodeSpDpPayload(value, localKey, log) {
  if (typeof value !== "string" || value.length === 0 || !localKey) return null;

  let encrypted;
  try {
    encrypted = Buffer.from(value, "base64");
  } catch (_) {
    return null;
  }
  if (!encrypted || encrypted.length === 0) return null;

  const candidates = [encrypted];
  const keys = deriveKeys(localKey);
  for (const key of Object.values(keys)) {
    for (const cipher of ["aes-128-ecb", "aes-128-cbc"]) {
      try {
        const decipher = crypto.createDecipheriv(
          cipher,
          key,
          cipher === "aes-128-ecb" ? null : Buffer.alloc(16),
        );
        decipher.setAutoPadding(true);
        candidates.push(
          Buffer.concat([decipher.update(encrypted), decipher.final()]),
        );
      } catch (_) {
        // wrong key or mode — try the next combination
      }
    }
  }

  for (const buf of candidates) {
    if (buf[0] === 0xff && buf[1] === 0xd8) return { jpeg: buf };
    const coords = parseCoordinates(buf.toString("utf8").trim());
    if (coords) return coords;
  }

  if (log) {
    log(
      "debug",
      `sp_dp decode produced neither a JPEG nor coordinates (len=${encrypted.length})`,
    );
  }
  return null;
}

/**
 * Attempt to decode an inline camera image from device status.
 *
 * Handles two formats:
 * 1. initiative_message — JSON with hex-encoded AES-128-CBC data (v4.0)
 * 2. a picture DP whose value is encrypted per-DP
 *
 * `movement_detect_pic` may instead carry base64 JSON S3 coordinates (see
 * parseMotionMetadata), which fetchMotionImageFromS3 handles.
 *
 * Returns a JPEG Buffer or null.
 */
function tryDecodeCameraImage(device, status, log) {
  const localKey = device.local_key;
  if (!localKey) {
    if (log)
      log(
        "debug",
        `Camera image decode skipped: no local_key for "${device.name}"`,
      );
    return null;
  }

  // First pass: try initiative_message (only one item will match)
  const imItem = status.find((s) => s.code === "initiative_message" && typeof s.value === "string" && s.value.length > 0);
  if (imItem) {
    const jpeg = tryDecodeInitiativeMessage(imItem, localKey, log);
    if (jpeg) return jpeg;
  }

  // Second pass: a picture DP the camera encrypted per-DP.
  for (const item of status) {
    if (!MOTION_PICTURE_DPS.includes(item.code)) continue;
    if (typeof item.value !== "string" || item.value.length === 0) continue;
    // S3 coordinates, not an encrypted image — parseMotionMetadata handles them.
    if (parseMotionMetadataValue(item.value)) continue;
    const decoded = decodeSpDpPayload(item.value, localKey, log);
    if (decoded && decoded.jpeg) {
      log(
        "info",
        `Camera image captured: device="${device.name}" code=${item.code} size=${decoded.jpeg.length}B`,
      );
      return decoded.jpeg;
    }
  }

  if (log) {
    const codes = status
      .filter((s) => typeof s.value === "string" && s.value.length > 0)
      .map((s) => s.code);
    if (codes.length > 0) {
      log(
        "debug",
        `Camera image decode: no JPEG extracted from codes=[${codes.join(",")}] for "${device.name}"`,
      );
    }
  }
  return null;
}

// Key variants Tuya cameras use for the inline (DP) image encryption.
// The canonical key is the 16-character local key as UTF-8 bytes — what
// localKeyBuffer returns, and what the devices actually expect. A 32-byte
// sha256 can never be an AES-128 key, so it is not attempted; md5 is kept
// for firmware that derives its key that way.
function deriveKeys(localKey) {
  const keys = {};
  const raw = localKeyBuffer(localKey);
  if (raw) keys.raw = raw;
  keys.md5 = crypto.createHash("md5").update(localKey).digest();
  return keys;
}

// Try decrypting with each derived key. Returns the JPEG Buffer on success
// or null. `cipher` is "aes-128-cbc" or "aes-128-ecb"; `iv` is null for ECB.
// `logPrefix` and `logCtx` customize log messages.
function decryptWithKeyAttempts(encrypted, cipher, iv, localKey, log, logPrefix, logCtx) {
  const keys = deriveKeys(localKey);
  for (const [label, key] of Object.entries(keys)) {
    try {
      const decipher = crypto.createDecipheriv(cipher, key, iv);
      decipher.setAutoPadding(true);
      const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      if (decrypted[0] === 0xff && decrypted[1] === 0xd8) {
        if (log) log("info", `${logPrefix} decoded OK: key=${label} ${logCtx} size=${decrypted.length}B`);
        return decrypted;
      }
      if (log) {
        log("debug", `${logPrefix} decode: key=${label} decrypted but no JPEG magic (first 4 bytes: ${decrypted.slice(0, 4).toString("hex")})`);
      }
    } catch (e) {
      if (log) log("debug", `${logPrefix} decrypt failed: key=${label} error=${e.message}`);
    }
  }
  return null;
}

function tryDecodeInitiativeMessage(item, localKey, log) {
  if (item.code !== "initiative_message") return null;
  try {
    const msg = JSON.parse(item.value);
    if (!msg.files || msg.files.length === 0) return null;

    for (const file of msg.files) {
      if (!file.data || !file.iv) continue;
      try {
        const encrypted = Buffer.from(file.data, "hex");
        const iv = Buffer.from(file.iv, "hex");
        const result = decryptWithKeyAttempts(
          encrypted, "aes-128-cbc", iv, localKey, log,
          "Initiative message", `keyLen=${localKey.length}`,
        );
        if (result) return result;
      } catch (_) {
        // file.data or file.iv not valid hex
      }
    }
  } catch (_) {
    // not valid JSON
  }
  return null;
}

// Picture-DP codes a camera reports — the semantic alarm that produced a
// capture. On the app-broker IPC path the code IS the DP's `cmd` (ipc_human,
// ipc_linger, ipc_low_battery, …); on the cloud path it is the classic code
// (movement_detect_pic / doorbell_pic). Lower-cased match keeps it robust to
// firmware that reports a differently-cased variant.
const ALARM_CODE_PATTERN = /movement|motion|doorbell|human|person|pir|ipc_/i;

/**
 * The alarm code carried by a burst of status items (what actually triggered
 * the capture), or null when none of them is a picture DP. Non-destructive —
 * the caller keeps the full status array for decoding.
 */
function extractAlarmCode(status) {
  if (!Array.isArray(status)) return null;
  for (const item of status) {
    if (
      item &&
      typeof item.code === "string" &&
      item.value &&
      ALARM_CODE_PATTERN.test(item.code)
    ) {
      return item.code;
    }
  }
  return null;
}

module.exports = {
  parseMotionMetadata,
  parseMotionMetadataValue,
  detectImageMime,
  extractSnapshotUrlFromStatus,
  downloadImageFromUrl,
  fetchMotionImageFromS3,
  decryptTuyaMotionImage,
  decodeSpDpPayload,
  deriveKeys,
  tryDecodeCameraImage,
  extractAlarmCode,
};
