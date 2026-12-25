const { isIRRemoteControl } = require("./TuyaDevice");
const {
  isMotionEventDp,
  isCameraDevice,
  CATEGORY_TO_DOIMUS_TYPE,
  CAMERA_MOTION_DPS,
  CAMERA_DOORBELL_DPS,
  CAMERA_VIDEO_DPS,
  SENSOR_MOTION_DPS,
} = require("./plugin-utils");

// Every datapoint that reports motion: a camera's own and a plain sensor's.
const MOTION_DP_CODES = [...CAMERA_MOTION_DPS, ...SENSOR_MOTION_DPS];

// The motion a plain device (a switch with a sensor, a doorbell) may carry: a
// sensor's own, and the picture DP a camera reports its motion on.
const PLAIN_MOTION_DP_CODES = [...SENSOR_MOTION_DPS, "movement_detect_pic"];

/**
 * The override that applies to a device: its own id (or uuid), then its
 * product, then the catch-all "global" entry. One scan, most specific first.
 */
function findDeviceOverride(device, options) {
  const overrides = (options && options.deviceOverrides) || [];
  let product;
  let global;
  for (const c of overrides) {
    if (c.id === device.id || c.id === device.uuid) return c;
    if (!product && c.id === device.product_id) product = c;
    if (!global && c.id === "global") global = c;
  }
  return product || global;
}

function applySchemaOverride(device, options) {
  const deviceConfig = findDeviceOverride(device, options);
  if (!deviceConfig || !deviceConfig.schema) return;

  for (const override of deviceConfig.schema) {
    const existing = device.schema.find((s) => s.code === override.code);
    if (!existing) continue;

    if (override.hidden) {
      device.schema = device.schema.filter((s) => s.code !== override.code);
      device.status = device.status.filter((s) => s.code !== override.code);
      continue;
    }

    if (override.newCode) {
      const oldCode = override.code;
      existing.code = override.newCode;
      const statusItem = device.status.find((s) => s.code === oldCode);
      if (statusItem) statusItem.code = override.newCode;
    }

    if (override.type) {
      existing.type = override.type;
    }

    if (override.property) {
      existing.property = { ...existing.property, ...override.property };
    }
  }
}

// The DP's own min/max, divided by its scale — the range the handler works in.
function tempRange(schemaProp) {
  const min = schemaProp?.min ?? 0;
  const max = schemaProp?.max ?? 1000;
  const scale = schemaProp?.scale != null ? Math.pow(10, schemaProp.scale) : 1;
  return { tuyaMin: min / scale, tuyaMax: max / scale };
}

function tuyaTempToKelvin(tuyaValue, schemaProp) {
  const { tuyaMin, tuyaMax } = tempRange(schemaProp);
  const t = Math.max(tuyaMin, Math.min(tuyaMax, Number(tuyaValue)));
  const normalized = (t - tuyaMin) / (tuyaMax - tuyaMin);
  return Math.round(2700 + normalized * (6500 - 2700));
}

function kelvinToTuyaTemp(kelvin, schemaProp) {
  const { tuyaMin, tuyaMax } = tempRange(schemaProp);
  const normalized = (kelvin - 2700) / (6500 - 2700);
  return Math.round(
    tuyaMin + Math.max(0, Math.min(1, normalized)) * (tuyaMax - tuyaMin),
  );
}

// Tuya reports the energy DPs in fixed base units — cur_current in mA,
// cur_power in 0.1 W, cur_voltage in 0.1 V. When a model omits a scale (or
// sends 0), reading the raw count verbatim would be off by the base-unit
// factor, so fall back to the exponent those units imply.
const ENERGY_DP_DEFAULT_SCALE = { cur_current: 3, cur_power: 1, cur_voltage: 1 };

function getScale(device, code) {
  const s = device.schema?.find((s) => s.code === code);
  const scale = s?.property?.scale;
  if (scale != null && scale > 0) return Math.pow(10, scale);
  return Math.pow(10, ENERGY_DP_DEFAULT_SCALE[code] ?? 0);
}

// Codes whose handler already accounts for the DP scale (cur_* divide by it,
// soil_ph by a fixed factor, the colour-temp handler reads property.scale itself);
// applying the generic read-scale on top would scale them twice.
const SELF_SCALED_CODES = new Set([
  "cur_current", "cur_power", "cur_voltage", "soil_ph",
  "temp_value", "temp_value_v2",
]);

// Codes the vendor DP database misdeclares a scale for: the firmware reports
// plain units whatever the spec's scale property says. Measured on the ksdjml
// peephole — its spec ships wireless_electricity with scale=1, yet the raw
// count read as 65% in Smart Life on 2026-10-05 and drained 65→58 over a day,
// so the spec-driven ÷10 displayed 5.9% for a ~58% battery. The generic
// read-scale exists to round-trip counts our own write path stores; battery
// DPs are read-only, so no such round-trip exists to honour.
const PLAIN_UNIT_CODES = new Set(["wireless_electricity"]);

// ── Mask / signed sub-field extraction (tuya-local's `mask` handling) ──
// A mask picks one field out of an integer or raw DP: bits outside the mask are
// dropped and the result is shifted down by the mask's lowest set bit. The bit
// width of the mask decides the two's-complement range when the field is signed.
function toSigned(value, bits) {
  return value & (1 << (bits - 1)) ? value - (1 << bits) : value;
}

function maskConfig(entry, entries) {
  const prop = entry?.property;
  if (prop && prop.mask != null) return { mask: prop.mask, signed: prop.mask_signed || prop.signed };
  // The mask may instead be carried by a mapping entry rather than the DP property.
  const carrier = (entries || entry?.mapping || []).find((e) => e && e.mask != null);
  if (carrier) return { mask: carrier.mask, signed: carrier.mask_signed || carrier.signed };
  return null;
}

function applyMaskAndSigned(entry, value, entries) {
  const config = maskConfig(entry, entries);
  const mask = config && typeof config.mask === "string" ? parseInt(config.mask, 16) : Number(config?.mask);
  if (!Number.isFinite(mask) || mask <= 0 || typeof value !== "number") return value;
  let result = (value & mask) / (mask & -mask);
  if (config.signed) {
    let bits = 0;
    for (let m = mask; m; m &= m - 1) bits++;
    result = toSigned(result, bits);
  }
  return result;
}

