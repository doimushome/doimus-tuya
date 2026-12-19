const crypto = require("crypto");

const MOTION_DP_PATTERN = /motion|movement|doorbell|human|person|pir/i;

// ── Tuya's categories ────────────────────────────────────────────────────────
//
// What the plugin makes of each category: the Doimus type a device of that
// category is registered as. A category that is not listed here falls back to
// a switch — or to a camera, when the device exposes a picture DP.
const CATEGORY_TO_DOIMUS_TYPE = {
  dj: "light",
  dsd: "light",
  xdd: "light",
  fwd: "light",
  fwl: "light",
  hxd: "light",
  mbd: "light",
  tyd: "light",
  dc: "outlet",
  dd: "light",
  gyd: "light",
  tyndj: "light",
  sxd: "light",
  tgq: "light",
  tgkg: "light",
  ccjqr: "vacuum", // robot window cleaner — on/mode/direction, registers as a vacuum
  dlq: "switch",
  kg: "switch",
  tdq: "switch",
  qjdcz: "switch",
  sd: "switch",
  szjqr: "switch",
  cz: "outlet",
  pc: "outlet",
  wkcz: "outlet",
  wxkg: "switch",
  cjkg: "switch",
  bzyd: "light",
  // Reversible ACs: heating and cooling, so they register as air conditioners.
  kt: "air_conditioner",
  ktkzq: "air_conditioner",
  qtwk: "switch",
  qn: "water_heater",
  kj: "fan",
  xxj: "switch",
  ckmkzq: "switch",
  cl: "blind",
  clkg: "blind",
  jdcljqr: "blind",
  mc: "blind",
  wk: "water_heater",
  wkf: "water_heater",
  bgl: "water_heater",
  ntq: "water_heater",
  rs: "water_heater",
  znrb: "water_heater",
  ggq: "switch",
  sfkzq: "valve",
  jsq: "humidifier",
  cs: "fan",
  yyj: "fan",
  fs: "fan",
  fsd: "fan",
  ks: "fan",
  fskg: "fan",
  bh: "switch",
  kfj: "switch",
  cwysj: "switch",
  ykq: "switch",
  sp: "camera",
  mobilecam: "camera",
  dghsxq: "camera",
  // Video peephole / doorbell (e.g. "video peephole camera"). Tuya reports it
  // with an empty schema, so it must be recognised by category or it lands as
  // a plain switch — no camera UI, no motion pipeline, no event image.
  ksdjml: "camera",
  ywbj: "sensor",
  mcs: "sensor",
  zd: "sensor",
  rqbj: "sensor",
  jwbj: "sensor",
  sj: "sensor",
  cobj: "sensor",
  cocgq: "sensor",
  co2bj: "sensor",
  co2cgq: "sensor",
  wsdcg: "sensor",
  ldcg: "sensor",
  ldzd: "sensor",
  tx: "sensor",
  hps: "sensor",
  pir: "sensor",
  mh: "sensor",
  pm: "sensor",
  pm25: "sensor",
  dyl: "sensor",
  sf: "sensor",
  cw: "sensor",
  voc: "sensor",
  ylcg: "sensor",
  jqbj: "sensor",
  zndb: "sensor",
  qxj: "weather_station",
  mk: "lock",
  ms: "lock",
  gyms: "lock",
  hotelms: "lock",
  jtmsbh: "lock",
  jtmspro: "lock",
  ms_category: "lock",
  photolock: "lock",
  videolock: "lock",
  sgbj: "sensor",
  sos: "sensor",
  doorbell: "doorbell",
  wxml: "doorbell",
  wxky: "sensor",
  cwwsq: "switch",
  msp: "sensor",
  mal: "sensor",
  hjjcy: "sensor",
  aqcz: "sensor",
  dgnbj: "sensor",
  szjcy: "sensor",
  swtz: "sensor",
  ywcgq: "sensor",
  znsb: "sensor",
  zwjcy: "sensor",
  // IR control hubs — not registered themselves, sub-devices are
  wnykq: "ir_hub",
  hwktwkq: "ir_hub",
  wsdykq: "ir_hub",
  // IR remote sub-devices
  infrared_ac: "air_conditioner",
  infrared_tv: "switch",
  infrared_fan: "fan",
  infrared_stb: "switch",
  infrared_diy: "switch",
  infrared_box: "switch",
  infrared_light: "switch",
  infrared_amplifier: "switch",
  infrared_projector: "switch",
  infrared_waterheater: "water_heater",
  infrared_airpurifier: "air_purifier",
  infrared_humidifier: "humidifier",
  bjz: "sensor",
  ipc: "camera",
};

