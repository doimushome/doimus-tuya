"use strict";

// The camera's own awake flag — DP 149 `wireless_awake` — is the only ground
// truth for "the peephole is awake": the camera reports it over the Smart Life
// app broker while it is up. index.js records the latest value per Tuya device
// id as DP messages arrive, so the stream allocation can read it without
// touching the broker itself.
//
// The allocation (src/camera/camera-streaming.js) keys off this: the relay URL
// is re-issued on the asleep→awake edge, and only for an awake camera.

const AWAKE_DP_CODE = "wireless_awake";

// A reported awake=TRUE must be believed only briefly. A sleeping Tuya
// battery camera pushes no datapoint — including awake=false — so a true
// recorded during one wake window would otherwise be read as "still awake"
// arbitrarily long after the camera went back to sleep, and a live-view
// allocation would then fire against a sleeping camera (the 13:17 attempt
// allocated on a true recorded 27 minutes early). Every observed awake
// window today lasted 32–36s; two minutes is a safe, generous ceiling.
const STALE_AWAKE_MS = 120000;

/** The latest DP 149 value recorded for a device — true, false or undefined
 *  when nothing is recorded. */
function recordedAwake(ctx, deviceId) {
  const map = ctx && ctx._cameraAwake;
  if (!map) return undefined;
  const entry = map.get(deviceId);
  if (entry === undefined) return undefined;
  if (entry && entry.at && Date.now() - entry.at > STALE_AWAKE_MS) {
    // The camera cannot report its own sleep; the window expired.
    return false;
  }
  return !!entry.value;
}

/**
 * True when the camera says it is awake.
 *
 * The cached flag (set by index.js when DP 149 arrives) wins, and any `true`
 * counts — the app broker reports the flag as a boolean or a string, and a
 * device the plugin re-read may carry it in `status` instead. Tolerates a
 * device whose `status` is not (yet) an array — a device the plugin has only
 * just registered carries an empty object.
 */
function isCameraAwake(tuyaDevice, ctx) {
  if (!tuyaDevice) return false;
  if (recordedAwake(ctx, tuyaDevice.id) === true) return true;
  const status = tuyaDevice.status;
  const dp = Array.isArray(status)
    ? status.find((s) => s && s.code === AWAKE_DP_CODE)
    : undefined;
  return !!(dp && (dp.value === true || dp.value === "true"));
}

/**
 * Whether this device can report DP 149 at all.
 *
 * The Magic S1's own DP model has no `wireless_awake` code, so waiting for that
 * edge can only end in the long fallback timer. A device that has already sent
 * DP 149 over IPC counts even when its schema omitted the code (the peephole's
 * schema is empty).
 */
function hasAwakeSignal(tuyaDevice, ctx) {
  if (!tuyaDevice) return false;
  if (recordedAwake(ctx, tuyaDevice.id) !== undefined) return true;
  if ((tuyaDevice.schema || []).some((s) => s && s.code === AWAKE_DP_CODE)) return true;
  return (tuyaDevice.status || []).some((s) => s && s.code === AWAKE_DP_CODE);
}

/**
 * Record a DP 149 report and return its transition.
 *
 * `edge` is true only when the flag goes to awake from anything other than
 * awake, so a caller can act once per wake-up instead of on every DP message.
 */
function recordAwake(ctx, deviceId, awake) {
  if (!ctx._cameraAwake) ctx._cameraAwake = new Map();
  const map = ctx._cameraAwake;
  const prev = recordedAwake(ctx, deviceId);
  map.set(deviceId, { value: !!awake, at: Date.now() });
  return { prev, edge: !!awake && prev !== true };
}

module.exports = {
  recordedAwake,
  isCameraAwake,
  hasAwakeSignal,
  recordAwake,
};