// Named flag definitions for a Bitmap DP: the model's `bits` list (bit index =
// position), or tuya-local-style mapping entries whose dps_val is a bit mask.
function bitDefinitions(entry) {
  if (Array.isArray(entry?.bits) && entry.bits.length) return entry.bits;
  return (entry?.mapping || [])
    .filter((m) => m && m.value !== undefined && m.dps_val != null && /^\d+$/.test(String(m.dps_val)))
    .map((m) => ({ mask: Number(m.dps_val), name: String(m.value) }));
}

function decodeBitmapFlags(entry, value) {
  const n = Number(value);
  return bitDefinitions(entry)
    .filter((b) => (n & b.mask) !== 0)
    .map((b) => b.name);
}

// ── DP value-mapping engine ──
// tuya-local expresses a per-DP translation as a `mapping:` list: dps_val<->value
// pairs. The same entries drive both directions here — reading a device dp into
// state, and turning a commanded state value back into a dp value — because that
// is how the reference applies them (_map_from_dps / get_values_to_set).
// Entries come from user schema overrides or from the DP model's enum metadata; a
// code with no entries is read and written verbatim, exactly as before.
function schemaOverrideEntry(device, code, options) {
  const cfg = findDeviceOverride(device, options);
  if (!cfg || !Array.isArray(cfg.schema)) return undefined;
  return cfg.schema.find((o) => o.code === code);
}

function mappingEntriesFor(device, code, options) {
  const override = schemaOverrideEntry(device, code, options);
  if (override && Array.isArray(override.mapping)) return override.mapping;
  // A bespoke handler already encodes this code's semantics, so a model-derived
  // mapping is only trusted where the handler table has nothing to say.
  if (STATUS_CODE_MAP[code]) return [];
  const entry = device.schema?.find((s) => s.code === code);
  return Array.isArray(entry?.mapping) ? entry.mapping : [];
}

function statusValueOf(device, code) {
  const item = (device.status || []).find((s) => s && s.code === code);
  return item?.value;
}

function schemaRange(device, code) {
  const property = device.schema?.find((s) => s.code === code)?.property || {};
  const min = Number(property.min);
  const max = Number(property.max);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return null;
  return { min, max };
}

function reflectValue(device, code, value) {
  const range = schemaRange(device, code);
  const numeric = Number(value);
  if (range && Number.isFinite(numeric)) return range.min + range.max - numeric;
  if (typeof value === "boolean") return !value;
  return undefined;
}

function specialMappingRead(device, code, entry, value) {
  if (!entry) return undefined;
  if (entry.value_redirect || entry.value_mirror) {
    const source = statusValueOf(device, entry.value_redirect || entry.value_mirror);
    return source === undefined ? value : source;
  }
  if (entry.constraint && Array.isArray(entry.conditions)) {
    const current = statusValueOf(device, entry.constraint);
    const condition = entry.conditions.find((c) => c && String(c.dps_val) === String(current));
    return condition?.value !== undefined ? condition.value : value;
  }
  if (entry.invert) return reflectValue(device, code, value);
  return undefined;
}

function specialMappingWrite(device, code, entry, value) {
  if (!entry) return undefined;
  if (entry.constraint && Array.isArray(entry.conditions)) {
    const condition = entry.conditions.find((c) => c && String(c.value) === String(value));
    return condition?.dps_val !== undefined ? condition.dps_val : value;
  }
  if (entry.invert) return reflectValue(device, code, value);
  return undefined;
}

function mappingMatchesDps(entry, dpType, value) {
  if (entry.dps_val === undefined || entry.dps_val === null) return false;
  if (dpType === "Bitmap") {
    const v = Number(value);
    const m = Number(entry.dps_val);
    return !Number.isNaN(v) && !Number.isNaN(m) && (v & m) !== 0;
  }
  return String(entry.dps_val) === String(value);
}

function applyMappingFromDps(device, code, value, options) {
  const entries = mappingEntriesFor(device, code, options);
  if (entries.length === 0) return value;
  for (const candidate of entries) {
    const special = specialMappingRead(device, code, candidate, value);
    if (special !== undefined) return special;
  }
  const entry = device.schema?.find((s) => s.code === code);

  let map = null;
  let fallback = null;
  for (const m of entries) {
    if (m.dps_val === undefined || m.dps_val === null) { fallback = m; continue; }
    if (mappingMatchesDps(m, entry?.type, value)) { map = m; break; }
  }
  map = map || fallback;
  if (!map) return value;

  let result = map.value !== undefined ? map.value : value;
  return result;
}

function mapStateToDps(device, code, value, options) {
  const entries = mappingEntriesFor(device, code, options);
  if (entries.length === 0) return value;
  for (const candidate of entries) {
    const special = specialMappingWrite(device, code, candidate, value);
    if (special !== undefined) return special;
  }

  let map = null;
  let nearest = null;
  let distance = Infinity;
  let fallback = null;
  for (const m of entries) {
    if (m.value === undefined) { if (m.dps_val === undefined) fallback = m; continue; }
    if (String(m.value) === String(value)) { map = m; break; }
    if (typeof m.value === "number" && typeof value === "number") {
      const d = Math.abs(m.value - value);
      if (d < distance) { distance = d; nearest = m; }
    }
  }
  map = map || nearest || fallback;
  if (!map) return value;

  const result = map.dps_val !== undefined ? map.dps_val : value;
  return result;
}

// ── base64 raw-meter DP (phase_a-style) ──
// Some meters publish a phase's readings as one base64 blob rather than
// separate cur_* DPs. The layout is the reference's (LocalTuya sensor.decode_base64):
// big-endian 16-bit words at fixed offsets, divided down to volts / amps / kW.
const BASE64_METER_CODE = /^phase_[abc]$/i;

function isBase64Meter(data) {
  return (
    typeof data === "string" &&
    data.length >= 12 &&
    data.length % 2 === 0 &&
    data.endsWith("=")
  );
}

function decodeBase64Meter(data) {
  const buf = Buffer.from(data, "base64");
  if (buf.length < 8) return null;
  return {
    voltage: (buf[1] | (buf[0] << 8)) / 10,
    current: (buf[4] | (buf[3] << 8)) / 1000,
    power: (buf[7] | (buf[6] << 8)) / 1000,
  };
}