// The categories the plugin treats as a camera or a doorbell.
const CAMERA_CATEGORIES = Object.keys(CATEGORY_TO_DOIMUS_TYPE).filter(
  (category) =>
    CATEGORY_TO_DOIMUS_TYPE[category] === "camera" ||
    CATEGORY_TO_DOIMUS_TYPE[category] === "doorbell",
);

// Categories Tuya uses for the gateways that Zigbee gear hangs off. `wg2` is
// the common one; the rest cover the other gateway families.
const HUB_CATEGORIES = new Set([
  "wg1",
  "wg2",
  "vhub",
  "zigbee",
  "dgnzk",
  "mal",
  "uhub",
  "gateway",
]);

// IR control hubs — not registered themselves, sub-devices are.
const IR_HUB_CATEGORIES = Object.keys(CATEGORY_TO_DOIMUS_TYPE).filter(
  (category) => CATEGORY_TO_DOIMUS_TYPE[category] === "ir_hub",
);

// ── The camera's datapoints ─────────────────────────────────────────────────
//
// What a camera, peephole or doorbell reports, and what each code carries:
//
//   "picture"  — an image, or a pointer to one
//   "motion"   — a motion event, reported as a non-empty string
//   "doorbell" — a picture that is also the doorbell being rung
//   "video"    — the device can show live video
//
// Everything that has to know a camera's codes reads them from here.
const CAMERA_DP_ROLES = {
  movement_detect_pic: ["picture", "motion", "doorbell", "video"],
  doorbell_pic: ["picture", "doorbell", "video"],
  ipc_human: ["picture", "motion", "doorbell", "video"],
  ipc_motion: ["picture", "motion", "video"],
  initiative_message: ["picture"],
  doorbell_active: ["motion"],
  motion_switch: ["motion"],
  human_detect: ["motion"],
  person_detect: ["motion"],
  movement_detect: ["motion"],
};

const cameraDpCodes = (role) =>
  Object.keys(CAMERA_DP_ROLES).filter((code) =>
    CAMERA_DP_ROLES[code].includes(role),
  );

// Datapoints only a camera / peephole / doorbell emits — each carries, or
// points at, a captured image.
const CAMERA_PICTURE_DPS = cameraDpCodes("picture");
// The motion a camera reports — a non-empty string while there is motion.
const CAMERA_MOTION_DPS = cameraDpCodes("motion");
// The pictures that are also the doorbell being rung.
const CAMERA_DOORBELL_DPS = cameraDpCodes("doorbell");
// The datapoints that mean the device can show live video.
const CAMERA_VIDEO_DPS = cameraDpCodes("video");

// The motion a plain sensor reports — a boolean rather than a camera's string.
const SENSOR_MOTION_DPS = ["pir", "motion_sensor", "motion_detect"];

// DPs that *configure* motion rather than report an event. Once the full DP
// model is merged into a camera's schema (motion_sensitivity, motion_tracking,
// ipc_motion_calibration, …), the broad MOTION_DP_PATTERN would read their
// placeholder values as motion events and zero them on every reset.
const MOTION_CONFIG_DP_PATTERN =
  /(?:^|_)(?:sensitivity|switch|record|tracking|calibration|area|mode|filter|threshold|duration|schedule|enable|state|level|speed|count)(?:$|_)|^basic_motion$/i;

/**
 * True only for a datapoint that can carry a real motion/doorbell event.
 * Known event codes win; everything else has to match the broad pattern
 * without looking like a configuration knob.
 */
function isMotionEventDp(code) {
  if (typeof code !== "string") return false;
  if (
    CAMERA_MOTION_DPS.includes(code) ||
    CAMERA_PICTURE_DPS.includes(code) ||
    SENSOR_MOTION_DPS.includes(code)
  ) return true;
  if (MOTION_CONFIG_DP_PATTERN.test(code)) return false;
  return MOTION_DP_PATTERN.test(code);
}

/**
 * Whether a device is a camera / doorbell / peephole for motion, wake and
 * image-capture purposes.
 *
 * Prefers the category, but falls back to the datapoints: Tuya keeps adding
 * camera categories, and an unmapped one would otherwise register as a plain
 * switch — no motion pipeline, no event image in the app. Both the schema and
 * the live status are checked, because the schema fetch can come back empty
 * (Tuya API hiccups) while the device still reports its picture DPs.
 */
function isCameraDevice(device) {
  if (!device) return false;
  if (CAMERA_CATEGORIES.includes(device.category)) return true;
  return (
    hasCameraPictureDp(device.schema) || hasCameraPictureDp(device.status)
  );
}