const toBool = (v) => v === true || v === 1 || v === "true" || v === "1";
const toNum = (v) => Number(v);

// A camera reports SD state as 1..5; other devices send a word already.
const SD_STATUS_LABELS = {
  1: "normal",
  2: "error",
  3: "full",
  4: "formatting",
  5: "missing",
};

// Whether the device declares the lifetime register `ele` (rather than only the
// incremental `add_ele`). Both the DP model and the account-list status
// enumerate every code the device has, so either is proof. `ele` is only ever
// read through the cloud poll (it is absent from the status endpoint), so a
// partial status update carries `add_ele` on its own — and letting that stand in
// for the total emits a few counts as the meter reading, which the hub then
// reads as a counter reset.
const hasLifetimeRegister = (device) =>
  (device?.schema || []).some((s) => s.code === "ele") ||
  (device?.status || []).some((s) => s.code === "ele");

// ── Status DP handlers ─────────────────────────────────────────────────────
// A status DP code feeds the doimus state. A handler is
// `(state, value, device)`, and almost all of them do one thing: convert the
// raw value and write it to one field. Those are described by a "kind" — a
// conversion, and the field the result lands in.
//
// A kind that needs more than the value takes the device (its schema, the DP's
// own scale) or the DP's own code.
const simple = (convert) => (_code, field) => (s, v) => {
  s[field] = convert(v);
};

const HANDLER_KINDS = {
  // ── plain conversions ──
  bool: simple(toBool),
  num: simple(toNum),
  numDiv10: simple((v) => toNum(v) / 10),
  str: simple((v) => String(v)),
  sdStatus: simple((v) => SD_STATUS_LABELS[Number(v)] || String(v)),
  // A boolean the device spells as a word instead of a boolean: "1", "locked",
  // "open".
  boolWord: (_code, field, word) => (s, v) => {
    s[field] = v === word || toBool(v);
  },
  // A boolean the device reports as a boolean or as an alarm word: "alarm",
  // "low", "leak", "presence", "sos".
  boolWords: (_code, field, ...words) => (s, v) => {
    s[field] = toBool(v) || words.includes(v);
  },
  // The basic night-vision DP reports "1" for off.
  boolNotOne: simple((v) => String(v) !== "1" && v !== false),
  // A picture DP is a non-empty string while there is one.
  boolPic: simple((v) => typeof v === "string" && v.length > 0),
  // A motion DP reports "pir" or 1.
  motion: simple((v) => v === true || v === "pir" || v === 1),
  // Only set the field when the device has not reported one yet.
  boolFallback: (_code, field) => (s, v) => {
    if (s[field] === undefined) s[field] = toBool(v);
  },
  numFallback: (_code, field) => (s, v) => {
    if (s[field] === undefined) s[field] = toNum(v);
  },
  // The lifetime register `ele` on a Tuya meter (ATORCH GR2PWS, dp 123, scale 3)
  // is what Smart Life shows as "total ele"; `add_ele` beside it is the
  // incremental counter (dp 17, scale 2, a few counts). A zero ele — the
  // placeholder a device carries before it has metered anything — is ignored
  // rather than published.
  numPositive: (_code, field) => (s, v) => {
    const n = toNum(v);
    if (n > 0) s[field] = n;
  },
  // ── the ones that need more than the raw value ──
  // Brightness arrives as a 0..1000 integer; the state carries the percentage
  // and the raw value.
  brightness: (_code, field) => (s, v) => {
    s[field] = Math.min(100, Math.max(0, Math.round((toNum(v) / 1000) * 100)));
    s._brightValue = toNum(v);
  },
  // A colour DP carries hue, saturation and value together.
  colour: (_code, _field) => (s, v) => {
    if (typeof v === "object" && v !== null) {
      if (v.hue !== undefined) s.hue = toNum(v.hue);
      if (v.saturation !== undefined) s.saturation = toNum(v.saturation);
      if (v.value !== undefined) s.brightness = Math.min(100, Math.max(0, Math.round((toNum(v.value) / 1000) * 100)));
      s._colourData = v;
    }
  },
  // The colour-temperature DP's own property carries the range the value is
  // measured against.
  colorTemp: (code, field) => (s, v, d) => {
    const ts = d.schema?.find((x) => x.code === code);
    s[field] = tuyaTempToKelvin(v, ts?.property);
  },
  // `sd_storge` is "total|used|free" in bytes.
  sdStorage: (_code, field) => (s, v) => {
    const [total, used] = String(v).split("|").map(Number);
    if (Number.isFinite(total) && total > 0 && Number.isFinite(used)) {
      s[field] = Math.round((used / total) * 100);
    }
  },
  // A camera reports motion as a non-empty string, and only a camera.
  cameraMotion: (_code, field) => (s, v, d) => {
    if (isCameraDevice(d) && typeof v === "string" && v.length > 0) s[field] = true;
  },
  // The heating mode arrives as a name or as a number.
  heatingMode: (_code, field) => (s, v) => {
    s[field] = String(v);
    if (typeof v === "number" && Number.isFinite(v)) {
      s.heating_mode = toNum(v);
    } else if (typeof v === "string") {
      const n = toNum(v);
      if (!isNaN(n) && v.trim() !== "") { s.heating_mode = n; }
      else { const m = { auto: 3, heat: 1, hot: 1, warm: 1, cool: 2, cold: 2, off: 0 }[v.toLowerCase()]; if (m !== undefined) s.heating_mode = m; }
    }
  },
  heatingModeNum: (_code, field) => (s, v) => {
    s[field] = String(v);
    if (typeof v === "number" && Number.isFinite(v)) s.heating_mode = toNum(v);
  },
  heatingState: (_code, field) => (s, v) => {
    s[field] = toBool(v) ? 1 : 0;
    s.heating = toBool(v);
  },
  coolingState: (_code, field) => (s, v) => {
    s[field] = toBool(v) ? 2 : 0;
    s.cooling = toBool(v);
  },
  // `add_ele` is the incremental counter; only a device without the lifetime
  // register has it as its energy reading.
  energy: (_code, field) => (s, v, d) => {
    if (!hasLifetimeRegister(d)) s[field] = toNum(v);
  },
  // Tuya reports the energy DPs in fixed base units — the DP's own scale
  // property says by how much.
  scaled: (code, field) => (s, v, d) => {
    s[field] = toNum(v) / getScale(d, code);
  },
};

// ── Status code table ──────────────────────────────────────────────────────
// The status DP code, the state field it feeds and the kind that converts the
// raw value. Codes that share a field and a kind are listed together, so one
// row covers all of them. A `null` field means the kind writes its own.
const STATUS_CODES = {
  // ── switches & power ──
  "switch_hvac switch_go": ["on", "bool"],
  power: ["on", "boolWord", "1"],
  // ── brightness & color ──
  "bright_value bright_value_v2 bright_value_1": ["brightness", "brightness"],
  temp_value: ["color_temp", "colorTemp"],
  temp_value_v2: ["color_temp", "colorTemp"],
  "colour_data colour_data_v2": [null, "colour"],
  // ── scene & music ──
  "scene_data scene_data_v2 music_data": ["scene", "str"],
  // ── fan ──
  "fan_speed fan_speed_percent wind_speed": ["rotation_speed", "num"],
  // ── locks ──
  "lock_state lock_sta lock_motor_state": ["locked", "boolWord", "locked"],
  // ── doorbell & contact ──
  "doorbell_state doorcontact": ["doorbell", "bool"],
  "contact_state doorcontact_state": ["contact", "boolWord", "open"],
  // ── temperature ──
  "va_temperature temp_current temperature": ["temperature", "num"],
  "temp_set target_temp": ["target_temp", "num"],
  // ── humidity ──
  "va_humidity humidity humidity_value": ["humidity", "num"],
  // ── motion ──
  [SENSOR_MOTION_DPS.join(" ")]: ["motion", "motion"],
  // ── smoke & gas ──
  "smoke_sensor smoke_sensor_status": ["smoke", "boolWords", "alarm"],
  "gas_sensor co_gas_sensor": ["gas", "boolWords", "alarm"],
  // ── battery ──
  "battery_percentage battery_state va_battery wireless_electricity battery_value": ["battery", "num"],
  "battery_low low_battery battery_alarm": ["battery_low", "boolWords", "low", "alarm"],
  // ── camera SD card ──
  "sd_storge sd_storage": ["sd_used_percent", "sdStorage"],
  // ── leak ──
  "water_sensor water_leak flood ws leak": ["leak", "boolWords", "alarm", "leak"],
  // ── occupancy ──
  "presence_state occupancy human": ["occupancy", "boolWords", "presence", "occupied", "human"],
  // ── outlet ──
  "load_status outlet_in_use usb_state": ["outlet_in_use", "bool"],
  // ── camera / doorbell motion DPs ──
  [CAMERA_MOTION_DPS.join(" ")]: ["motion", "cameraMotion"],
  // ── doorbell pic ──
  doorbell_pic: ["doorbell", "boolPic"],
  // ── tamper & sos ──
  "tamper tamper_state tamper_alarm sos sos_state": ["tamper", "boolWords", "alarm", "tamper", "sos"],
  // ── position ──
  "percent_control position": ["position", "num"],
  // ── control ──
  "control_back control": ["control", "str"],
  // ── hvac mode / heating ──
  "work_state mode": ["mode", "heatingMode"],
  "work_mode hvac_mode": ["mode", "heatingModeNum"],
  "heat_state heater": ["heating_state", "heatingState"],
  "cool_state cooler": ["heating_state", "coolingState"],
  // ── child lock ──
  child_lock: ["child_lock", "bool"],
  // ── light (fallback on) ──
  light: ["on", "boolFallback"],
  // ── direction ──
  "direction remote_control direction_control": ["control", "str"],
  // ── robot window cleaner (ccjqr) ──
  // `fault` is deliberately absent: a Bitmap schema already decodes it into
  // named flags in the generic path below.
  spray_mode: ["spray_mode", "str"],
  // ── robot / cleaning state ──
  "status clean_state robot_state": ["mode", "str"],
  // ── suction ──
  "suction suction_power": ["rotation_speed", "numFallback"],
  // ── power monitoring ──
  cur_current: ["current", "scaled"],
  cur_power: ["power", "scaled"],
  cur_voltage: ["voltage", "scaled"],
  "meter_power total_forward_energy add_ele": ["energy", "energy"],
  // `ele` is a meter's lifetime kWh register (Smart Life's "total ele"); it wins
  // over the incremental add_ele above.
  ele: ["energy", "numPositive"],
  // ── swing ──
  "swing swing_switch oscillate": ["swing", "bool"],
  // ── position (read-only) ──
  "percent_state current_position": ["current_position", "num"],
  // ── countdown ──
  "countdown count_down countdown_1": ["countdown", "num"],
  // ── air quality ──
  "pm25 pm25_value": ["pm25", "num"],
  "co2 co2_value": ["co2", "num"],
  "tvoc tvoc_value voc_value": ["tvoc", "num"],
  "ch2o ch2o_value hcho hcho_value formaldehyde": ["formaldehyde", "num"],
  "air_quality air_quality_index": ["air_quality", "str"],
  "aqi aqi_value": ["aqi", "num"],
  // ── environment ──
  "uv_index uv uv_current": ["uv_index", "num"],
  "lux illuminance illuminance_value": ["illuminance", "num"],
  "noise noise_value decibel sound_intensity": ["noise", "num"],
  "pressure barometric_pressure atm_pressure": ["pressure", "num"],
  // ── calibration & sensitivity ──
  calibration: ["calibration", "bool"],
  "sensitivity sensitivity_set": ["sensitivity", "str"],
  "keep_time keep_time_set": ["keep_time", "num"],
  // ── eco & frost ──
  "eco eco_mode energy_saving": ["eco_mode", "bool"],
  "frost_protection anti_freeze": ["frost_protection", "bool"],
  // ── floor & outdoor temp ──
  "floor_temp floor_temperature floor_temp_current": ["floor_temp", "num"],
  "outdoor_temp outdoor_temperature outer_temp": ["outdoor_temp", "num"],
  // ── particulate ──
  "pm1 pm1_value": ["pm1", "num"],
  "pm10 pm10_value": ["pm10", "num"],
  // ── wind ──
  "windspeed windspeed_avg": ["windspeed", "num"],
  "wind_direct wind_direction": ["wind_direction", "str"],
  // ── rain ──
  "rain_24h rain_rate rainfall rain_value": ["rainfall", "num"],
  // ── soil ──
  "soil_humidity soil_humidity_value": ["soil_moisture", "num"],
  "soil_ec soil_ec_value": ["soil_ec", "num"],
  "soil_ph soil_ph_value": ["soil_ph", "numDiv10"],
  "soil_temperature soil_temp": ["soil_temperature", "num"],
  // ── anion ──
  "anion anion_switch ionizer": ["anion", "bool"],
  // ── night vision ──
  "night_vision infrared_led night_mode": ["night_vision", "bool"],
  basic_nightvision: ["night_vision", "boolNotOne"],
  // ── floodlight ──
  "floodlight floodlight_switch floodlight_state": ["floodlight", "bool"],
  // ── siren ──
  "siren_state siren_switch alarm_state": ["siren", "bool"],
  // ── recording ──
  "record_state recording_switch ipc_record record_switch": ["recording", "bool"],
  // ── sd card ──
  "sd_status sd_card storage sd_state": ["sd_status", "sdStatus"],
  // ── privacy ──
  "basic_private basics_private privacy_mode": ["privacy_mode", "bool"],
  // ── ptz ──
  "ptz_control cruise pid_cruise": ["ptz", "str"],
  // ── talkback ──
  "talk_switch audio_switch audio_talk": ["talkback", "bool"],
  // ── IR AC ──
  temp: ["target_temp", "num"],
  wind: ["rotation_speed", "num"],
};