function hasCameraPictureDp(list) {
  return (
    Array.isArray(list) &&
    list.some((s) => s && CAMERA_PICTURE_DPS.includes(s.code))
  );
}

// Keys whose values are secrets and must never reach the logs.
const SENSITIVE_KEY = /password|passwd|access_token|refresh_token|token|secret|credential|authorization|auth\b/i;

// Exact key names that are also ordinary words, so a substring match would
// either miss them or hit unrelated keys. These carry the account identity:
// the IoT-project access id, the request signature (replayable together with
// the timestamp and nonce it is computed over), and the login itself.
const SENSITIVE_KEY_EXACT = new Set([
  "client_id",
  "client_secret",
  "sign",
  "nonce",
  "t",
  "username",
  "home_id",
  "home_name",
]);

/**
 * Deep-redact sensitive fields from arbitrary log payloads (headers, bodies,
 * API responses). Returns a structure safe to serialize. Any object key whose
 * name matches SENSITIVE_KEY, or is one of the SENSITIVE_KEY_EXACT names, is
 * replaced with "[REDACTED]".
 *
 * Values JSON cannot serialize (undefined, functions, symbols) are returned
 * unchanged rather than parsed: JSON.stringify() yields undefined for those,
 * and JSON.parse(undefined) throws. Callers pass optional params/body here, so
 * throwing would break the request path — see TuyaOpenAPI._doRequest().
 */
function redactSecrets(value) {
  const json = JSON.stringify(value, (key, val) => {
    if (!key) return val;
    if (SENSITIVE_KEY_EXACT.has(key.toLowerCase())) return "[REDACTED]";
    return SENSITIVE_KEY.test(key) ? "[REDACTED]" : val;
  });
  return json === undefined ? value : JSON.parse(json);
}

function redactUrl(url) {
  if (typeof url !== "string") return url;
  try {
    const u = new URL(url);
    if (u.username) u.username = "[REDACTED]";
    if (u.password) u.password = "[REDACTED]";
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_KEY.test(key)) u.searchParams.set(key, "[REDACTED]");
    }
    return u.toString();
  } catch (_) {
    // Not a parseable URL — mask anything that looks like a credential pair.
    return String(url).replace(
      /(:\/\/)[^/@\s]+@/g,
      "$1[REDACTED]:[REDACTED]@",
    );
  }
}

async function retryWithBackoff(fn, maxRetries = 4, baseDelayMs = 1000, log) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (attempt < maxRetries) {
        const delay = baseDelayMs * Math.pow(2, attempt);
        if (log)
          log(
            "warn",
            `Retry ${attempt + 1}/${maxRetries} after ${delay}ms: ${e.message}`,
          );
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw lastErr;
}

function generateUUID(id) {
  const hash = crypto.createHash("sha256").update(id).digest("hex");
  return [
    hash.substring(0, 8),
    hash.substring(8, 12),
    "5" + hash.substring(12, 15),
    ((parseInt(hash.substring(15, 17), 16) & 0x3f) | 0x80).toString(16) +
      hash.substring(17, 19),
    hash.substring(19, 31),
  ].join("-");
}

function validateConfig(options, log) {
  if (options.deviceOverrides) {
    for (const deviceOverride of options.deviceOverrides) {
      if (!deviceOverride.schema) continue;
      for (const item of deviceOverride.schema) {
        if (typeof item.mapping !== "string") continue;
        try {
          item.mapping = JSON.parse(item.mapping);
        } catch (_) {
          log("error", `Invalid DP mapping JSON for code "${item.code}".`);
          return false;
        }
        if (
          !Array.isArray(item.mapping) ||
          item.mapping.some(
            (entry) => !entry || typeof entry !== "object" || Array.isArray(entry),
          )
        ) {
          log("error", `DP mapping for code "${item.code}" must be an array of objects.`);
          return false;
        }
      }
    }

    const idMap = new Map();
    for (const item of options.deviceOverrides) {
      if (idMap.has(item.id)) {
        idMap.get(item.id).push(item);
      } else {
        idMap.set(item.id, [item]);
      }
    }
    for (const [id, items] of idMap.entries()) {
      if (items.length > 1) {
        log(
          "error",
          `"deviceOverrides" conflict: "id" "${id}" must be unique.`,
        );
        return false;
      }
    }

    for (const deviceOverride of options.deviceOverrides) {
      if (!deviceOverride.schema) continue;
      const codeMap = new Map();
      for (const item of deviceOverride.schema) {
        if (codeMap.has(item.code)) {
          codeMap.get(item.code).push(item);
        } else {
          codeMap.set(item.code, [item]);
        }
      }
      for (const [code, items] of codeMap.entries()) {
        if (items.length > 1) {
          log("error", `"schema" conflict: "code" "${code}" must be unique.`);
          return false;
        }
      }
    }

    const VALID_TYPES = ["Boolean", "Integer", "Enum", "String", "Json", "Raw"];
    for (const deviceOverride of options.deviceOverrides) {
      if (!deviceOverride.schema) continue;
      for (const item of deviceOverride.schema) {
        if (item.type && !VALID_TYPES.includes(item.type)) {
          log(
            "error",
            `Invalid schema type "${item.type}" for code "${item.code}". Valid: ${VALID_TYPES.join(", ")}`,
          );
          return false;
        }
        if (item.property) {
          const p = item.property;
          if (
            p.min !== undefined &&
            p.max !== undefined &&
            Number(p.min) >= Number(p.max)
          ) {
            log(
              "error",
              `Invalid property range for code "${item.code}": min (${p.min}) >= max (${p.max})`,
            );
            return false;
          }
        }
      }
    }
  }
  return true;
}