// Lookup table: status DP code → handler(state, value, device).
const STATUS_CODE_MAP = {};
for (const [codes, spec] of Object.entries(STATUS_CODES)) {
  const [field, kind, ...args] = spec;
  for (const code of codes.split(" ")) {
    STATUS_CODE_MAP[code] = HANDLER_KINDS[kind](code, field, ...args);
  }
}

function mapTuyaStatusToDoimusState(device, statusList, options) {
  const state = {};
  const schemaDeviceConfig = findDeviceOverride(device, options);

  for (const s of statusList || []) {
    let code = s.code;
    let value = s.value;

    if (schemaDeviceConfig && schemaDeviceConfig.schema) {
      const schemaOverride = schemaDeviceConfig.schema.find(
        (o) => o.code === code,
      );
      if (schemaOverride) {
        if (schemaOverride.hidden) continue;
        if (schemaOverride.newCode) code = schemaOverride.newCode;
        if (schemaOverride.onGet && typeof schemaOverride.onGet === 'string') {
          try {
            const safeGetters = {
              "device.status": () => device.status,
              "device.value": () => device.value,
              "Number(value)": () => Number(value),
              "String(value)": () => String(value),
              "Boolean(value)": () => Boolean(value),
            };
            if (schemaOverride.onGet in safeGetters) {
              value = safeGetters[schemaOverride.onGet]();
            }
          } catch (_) { /* onGet expression error — skip */ }
        }
      }
    }

    // ── switch / switch_led / switch_N (with relay_status override) ──
    // switch_led is the light on/off DP the command builder writes
    // (buildDeviceCommands "on" fallback); without this branch it fell
    // through every handler and the light read as off no matter what.
    if (
      code === "switch" ||
      code === "switch_led" ||
      (code != null &&
        code.startsWith("switch_") &&
        !isNaN(Number(code.slice(7))))
    ) {
      // Defer to relay_status if present — it reflects physical relay state,
      // while switch_N is a desired-state cached by Tuya Cloud that may be
      // stale when the device is offline.
      if (state._relayOverride === undefined) {
        state.on = toBool(value);
      }
      continue;
    }
    if (code === "relay_status") {
      // relay_status is authoritative: "power_on" → on=true, "power_off" → on=false.
      // Override any switch_1-derived value and mark the override so switch_1
      // (which may appear later in the status list) doesn't overwrite it.
      state.on = value === "power_on" || toBool(value);
      state._relayOverride = true;
      continue;
    }
    // ── switch_fan / fan_switch (fallback on) ──
    if (code === "switch_fan" || code === "fan_switch") {
      if (state.on === undefined) state.on = value === true || value === 1;
      continue;
    }

    // ── base64 raw-meter DP: decode the phase blob into V / A / W ──
    if (BASE64_METER_CODE.test(code) && isBase64Meter(value)) {
      const decoded = decodeBase64Meter(value);
      if (decoded) {
        // First phase owns the line voltage; subsequent phases add their load.
        if (state.voltage === undefined) state.voltage = decoded.voltage;
        state.current = (state.current || 0) + decoded.current;
        state.power = (state.power || 0) + decoded.power;
      }
      continue;
    }

    const schemaEntry = device.schema?.find((s) => s.code === code);

    // ── mapping engine (read direction) ──
    const mapping = mappingEntriesFor(device, code, options);

    // ── mask / signed sub-field before any mapping (property or mapping mask) ──
    value = applyMaskAndSigned(schemaEntry, value, mapping);

    if (mapping.length) value = applyMappingFromDps(device, code, value, options);

    // ── generic scale: the write path stores counts, so read them back in the
    // human unit it accepted — unless the handler applies its own scale, or the
    // code's real unit is plain regardless of the database's scale claim. ──
    if (
      typeof value === "number" &&
      !SELF_SCALED_CODES.has(code) &&
      !PLAIN_UNIT_CODES.has(code)
    ) {
      value = value / getScale(device, code);
    }

    // ── data-driven dispatch via lookup table ──
    const handler = STATUS_CODE_MAP[code];
    if (handler) {
      handler(state, value, device);
      continue;
    }

    // ── bitmap: surface the set bits as named flags, not one opaque integer ──
    if (schemaEntry?.type === "Bitmap") {
      state[code] = decodeBitmapFlags(schemaEntry, value);
      continue;
    }

    // ── a mapped code with no bespoke handler still surfaces its value ──
    if (mapping.length) {
      state[code] = value;
      continue;
    }

    // ── generic motion fallback ──
    if (
      isMotionEventDp(code) &&
      (typeof value === "string" ? value.length > 0 : !!value)
    ) {
      state.motion = true;
    }
  }

  if (device.online !== undefined) {
    state.online = device.online;
  }

  // ── Offline guard: a device that is offline cannot have active motion. ──
  // When device.online is false, force-reset motion/doorbell immediately
  // without consulting device.status (which retains stale values).
  if (state.online === false) {
    state.motion = false;
    state.doorbell = false;
  }

  // ── Camera / doorbell: auto-reset motion from device.status (full state) ──
  // Known motion/doorbell DPs only appear when a motion event is active.
  // When motion ends, those DPs disappear. We check device.status (the full
  // maintained array) rather than statusList (which may be a partial MQTT
  // update) to reliably detect the absence of motion.
  if (
    isCameraDevice(device) &&
    state.motion === undefined
  ) {
    const fullStatus = device.status || [];
    const hasMotionDP = fullStatus.some(
      (s) =>
        MOTION_DP_CODES.includes(s.code) &&
        (typeof s.value === "string" ? s.value.length > 0 : !!s.value),
    );
    // Generic fallback: iterate all status items, but only count real event
    // DPs — a model can carry many motion-* configuration codes.
    const hasMotionPattern =
      hasMotionDP ||
      fullStatus.some(
        (s) =>
          isMotionEventDp(s.code) &&
          (typeof s.value === "string" ? s.value.length > 0 : !!s.value),
      );
    state.motion = hasMotionPattern;
  }

  // Strip internal keys (prefixed with _) before returning.
  // These are used internally for deduplication and must not leak to Doimus.
  for (const key of Object.keys(state)) {
    if (key.startsWith("_")) delete state[key];
  }

  return state;
}

// Base capabilities applied unconditionally per Doimus type.
const CAPABILITY_BASE = {
  light: ["on"],
  fan: ["on"],
  blind: ["on"],
  lock: ["on"],
  thermostat: ["on"],
  air_conditioner: ["on"],
  sensor: [],
  outlet: ["on"],
  switch: ["on"],
  camera: ["p2p_start", "p2p_stop", "video"],
  doorbell: ["doorbell", "p2p_start", "p2p_stop"],
};

// A controllable capability needs a writable datapoint behind it. The
// fallback schema marks every DP it derives from a device's last-reported
// status as read-only ("ro") — those can be mapped for display but never
// commanded, so they must not surface as toggles. (The command builder
// applies the same rule to the "on" DP.) Entries without a mode — specs
// responses always carry one — count as writable.
const isWritableDp = (c) => c.mode !== "ro";

// Does the device expose any of these datapoints?
const hasAnyCode = (schema, codes) =>
  schema.some((c) => codes.includes(c.code));

// Conditional capabilities per Doimus type. Each entry: { caps, test }.
// `caps` is a string or array of capability names; `test(schema)` returns
// whether the capability applies. Evaluated in order.
const CAPABILITY_MATRIX = {
  light: [
    { caps: "brightness", test: (s) => s.some((c) => c.code && c.code.startsWith("bright")) },
    { caps: "color_temp", test: (s) => s.some((c) => c.code && c.code.startsWith("temp_value")) },
    { caps: ["hue", "saturation", "brightness"], test: (s) => s.some((c) => c.code && c.code.startsWith("colour_data")) },
    { caps: "scene", test: (s) => s.some((c) => c.code === "scene_data" || c.code === "scene_data_v2" || c.code === "music_data") },
  ],
  fan: [
    { caps: "rotation_speed", test: (s) => s.some((c) => (c.code && c.code.startsWith("fan_speed")) || (c.code && c.code.startsWith("wind_speed")) || c.code === "suction" || c.code === "suction_power") },
    { caps: "swing", test: (s) => s.some((c) => c.code === "swing" || c.code === "swing_switch" || c.code === "oscillate") },
    { caps: "anion", test: (s) => s.some((c) => c.code === "anion" || c.code === "anion_switch" || c.code === "ionizer") },
  ],
  blind: [
    { caps: "position", test: (s) => s.some((c) => (c.code && c.code.startsWith("percent") && c.code !== "percent_state") || c.code === "position") },
    { caps: "control", test: (s) => s.some((c) => c.code === "control" || c.code === "control_back") },
  ],
  lock: [
    { caps: "locked", test: (s) => s.some((c) => c.code && c.code.startsWith("lock")) },
    { caps: "battery", test: (s) => s.some((c) => (c.code && c.code.startsWith("battery")) || c.code === "va_battery") },
    { caps: "battery_low", test: (s) => s.some((c) => c.code === "battery_low" || c.code === "low_battery" || c.code === "battery_alarm") },
    { caps: "contact", test: (s) => s.some((c) => c.code === "contact_state" || c.code === "doorcontact_state") },
    { caps: "tamper", test: (s) => s.some((c) => c.code === "tamper" || c.code === "tamper_state" || c.code === "tamper_alarm") },
  ],
  thermostat: [
    { caps: "target_temp", test: (s) => s.some((c) => (c.code && c.code.startsWith("temp_set")) || c.code === "target_temp") },
    { caps: "temperature", test: (s) => s.some((c) => (c.code && c.code.startsWith("temp_current")) || c.code === "temperature" || c.code === "va_temperature") },
    { caps: "heating_mode", test: (s) => s.some((c) => c.code === "mode" || c.code === "work_mode" || c.code === "hvac_mode" || c.code === "switch_hvac") },
    { caps: "heating_state", test: (s) => s.some((c) => c.code === "heat_state" || c.code === "heater" || c.code === "cool_state" || c.code === "cooler" || c.code === "work_state") },
    { caps: "humidity", test: (s) => s.some((c) => (c.code && c.code.startsWith("va_humidity")) || c.code === "humidity" || c.code === "humidity_value" || c.code === "humidity_current") },
    { caps: "eco_mode", test: (s) => s.some((c) => c.code === "eco" || c.code === "eco_mode" || c.code === "energy_saving") },
    { caps: "frost_protection", test: (s) => s.some((c) => c.code === "frost_protection" || c.code === "anti_freeze") },
  ],
  sensor: [
    { caps: "temperature", test: (s) => s.some((c) => (c.code && c.code.startsWith("va_temperature")) || c.code === "temperature" || c.code === "temp_current") },
    { caps: "humidity", test: (s) => s.some((c) => (c.code && c.code.startsWith("va_humidity")) || c.code === "humidity" || c.code === "humidity_value") },
    { caps: "motion", test: (s) => s.some((c) => c.code === "pir" || c.code === "motion_sensor") },
    { caps: "contact", test: (s) => s.some((c) => c.code === "contact_state" || c.code === "doorcontact_state") },
    { caps: "battery", test: (s) => s.some((c) => (c.code && c.code.startsWith("battery")) || c.code === "va_battery") },
    { caps: "smoke", test: (s) => s.some((c) => c.code && c.code.startsWith("smoke")) },
    { caps: "gas", test: (s) => s.some((c) => (c.code && c.code.startsWith("gas")) || c.code === "co_gas_sensor") },
    { caps: "leak", test: (s) => s.some((c) => c.code === "water_sensor" || c.code === "water_leak" || c.code === "flood" || c.code === "ws" || c.code === "leak") },
    { caps: "occupancy", test: (s) => s.some((c) => c.code === "presence_state" || c.code === "occupancy" || c.code === "human") },
    { caps: "battery_low", test: (s) => s.some((c) => c.code === "battery_low" || c.code === "low_battery" || c.code === "battery_alarm") },
    { caps: "tamper", test: (s) => s.some((c) => c.code === "tamper" || c.code === "tamper_state" || c.code === "tamper_alarm" || c.code === "sos" || c.code === "sos_state") },
    { caps: "current", test: (s) => s.some((c) => c.code === "cur_current") },
    { caps: "power", test: (s) => s.some((c) => c.code === "cur_power") },
    { caps: "voltage", test: (s) => s.some((c) => c.code === "cur_voltage") },
    { caps: "energy", test: (s) => s.some((c) => (c.code && c.code.startsWith("cur_")) || c.code === "electricity" || c.code === "meter_power" || c.code === "total_forward_energy" || c.code === "add_ele" || c.code === "ele") },
    { caps: "pm25", test: (s) => s.some((c) => c.code === "pm25" || c.code === "pm25_value") },
    { caps: "co2", test: (s) => s.some((c) => c.code === "co2" || c.code === "co2_value") },
    { caps: "tvoc", test: (s) => s.some((c) => c.code && (c.code.startsWith("tvoc") || c.code.startsWith("voc"))) },
    { caps: "formaldehyde", test: (s) => s.some((c) => c.code === "ch2o" || c.code === "ch2o_value" || c.code === "hcho" || c.code === "formaldehyde") },
    { caps: "air_quality", test: (s) => s.some((c) => c.code === "air_quality" || c.code === "air_quality_index") },
    { caps: "uv_index", test: (s) => s.some((c) => c.code === "uv_index" || c.code === "uv") },
    { caps: "illuminance", test: (s) => s.some((c) => c.code === "lux" || (c.code && c.code.startsWith("illuminance"))) },
    { caps: "noise", test: (s) => s.some((c) => c.code === "noise" || c.code === "decibel" || c.code === "sound_intensity") },
    { caps: "pressure", test: (s) => s.some((c) => c.code === "pressure" || c.code === "barometric_pressure" || c.code === "atm_pressure") },
    { caps: "pm1", test: (s) => s.some((c) => c.code === "pm1" || c.code === "pm1_value") },
    { caps: "pm10", test: (s) => s.some((c) => c.code === "pm10" || c.code === "pm10_value") },
    { caps: "windspeed", test: (s) => s.some((c) => c.code === "windspeed" || c.code === "windspeed_avg" || c.code === "wind_level") },
    { caps: "wind_direction", test: (s) => s.some((c) => c.code === "wind_direct" || c.code === "wind_direction") },
    { caps: "rainfall", test: (s) => s.some((c) => c.code === "rain_24h" || c.code === "rain_rate" || c.code === "rainfall") },
    { caps: "soil_moisture", test: (s) => s.some((c) => c.code === "soil_humidity" || c.code === "soil_humidity_value") },
    { caps: "soil_temperature", test: (s) => s.some((c) => c.code === "soil_temperature" || c.code === "soil_temp") },
  ],
  switch: [
    { caps: "current", test: (s) => s.some((c) => c.code === "cur_current") },
    { caps: "power", test: (s) => s.some((c) => c.code === "cur_power") },
    { caps: "voltage", test: (s) => s.some((c) => c.code === "cur_voltage") },
    { caps: "energy", test: (s) => s.some((c) => c.code === "meter_power" || c.code === "total_forward_energy" || c.code === "add_ele" || c.code === "ele") },
    { caps: "outlet_in_use", test: (s) => s.some((c) => c.code === "load_status" || c.code === "outlet_in_use" || c.code === "usb_state") },
    { caps: "mode", test: (s) => s.some((c) => c.code === "work_state" || c.code === "mode" || c.code === "status" || c.code === "clean_state" || c.code === "robot_state") },
    { caps: "motion", test: (s) => hasAnyCode(s, PLAIN_MOTION_DP_CODES) },
    { caps: "battery", test: (s) => s.some((c) => (c.code && c.code.startsWith("battery")) || c.code === "va_battery") },
    { caps: "night_vision", test: (s) => s.some((c) => (c.code === "night_vision" || c.code === "infrared_led" || c.code === "night_mode") && isWritableDp(c)) },
    { caps: "floodlight", test: (s) => s.some((c) => (c.code === "floodlight" || c.code === "floodlight_switch" || c.code === "floodlight_state") && isWritableDp(c)) },
    { caps: "siren", test: (s) => s.some((c) => (c.code === "siren_state" || c.code === "siren_switch" || c.code === "alarm_state") && isWritableDp(c)) },
  ],
  camera: [
    // "on" only when a writable on/off DP exists (the codes buildDeviceCommands
    // writes for it). A camera without one can never be switched.
    { caps: "on", test: (s) => s.some((c) => c && isWritableDp(c) && (c.code === "light" || `${c.code}`.startsWith("switch"))) },
    { caps: "doorbell", test: (s) => hasAnyCode(s, CAMERA_DOORBELL_DPS) },
    { caps: "motion", test: (s) => hasAnyCode(s, MOTION_DP_CODES) },
    { caps: "battery", test: (s) => s.some((c) => c.code === "battery_percentage" || c.code === "battery_state" || c.code === "battery_value") },
    { caps: "night_vision", test: (s) => s.some((c) => (c.code === "night_vision" || c.code === "infrared_led" || c.code === "night_mode" || c.code === "basic_nightvision") && isWritableDp(c)) },
    { caps: "recording", test: (s) => s.some((c) => (c.code === "record_switch" || c.code === "recording_switch" || c.code === "record_state" || c.code === "ipc_record" || c.code === "motion_record") && isWritableDp(c)) },
    { caps: "floodlight", test: (s) => s.some((c) => (c.code === "floodlight" || c.code === "floodlight_switch" || c.code === "floodlight_state") && isWritableDp(c)) },
    { caps: "siren", test: (s) => s.some((c) => (c.code === "siren_state" || c.code === "siren_switch" || c.code === "alarm_state") && isWritableDp(c)) },
    { caps: "privacy_mode", test: (s) => s.some((c) => (c.code === "basic_private" || c.code === "basics_private" || c.code === "privacy_mode") && isWritableDp(c)) },
  ],
  doorbell: [
    { caps: "video", test: (s) => s.some((c) =>
      [
        ...CAMERA_VIDEO_DPS,
        "floodlight", "floodlight_switch",
        "floodlight_state", "siren_state", "siren_switch", "alarm_state",
        "basic_private", "basics_private", "privacy_mode", "night_vision",
        "infrared_led", "night_mode", "basic_nightvision", "record_switch",
        "recording_switch", "record_state", "ipc_record", "motion_record",
      ].includes(c.code)) },
    { caps: "motion", test: (s) => hasAnyCode(s, PLAIN_MOTION_DP_CODES) },
    { caps: "battery", test: (s) => s.some((c) => (c.code && c.code.startsWith("battery")) || c.code === "va_battery") },
  ],
};