/**
 * A camera's reachability as the Smart Life app reports it.
 *
 * The OpenAPI carries its own `online` flag for the same camera, but for these
 * P2P devices it is a different system's view: it goes false whenever a
 * low-power camera sleeps — and on the Magic S1 it stayed false for days while
 * the camera was streaming fine — which the app renders as an unreachable
 * device with every control, the privacy toggle included, disabled. The
 * account's app-gateway device list is the view the user compares against, so
 * it wins for cameras. Non-cameras, and cameras the list does not mention,
 * keep the OpenAPI value.
 *
 * A verified Device Sharing (IPC) subscription is a live channel to the camera
 * even when the cloud/OpenAPI reports it offline (battery/low-power cameras
 * sleep as far as the OpenAPI is concerned but still report DPs over Device
 * Sharing), so it counts as reachable when present.
 */
function cameraOnline(device, appOnline, ctx) {
  if (!device) return undefined;
  if (!isCameraDevice(device)) return device.online;
  const known = appOnline && appOnline[device.id];
  if (typeof known === "boolean" && known === true) return true;
  if (
    ctx &&
    ctx._ipcStatusHub &&
    typeof ctx._ipcStatusHub.isDeviceReachableViaIpc === "function" &&
    ctx._ipcStatusHub.isDeviceReachableViaIpc(device.id)
  ) {
    return true;
  }
  return typeof known === "boolean" ? known : device.online;
}

/**
 * The datapoints the cloud shadow is allowed to supply for a camera.
 *
 * For a P2P camera the OpenAPI status list is a skeleton of defaults —
 * measured on the Magic S1: `wireless_electricity:0`, `sd_status:"0"`,
 * `basic_private:false` — while the cloud shadow
 * (`/v2.0/cloud/thing/{id}/shadow/properties`) carries the real values
 * (`100`, `1`, `false`). The shadow is merged over the status list for
 * these codes only: the event-driven codes (motion, doorbell and their
 * image keys) must stay owned by the live push, or a stale shadow value
 * would replay an old event.
 */
const CAMERA_SHADOW_CODES = new Set([
  "basic_private",
  "basic_nightvision",
  "record_switch",
  "sd_status",
  "sd_storge",
  "wireless_electricity",
  "wireless_lowpower",
]);

/**
 * A camera's datapoint list with the cloud shadow folded in.
 *
 * `shadow` maps Tuya device id to the `[{code, value}]` list the cloud
 * shadow returned. Returns the status list untouched when there is no
 * shadow for the device, so a camera whose shadow cannot be read behaves
 * exactly as before.
 */
function cameraStatusWithShadow(device, shadow) {
  const props = shadow && shadow.get(device.id);
  if (!props || !props.length) return device.status;
  const byCode = new Map();
  for (const s of device.status || []) byCode.set(s.code, s.value);
  for (const p of props) {
    if (CAMERA_SHADOW_CODES.has(p.code)) byCode.set(p.code, p.value);
  }
  return [...byCode].map(([code, value]) => ({ code, value }));
}

module.exports = {
  isMotionEventDp,
  CATEGORY_TO_DOIMUS_TYPE,
  HUB_CATEGORIES,
  IR_HUB_CATEGORIES,
  CAMERA_MOTION_DPS,
  CAMERA_DOORBELL_DPS,
  CAMERA_VIDEO_DPS,
  SENSOR_MOTION_DPS,
  isCameraDevice,
  cameraOnline,
  cameraStatusWithShadow,
  retryWithBackoff,
  generateUUID,
  validateConfig,
  redactSecrets,
  redactUrl,
};