CAPABILITY_MATRIX.outlet = CAPABILITY_MATRIX.switch;
// A reversible AC exposes the same climate DPs a thermostat does (plus cooling).
// Share the matrix so migrating a category cannot drop a writable key. The
// generic `mode` capability below is type-independent.
CAPABILITY_MATRIX.air_conditioner = CAPABILITY_MATRIX.thermostat;

// Categories re-registered under new Doimus types keep the capability rules
// they had before the migration: share the existing base entries and matrices
// rather than inventing new ones.
CAPABILITY_BASE.water_heater = CAPABILITY_BASE.thermostat;
CAPABILITY_BASE.vacuum = CAPABILITY_BASE.switch;
CAPABILITY_BASE.humidifier = CAPABILITY_BASE.fan;
CAPABILITY_BASE.air_purifier = CAPABILITY_BASE.fan;
CAPABILITY_BASE.weather_station = CAPABILITY_BASE.sensor;
CAPABILITY_BASE.air_quality = CAPABILITY_BASE.sensor;

CAPABILITY_MATRIX.water_heater = CAPABILITY_MATRIX.thermostat;
CAPABILITY_MATRIX.vacuum = CAPABILITY_MATRIX.switch;
CAPABILITY_MATRIX.humidifier = CAPABILITY_MATRIX.fan;
CAPABILITY_MATRIX.air_purifier = CAPABILITY_MATRIX.fan;
CAPABILITY_MATRIX.weather_station = CAPABILITY_MATRIX.sensor;
CAPABILITY_MATRIX.air_quality = CAPABILITY_MATRIX.sensor;

function determineCapabilities(device, resolvedType) {
  const doimusType = resolvedType || getDoimusType(device);
  const capabilities = new Set();

  // Base capabilities for this type.
  for (const cap of CAPABILITY_BASE[doimusType] || []) {
    capabilities.add(cap);
  }

  // mobilecam devices (Magic S1 etc.) have directional control.
  if (doimusType === "camera" && device.category === "mobilecam") {
    capabilities.add("control");
  }

  // Robot window cleaners drive direction with an enum DP and report spray
  // mode and faults alongside the cleaning switch. The model API marks the
  // latter read-only, so they are display-only rows rather than controls.
  if (device.category === "ccjqr") {
    if ((device.schema || []).some((c) => c.code === "direction_control" && isWritableDp(c))) {
      capabilities.add("control");
    }
    if ((device.schema || []).some((c) => c.code === "spray_mode")) {
      capabilities.add("spray_mode");
    }
    if ((device.schema || []).some((c) => c.code === "fault")) {
      capabilities.add("fault");
    }
  }

  // Conditional capabilities from the matrix.
  const schema = device.schema;
  if (schema) {
    for (const { caps, test } of CAPABILITY_MATRIX[doimusType] || []) {
      if (test(schema)) {
        for (const cap of [].concat(caps)) {
          capabilities.add(cap);
        }
      }
    }
  }

  // IR remote sub-devices — schema is empty, detect capabilities from
  // remote_keys and IR AC status codes instead.
  if (isIRRemoteControl(device)) {
    if (device.category === "infrared_ac") {
      const acCodes = new Set((device.status || []).map((s) => s.code));
      if (acCodes.has("power")) capabilities.add("on");
      if (acCodes.has("temp")) capabilities.add("target_temp");
      if (acCodes.has("mode")) capabilities.add("heating_mode");
      if (acCodes.has("wind")) capabilities.add("rotation_speed");
    }
    // Non-AC IR remotes get just "on" (already added universally).
  }

  if (device.schema) {
    if (
      device.schema.some((s) => s.code === "work_state" || s.code === "mode")
    ) {
      capabilities.add("mode");
    }
    if (device.schema.some((s) => s.code === "child_lock")) {
      capabilities.add("child_lock");
    }
    if (
      device.schema.some(
        (s) => s.code === "countdown" || s.code === "count_down" || s.code === "countdown_1",
      )
    ) {
      capabilities.add("countdown");
    }
  }

  return Array.from(capabilities);
}

function getDoimusType(device, options) {
  let category = device.category;

  const deviceConfig = findDeviceOverride(device, options);
  if (deviceConfig && deviceConfig.category) {
    if (deviceConfig.category === "hidden") return "hidden";
    category = deviceConfig.category;
  }

  const mapped = CATEGORY_TO_DOIMUS_TYPE[category];
  if (mapped) return mapped;
  // An unmapped category that still exposes a camera picture DP is a camera,
  // not a plain switch — Tuya adds camera categories faster than this map.
  return isCameraDevice(device) ? "camera" : "switch";
}

module.exports = {
  applySchemaOverride,
  kelvinToTuyaTemp,
  mapTuyaStatusToDoimusState,
  determineCapabilities,
  getDoimusType,
  CATEGORY_TO_DOIMUS_TYPE,
  applyMappingFromDps,
  mapStateToDps,
  toSigned,
};
