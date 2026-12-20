"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getDoimusType,
  determineCapabilities,
  mapTuyaStatusToDoimusState,
  applySchemaOverride,
  CATEGORY_TO_DOIMUS_TYPE,
  applyMappingFromDps,
  mapStateToDps,
  toSigned,
} = require("../src/shared/state-mapper");

function makeDevice(category, schema = [], status = [], overrides = {}) {
  return { id: "test-dev", name: "Test", category, schema, status, ...overrides };
}

function makeSchema(code, type, props = {}) {
  return { code, type, ...props };
}

// ── getDoimusType ──

test("getDoimusType — returns type from CATEGORY_TO_DOIMUS_TYPE", () => {
  assert.equal(getDoimusType(makeDevice("kg"), {}), "switch");
});

test("getDoimusType — returns unknown category as switch", () => {
  assert.equal(getDoimusType(makeDevice("nonexistent"), {}), "switch");
});

test("motion — a motion_sensitivity reading is not a motion event", () => {
  const device = makeDevice(
    "mobilecam",
    [{ code: "motion_sensitivity", type: "Enum" }],
    [{ code: "motion_sensitivity", value: "0" }],
    { online: true },
  );
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.motion, false);
});

test("getDoimusType — ccjqr robot window cleaner is a vacuum", () => {
  assert.equal(getDoimusType(makeDevice("ccjqr"), {}), "vacuum");
});

test("ccjqr exposes direction, spray mode and fault", () => {
  const device = makeDevice(
    "ccjqr",
    [
      makeSchema("switch_go", "Boolean"),
      makeSchema("mode", "Enum"),
      makeSchema("direction_control", "Enum"),
      makeSchema("spray_mode", "Enum"),
      makeSchema("fault", "Bitmap", { bits: [{ mask: 1, name: "blocked" }] }),
    ],
    [
      { code: "switch_go", value: true },
      { code: "direction_control", value: "forward" },
      { code: "spray_mode", value: "low" },
      { code: "fault", value: 1 },
    ],
  );
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.on, true);
  assert.equal(state.control, "forward");
  assert.equal(state.spray_mode, "low");
  assert.deepEqual(state.fault, ["blocked"], "bitmap faults keep their named-flag decoding");

  const type = getDoimusType(device, {});
  assert.equal(type, "vacuum");
  const caps = determineCapabilities(device, type);
  assert.deepEqual(caps, determineCapabilities(device, "switch"), "vacuum reuses the switch rules");
  for (const cap of ["on", "mode", "control", "spray_mode", "fault"]) {
    assert.ok(caps.includes(cap), `missing capability ${cap}`);
  }

  const { buildUiDescriptor } = require("../src/shared/handlers");
  const section = buildUiDescriptor(type, caps).ui.sections[0];
  assert.equal(section.title, "Robot");
  assert.deepEqual(
    section.rows,
    buildUiDescriptor("switch", caps).ui.sections[0].rows,
    "vacuum keeps the switch/robot rows",
  );
  assert.deepEqual(section.rows.map((r) => r.key), ["on", "mode", "control", "spray_mode", "fault"]);
});

test("getDoimusType — hidden type from override by uuid", () => {
  const options = {
    deviceOverrides: [{ id: "test-uuid", category: "hidden" }],
  };
  const dev = makeDevice("kg", [], [], { uuid: "test-uuid" });
  assert.equal(getDoimusType(dev, options), "hidden");
});

test("getDoimusType — custom type from override by product_id", () => {
  const options = {
    deviceOverrides: [{ id: "prod-xyz", category: "wk" }],
  };
  const dev = makeDevice("kg", [], [], { product_id: "prod-xyz" });
  assert.equal(getDoimusType(dev, options), "water_heater");
});

test("getDoimusType — reversible AC categories map to air_conditioner", () => {
  for (const category of ["infrared_ac", "kt", "ktkzq"]) {
    assert.equal(
      getDoimusType(makeDevice(category), {}),
      "air_conditioner",
      `category ${category} should be an air conditioner`,
    );
  }
});

test("getDoimusType — heater/boiler categories map to water_heater", () => {
  for (const category of ["qn", "wk", "wkf", "bgl", "ntq", "rs", "znrb"]) {
    assert.equal(
      getDoimusType(makeDevice(category), {}),
      "water_heater",
      `category ${category} should be a water heater`,
    );
  }
});

// ── CATEGORY_TO_DOIMUS_TYPE sanity ──

test("CATEGORY_TO_DOIMUS_TYPE — all common categories mapped", () => {
  const common = ["kg", "cz", "dj", "cl", "wsdcg", "wk", "ms", "mcs", "ggq", "sp", "doorbell", "mobilecam", "wxml", "ksdjml", "kj", "sf", "bjz", "ipc"];
  for (const cat of common) {
    assert.ok(CATEGORY_TO_DOIMUS_TYPE[cat] !== undefined, `Category "${cat}" is missing`);
  }
});

// ── determineCapabilities ──

test("determineCapabilities — switch has on capability", () => {
  const caps = determineCapabilities(makeDevice("kg", [makeSchema("switch", "Boolean")]));
  assert.ok(caps.includes("on"));
});

test("determineCapabilities — mobilecam camera capabilities from fallback schema", () => {
  const device = makeDevice("mobilecam", [
    makeSchema("basic_private", "Boolean"),
    makeSchema("basic_nightvision", "Enum"),
    makeSchema("record_switch", "Boolean"),
    makeSchema("ptz_control", "Enum"),
    makeSchema("movement_detect_pic", "String"),
    makeSchema("battery_percentage", "Integer"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("camera") === false); // sanity: type is separate
  // No writable on/off DP in the schema, so no `on` capability: a camera that
  // cannot be turned on would otherwise offer actions that do nothing.
  assert.ok(!caps.includes("on"));
  assert.ok(caps.includes("p2p_start"));
  assert.ok(caps.includes("p2p_stop"));
  assert.ok(caps.includes("control"));
  assert.ok(caps.includes("recording"));
  assert.ok(caps.includes("night_vision"));
  assert.ok(caps.includes("privacy_mode"));
  assert.ok(caps.includes("doorbell"));
  assert.ok(caps.includes("battery"));
});

test("getDoimusType — ksdjml video peephole maps to camera", () => {
  assert.equal(getDoimusType(makeDevice("ksdjml"), {}), "camera");
});

test("getDoimusType — sp peephole maps to camera", () => {
  assert.equal(getDoimusType(makeDevice("sp"), {}), "camera");
});

test("determineCapabilities — sp peephole is a camera with video", () => {
  const device = makeDevice("sp", [
    makeSchema("movement_detect_pic", "String"),
    makeSchema("basic_nightvision", "Enum"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("video"));
  assert.ok(caps.includes("p2p_start"));
});

test("getDoimusType — unmapped category with a camera picture DP is a camera", () => {
  const device = makeDevice("peephole", [
    makeSchema("movement_detect_pic", "String"),
  ]);
  assert.equal(getDoimusType(device, {}), "camera");
});

test("getDoimusType — camera picture DP in status with an empty schema", () => {
  const device = makeDevice("peephole", [], [
    { code: "doorbell_pic", value: "AAAA" },
  ]);
  assert.equal(getDoimusType(device, {}), "camera");
});

test("determineCapabilities — schema-detected camera gets video", () => {
  const device = makeDevice("peephole", [
    makeSchema("movement_detect_pic", "String"),
  ]);
  const type = getDoimusType(device, {});
  const caps = determineCapabilities(device, type);
  assert.ok(caps.includes("video"));
  assert.ok(caps.includes("p2p_start"));
});

test("mapTuyaStatusToDoimusState — basic_nightvision enum maps to night_vision", () => {
  const device = makeDevice("mobilecam", [
    makeSchema("basic_nightvision", "Enum"),
  ]);
  // Battery peephole/doorbell cameras use "0"=Auto, "1"=Off, "2"=On
  // (confirmed against the Tuya app on the video peephole: current value "1"
  // shows as Off).
  const off = mapTuyaStatusToDoimusState(device, [{ code: "basic_nightvision", value: "1" }], {});
  assert.equal(off.night_vision, false);
  const on = mapTuyaStatusToDoimusState(device, [{ code: "basic_nightvision", value: "2" }], {});
  assert.equal(on.night_vision, true);
  const auto = mapTuyaStatusToDoimusState(device, [{ code: "basic_nightvision", value: "0" }], {});
  assert.equal(auto.night_vision, true, "auto mode keeps night vision active");
});

test("mapTuyaStatusToDoimusState — camera SD card DPs", () => {
  const device = makeDevice("ksdjml", []);
  const state = mapTuyaStatusToDoimusState(
    device,
    [
      { code: "sd_status", value: 5 },
      { code: "sd_storge", value: "100|25|75" },
    ],
    {},
  );
  assert.equal(state.sd_status, "missing");
  assert.equal(state.sd_used_percent, 25);
});

test("mapTuyaStatusToDoimusState — sd_storge without usable bytes is ignored", () => {
  const device = makeDevice("ksdjml", []);
  const state = mapTuyaStatusToDoimusState(
    device,
    [{ code: "sd_storge", value: "garbage" }],
    {},
  );
  assert.equal(state.sd_used_percent, undefined);
});

test("determineCapabilities — light capabilities", () => {
  const device = makeDevice("dj", [
    makeSchema("switch_led", "Boolean"),
    makeSchema("bright_value", "Integer"),
    makeSchema("colour_data", "Json"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("on"));
  assert.ok(caps.includes("brightness"));
  assert.ok(caps.includes("hue"));
});

test("determineCapabilities — light scene/music", () => {
  const device = makeDevice("dj", [
    makeSchema("switch_led", "Boolean"),
    makeSchema("scene_data", "Json"),
    makeSchema("music_data", "Json"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("scene"));
});

test("determineCapabilities — cover capabilities", () => {
  const device = makeDevice("cl", [
    makeSchema("percent_control", "Integer"),
    makeSchema("control", "Enum"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("position"));
  assert.ok(caps.includes("control"));
});

test("determineCapabilities — blind excludes percent_state from position", () => {
  const device = makeDevice("cl", [
    makeSchema("percent_state", "Integer"),
    makeSchema("control_back", "Enum"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(!caps.includes("position"));
  assert.ok(caps.includes("control"));
});

test("determineCapabilities — thermostat capabilities", () => {
  const device = makeDevice("wk", [
    makeSchema("switch", "Boolean"),
    makeSchema("temp_set", "Integer", { property: { min: 50, max: 300, scale: 1 } }),
  ]);
  const caps = determineCapabilities(device, "thermostat");
  assert.ok(caps.includes("on"));
  assert.ok(caps.includes("target_temp"));

  const waterHeaterCaps = determineCapabilities(device, "water_heater");
  assert.deepEqual(waterHeaterCaps, caps, "water heater reuses the thermostat rules");
  const { buildUiDescriptor } = require("../src/shared/handlers");
  const section = buildUiDescriptor("water_heater", waterHeaterCaps).ui.sections[0];
  assert.equal(section.title, "Water heater");
  assert.deepEqual(
    section.rows,
    buildUiDescriptor("thermostat", caps).ui.sections[0].rows,
    "water heater keeps the thermostat rows",
  );
});

test("determineCapabilities — air_conditioner keeps every thermostat climate capability", () => {
  const device = makeDevice("kt", [
    makeSchema("switch", "Boolean"),
    makeSchema("temp_set", "Integer", { property: { min: 50, max: 300, scale: 1 } }),
    makeSchema("temp_current", "Integer"),
    makeSchema("mode", "Enum"),
    makeSchema("heat_state", "Enum"),
    makeSchema("humidity", "Integer"),
    makeSchema("eco", "Boolean"),
    makeSchema("anti_freeze", "Boolean"),
  ]);
  const caps = determineCapabilities(device);
  for (const cap of [
    "on", "target_temp", "temperature", "heating_mode", "heating_state",
    "humidity", "eco_mode", "frost_protection", "mode",
  ]) {
    assert.ok(caps.includes(cap), `air conditioner lost capability ${cap}`);
  }
  assert.deepEqual(
    caps,
    determineCapabilities(device, "thermostat"),
    "migrating the type must not change the writable climate keys",
  );
});

test("determineCapabilities — IR AC keeps climate capabilities with an empty schema", () => {
  const device = makeDevice("infrared_ac", [], [
    { code: "power", value: 1 },
    { code: "temp", value: 24 },
    { code: "mode", value: 1 },
    { code: "wind", value: 2 },
  ], { remote_keys: { key_list: [] } });
  const caps = determineCapabilities(device);
  for (const cap of ["on", "target_temp", "heating_mode", "rotation_speed"]) {
    assert.ok(caps.includes(cap), `IR AC lost capability ${cap}`);
  }
});

test("determineCapabilities — fan with swing", () => {
  const device = makeDevice("fs", [
    makeSchema("switch", "Boolean"),
    makeSchema("swing", "Enum"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("swing"));

  const { buildUiDescriptor } = require("../src/shared/handlers");
  const fanRows = buildUiDescriptor("fan", caps).ui.sections[0].rows;
  for (const [type, title] of [["humidifier", "Humidifier"], ["air_purifier", "Air purifier"]]) {
    const aliasedCaps = determineCapabilities(device, type);
    assert.deepEqual(aliasedCaps, caps, `${type} reuses the fan rules`);
    const section = buildUiDescriptor(type, aliasedCaps).ui.sections[0];
    assert.equal(section.title, title);
    assert.deepEqual(section.rows, fanRows, `${type} keeps the fan rows`);
  }
});

test("determineCapabilities — lock capabilities", () => {
  const device = makeDevice("ms", [
    makeSchema("lock_state", "Enum"),
    makeSchema("battery_state", "Enum"),
    makeSchema("contact_state", "Enum"),
    makeSchema("tamper_state", "Enum"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("locked"));
  assert.ok(caps.includes("battery"));
  assert.ok(caps.includes("contact"));
  assert.ok(caps.includes("tamper"));
});

test("determineCapabilities — sensor capabilities", () => {
  const device = makeDevice("wsdcg", [
    makeSchema("va_temperature", "Integer"),
    makeSchema("va_humidity", "Integer"),
    makeSchema("sensitivity", "Enum"),
    makeSchema("keep_time", "Integer"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("temperature"));
  assert.ok(caps.includes("humidity"));
});

test("determineCapabilities — camera capabilities", () => {
  const device = makeDevice("sp", [
    makeSchema("basic_private", "Boolean"),
    makeSchema("night_vision", "Enum"),
    makeSchema("floodlight", "Enum"),
    makeSchema("siren_switch", "Boolean"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("privacy_mode"));
  assert.ok(caps.includes("night_vision"));
  assert.ok(caps.includes("floodlight"));
  assert.ok(caps.includes("siren"));
  assert.ok(caps.includes("video"), "cameras must always advertise video");
});

test("determineCapabilities — a camera gains on only with a writable power DP", () => {
  const withSwitch = makeDevice("ksdjml", [makeSchema("switch", "Boolean", { mode: "rw" })]);
  assert.ok(determineCapabilities(withSwitch).includes("on"));

  const readOnlySwitch = makeDevice("ksdjml", [makeSchema("switch", "Boolean", { mode: "ro" })]);
  assert.ok(!determineCapabilities(readOnlySwitch).includes("on"));

  // The peephole's real DP model: no switch/power/light at all.
  const peephole = makeDevice("ksdjml", [
    makeSchema("record_switch", "Boolean", { mode: "rw" }),
    makeSchema("pir_switch", "Boolean", { mode: "rw" }),
    makeSchema("movement_detect_pic", "String"),
  ]);
  assert.ok(!determineCapabilities(peephole).includes("on"));
});

test("determineCapabilities — camera motion capability from a camera motion DP", () => {
  const device = makeDevice("ksdjml", [
    makeSchema("record_switch", "Boolean", { mode: "rw" }),
    makeSchema("movement_detect_pic", "String"),
  ]);
  assert.ok(determineCapabilities(device).includes("motion"));
});

// A ksdjml video peephole: the specs API refuses it, so
// buildFallbackSchema derives its schema from the DPs the device
// last reported — every one of them read-only. Read-only DPs can be
// mapped for display but never commanded, so they must not surface as
// toggles. The night-vision value (usually Auto) would otherwise show
// as ON with no way to act on it.
test("determineCapabilities — read-only night vision DP grants no toggle", () => {
  const device = makeDevice("ksdjml", [
    makeSchema("basic_nightvision", "Enum", { mode: "ro" }),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(!caps.includes("night_vision"), "read-only DP must not grant night_vision");
  assert.ok(caps.includes("video"), "base camera caps remain");
});

test("determineCapabilities — writable night vision DP grants toggle", () => {
  const device = makeDevice("ksdjml", [
    makeSchema("basic_nightvision", "Enum", { mode: "rw" }),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("night_vision"));
});

test("determineCapabilities — read-only recording DP grants no toggle", () => {
  const device = makeDevice("ksdjml", [
    makeSchema("record_switch", "Boolean", { mode: "ro" }),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(!caps.includes("recording"));
});

test("buildUiDescriptor — peephole with read-only night vision shows no toggle", () => {
  const { buildUiDescriptor } = require("../src/shared/handlers");
  const device = makeDevice("ksdjml", [
    makeSchema("basic_nightvision", "Enum", { mode: "ro" }),
  ]);
  const caps = determineCapabilities(device);
  const descriptor = buildUiDescriptor("camera", caps);
  const rows = descriptor ? descriptor.ui.sections[0].rows : [];
  assert.ok(
    !rows.some((r) => r.key === "night_vision"),
    "no Night vision row for a read-only DP",
  );
});

test("determineCapabilities — doorbell recording and sd", () => {
  const device = makeDevice("doorbell", [
    makeSchema("record_switch", "Boolean"),
    makeSchema("sd_status", "Enum"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("doorbell"));
  assert.ok(caps.includes("video"), "doorbell with camera codes must advertise video");
});

test("determineCapabilities — audio-only doorbell has no video", () => {
  const device = makeDevice("doorbell", [
    makeSchema("doorbell", "Boolean"),
    makeSchema("unlock", "Boolean"),
    makeSchema("battery_state", "Enum"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("doorbell"));
  assert.ok(!caps.includes("video"), "camera-less doorbell must not advertise video");
});

test("determineCapabilities — air quality sensors", () => {
  const device = makeDevice("pm25", [
    makeSchema("pm25_value", "Integer"),
    makeSchema("co2_value", "Integer"),
    makeSchema("tvoc_value", "Integer"),
    makeSchema("hcho", "Integer"),
    makeSchema("air_quality", "Integer"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("pm25"));
  assert.ok(caps.includes("co2"));
  assert.ok(caps.includes("tvoc"));
  assert.ok(caps.includes("formaldehyde"));
  assert.ok(caps.includes("air_quality"));

  const aliasedCaps = determineCapabilities(device, "air_quality");
  assert.deepEqual(aliasedCaps, caps, "air_quality reuses the sensor rules");
  const { buildUiDescriptor } = require("../src/shared/handlers");
  const section = buildUiDescriptor("air_quality", aliasedCaps).ui.sections[0];
  assert.equal(section.title, "Air quality");
  assert.deepEqual(
    section.rows,
    buildUiDescriptor("sensor", caps).ui.sections[0].rows,
    "air_quality keeps the sensor-extras rows",
  );
});

test("determineCapabilities — weather station", () => {
  const device = makeDevice("wsdcg", [
    makeSchema("temp_current", "Integer"),
    makeSchema("humidity_value", "Integer"),
    makeSchema("windspeed", "Integer"),
    makeSchema("wind_direction", "Integer"),
    makeSchema("rainfall", "Integer"),
    makeSchema("pm10_value", "Integer"),
    makeSchema("pm1_value", "Integer"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("windspeed"));
  assert.ok(caps.includes("rainfall"));
  assert.ok(caps.includes("pm10"));
  assert.ok(caps.includes("pm1"));

  assert.deepEqual(
    determineCapabilities(device, "weather_station"),
    determineCapabilities(device, "sensor"),
    "weather_station reuses the sensor rules",
  );
  const { buildUiDescriptor } = require("../src/shared/handlers");
  const section = buildUiDescriptor("weather_station", caps).ui.sections[0];
  assert.equal(section.title, "Weather station");
  assert.deepEqual(
    section.rows,
    buildUiDescriptor("sensor", caps).ui.sections[0].rows,
    "weather_station keeps the sensor-extras rows",
  );
});

test("determineCapabilities — soil sensor", () => {
  const device = makeDevice("wsdcg", [
    makeSchema("soil_humidity", "Integer"),
    makeSchema("soil_temperature", "Integer"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("soil_moisture"));
  assert.ok(caps.includes("soil_temperature"));
});

test("determineCapabilities — PM1/PM10 capabilities on wsdcg", () => {
  const device = makeDevice("wsdcg", [
    makeSchema("pm1_value", "Integer"),
    makeSchema("pm10_value", "Integer"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("pm1"));
  assert.ok(caps.includes("pm10"));
});

// ── mapTuyaStatusToDoimusState ──

test("switch on/off", () => {
  const device = makeDevice("kg", [makeSchema("switch", "Boolean")], [
    { code: "switch", value: true },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).on, true);
});

test("switch_led reads as the light's on/off", () => {
  // The light DP the command builder writes for "on" — without a read
  // path the accessory showed off no matter what the bulb reported.
  const device = makeDevice("dj", [makeSchema("switch_led", "Boolean")], [
    { code: "switch_led", value: true },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).on, true);
});

test("switch_led defers to relay_status like switch_1", () => {
  const device = makeDevice("dj", [
    makeSchema("switch_led", "Boolean"),
    makeSchema("relay_status", "String"),
  ], [
    { code: "switch_led", value: true },
    { code: "relay_status", value: "power_off" },
  ]);
  assert.equal(
    mapTuyaStatusToDoimusState(device, device.status, {}).on,
    false,
    "relay_status is the physical state and must win",
  );
});

test("temperature — va_temperature reads on the DP's scale", () => {
  // The DP model carries the temperature scale (tenths of a degree); the read
  // path must divide by it, as the write path already stores scaled counts.
  const device = makeDevice("wsdcg", [makeSchema("va_temperature", "Integer", { property: { min: 0, max: 600, scale: 1 } })], [
    { code: "va_temperature", value: 255 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).temperature, 25.5);
});

test("humidity — raw value", () => {
  const device = makeDevice("wsdcg", [makeSchema("va_humidity", "Integer")], [
    { code: "va_humidity", value: 520 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).humidity, 520);
});

test("current temperature", () => {
  const device = makeDevice("wkz", [makeSchema("temp_current", "Integer")], [
    { code: "temp_current", value: 250 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).temperature, 250);
});

test("brightness — normalized from 0-1000 to 0-100", () => {
  const device = makeDevice("dj", [makeSchema("bright_value", "Integer")], [
    { code: "bright_value", value: 500 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).brightness, 50);
});

test("colour_data maps hue/sat/brightness", () => {
  const device = makeDevice("dj", [], [
    { code: "colour_data", value: { hue: 120, saturation: 500, value: 800 } },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.hue, 120);
  assert.equal(state.saturation, 500);
  assert.equal(state.brightness, 80);
});

test("scene_data", () => {
  const device = makeDevice("dj", [], [
    { code: "scene_data_v2", value: '{"id":3}' },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).scene, '{"id":3}');
});

test("lock_state → locked boolean", () => {
  const device = makeDevice("ms", [], [
    { code: "lock_state", value: "locked" },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).locked, true);
});

test("battery percentage", () => {
  const device = makeDevice("ms", [], [
    { code: "battery_percentage", value: 80 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).battery, 80);
});

test("contact_state open → contact boolean true", () => {
  const device = makeDevice("mcs", [], [
    { code: "contact_state", value: "open" },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).contact, true);
});

test("motion detection from movement_detect_pic", () => {
  const device = makeDevice("sp", [], [
    { code: "movement_detect_pic", value: "http://..." },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).motion, true);
});

test("motion false when no motion DP present", () => {
  const device = makeDevice("sp", [], [{ code: "switch", value: true }]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).motion, false);
});

test("motion from stale device.status even when statusList empty", () => {
  const device = makeDevice("doorbell", [], [{ code: "switch", value: true }]);
  device.status.push({ code: "pir", value: true });
  assert.equal(mapTuyaStatusToDoimusState(device, [], {}).motion, true);
});

test("cover position", () => {
  const device = makeDevice("cl", [], [
    { code: "percent_control", value: 50 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).position, 50);
});

test("thermostat eco mode", () => {
  const device = makeDevice("wkz", [], [{ code: "eco", value: true }]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).eco_mode, true);
});

test("frost protection", () => {
  const device = makeDevice("wkz", [], [{ code: "anti_freeze", value: true }]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).frost_protection, true);
});

test("floor_temp → floor_temp state", () => {
  const device = makeDevice("wkz", [], [
    { code: "floor_temp", value: 280 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).floor_temp, 280);
});

test("outdoor_temp → outdoor_temp state", () => {
  const device = makeDevice("wkz", [], [
    { code: "outer_temp", value: -50 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).outdoor_temp, -50);
});

test("fan speed", () => {
  const device = makeDevice("fs", [], [
    { code: "fan_speed_percent", value: 75 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).rotation_speed, 75);
});

test("wind_speed → rotation_speed", () => {
  const device = makeDevice("wsdcg", [], [
    { code: "wind_speed", value: 15 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).rotation_speed, 15);
});

test("swing on", () => {
  const device = makeDevice("fs", [], [{ code: "swing", value: true }]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).swing, true);
});

test("anion on", () => {
  const device = makeDevice("fs", [], [{ code: "anion", value: true }]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).anion, true);
});

test("night_vision boolean", () => {
  const device = makeDevice("sp", [], [
    { code: "night_vision", value: true },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).night_vision, true);
});

test("floodlight boolean", () => {
  const device = makeDevice("sp", [], [
    { code: "floodlight", value: true },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).floodlight, true);
});

test("siren on", () => {
  const device = makeDevice("doorbell", [], [
    { code: "siren_switch", value: true },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).siren, true);
});

test("privacy mode", () => {
  const device = makeDevice("sp", [], [
    { code: "basic_private", value: true },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).privacy_mode, true);
});

test("recording — record_switch", () => {
  const device = makeDevice("sp", [], [
    { code: "record_switch", value: true },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).recording, true);
});

test("SD status", () => {
  const device = makeDevice("sp", [], [
    { code: "sd_status", value: "normal" },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).sd_status, "normal");
});

test("pm25", () => {
  const device = makeDevice("pm2.5", [], [
    { code: "pm25_value", value: 35 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).pm25, 35);
});

test("co2", () => {
  const device = makeDevice("co2_detect", [], [
    { code: "co2_value", value: 800 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).co2, 800);
});

test("tvoc", () => {
  const device = makeDevice("voc_detect", [], [
    { code: "tvoc_value", value: 0.5 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).tvoc, 0.5);
});

test("formaldehyde via hcho_value", () => {
  const device = makeDevice("hcho_detect", [], [
    { code: "hcho_value", value: 0.03 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).formaldehyde, 0.03);
});

test("aqi via aqi_value", () => {
  const device = makeDevice("aqi_detect", [], [
    { code: "aqi_value", value: 50 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).aqi, 50);
});

test("wind speed as rotation_speed", () => {
  const device = makeDevice("wsdcg", [], [
    { code: "wind_speed", value: 15 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).rotation_speed, 15);
});

test("rainfall via rain_value", () => {
  const device = makeDevice("wsdcg", [], [
    { code: "rain_value", value: 10 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).rainfall, 10);
});

test("soil moisture", () => {
  const device = makeDevice("cg", [], [
    { code: "soil_humidity", value: 60 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).soil_moisture, 60);
});

test("soil EC", () => {
  const device = makeDevice("cg", [], [
    { code: "soil_ec", value: 500 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).soil_ec, 500);
});

test("soil pH", () => {
  const device = makeDevice("cg", [], [
    { code: "soil_ph", value: 70 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).soil_ph, 7);
});

test("UV index via uv_current", () => {
  const device = makeDevice("cg", [], [
    { code: "uv_current", value: 5 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).uv_index, 5);
});

test("pressure", () => {
  const device = makeDevice("wsdcg", [], [
    { code: "pressure", value: 1013 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).pressure, 1013);
});

test("noise via noise_value", () => {
  const device = makeDevice("wsdcg", [], [
    { code: "noise_value", value: 45 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).noise, 45);
});

test("illuminance", () => {
  const device = makeDevice("wsdcg", [], [
    { code: "illuminance_value", value: 300 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).illuminance, 300);
});

test("sensitivity mapping", () => {
  const device = makeDevice("wsdcg", [], [
    { code: "sensitivity", value: "medium" },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).sensitivity, "medium");
});

test("keep_time mapping", () => {
  const device = makeDevice("wsdcg", [], [
    { code: "keep_time", value: 30 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).keep_time, 30);
});

test("calibration", () => {
  const device = makeDevice("blind", [], [
    { code: "calibration", value: true },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).calibration, true);
});

test("electrical monitoring — cur_current milliamps become amps", () => {
  const device = makeDevice("kg", [
    makeSchema("cur_current", "Integer", { property: { scale: 0 } }),
    makeSchema("cur_power", "Integer"),
    makeSchema("cur_voltage", "Integer", { property: { scale: 1 } }),
  ], [
    { code: "cur_current", value: 500 },
    { code: "cur_power", value: 60 },
    { code: "cur_voltage", value: 2200 },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.current, 0.5);
  assert.equal(state.power, 6);
  assert.equal(state.voltage, 220);
});

test("electrical monitoring — base-unit defaults when the model omits scale", () => {
  const device = makeDevice("kg", [
    makeSchema("cur_current", "Integer"),
    makeSchema("cur_power", "Integer"),
    makeSchema("cur_voltage", "Integer"),
  ], [
    { code: "cur_current", value: 48 },
    { code: "cur_power", value: 3577 },
    { code: "cur_voltage", value: 2330 },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.current, 0.048);
  assert.equal(state.power, 357.7);
  assert.equal(state.voltage, 233);
});

test("energy", () => {
  const device = makeDevice("kg", [], [
    { code: "total_forward_energy", value: 1000 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).energy, 1000);
});

test("energy — add_ele maps to energy and advertises the capability", () => {
  const device = makeDevice("kg", [makeSchema("add_ele", "Integer")], [
    { code: "add_ele", value: 70 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).energy, 70);
  assert.ok(determineCapabilities(device).includes("energy"), "switch exposes energy");
  assert.ok(
    determineCapabilities(makeDevice("cz", [makeSchema("add_ele", "Integer")])).includes("energy"),
    "outlet exposes energy",
  );
  assert.ok(
    determineCapabilities(makeDevice("wsdcg", [makeSchema("add_ele", "Integer")])).includes("energy"),
    "sensor exposes energy",
  );
});

test("energy — a real energy plug surfaces its cumulative register", () => {
  // The Energy Meter's observed DP set (test/local/fixtures/observed-dps.json).
  // The register has to come through alongside the instantaneous readings, or
  // it never refreshes and the app shows the value from first registration.
  const device = makeDevice(
    "kg",
    [
      makeSchema("switch_1", "Boolean"),
      makeSchema("countdown_1", "Integer"),
      makeSchema("add_ele", "Integer"),
      makeSchema("cur_current", "Integer"),
      makeSchema("cur_power", "Integer"),
      makeSchema("cur_voltage", "Integer"),
    ],
    [
      { code: "switch_1", value: true },
      { code: "countdown_1", value: 0 },
      { code: "add_ele", value: 6600 },
      { code: "cur_current", value: 1628 },
      { code: "cur_power", value: 35772 },
      { code: "cur_voltage", value: 23846 },
    ],
  );
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.energy, 6600, "the cumulative register must reach the hub");
  assert.equal(state.on, true);
  // The cur_* scaling is covered by its own tests; what matters here is that
  // the register arrives in the same state as the readings around it.
  assert.equal(typeof state.current, "number");
  assert.equal(typeof state.power, "number");
  assert.equal(typeof state.voltage, "number");
});

test("energy — ele is the lifetime register and wins over the incremental add_ele", () => {
  // The ATORCH GR2PWS meter (category cz) carries both registers: `ele` is the
  // lifetime kWh total Smart Life shows as "total ele" (raw 3350001, scale 3),
  // while `add_ele` is a small incremental counter (raw 5, scale 2). The mapper
  // must report the lifetime figure, not the increment.
  const device = makeDevice("cz", [
    makeSchema("ele", "Integer", { property: { scale: 3, unit: "kw.h" } }),
    makeSchema("add_ele", "Integer", { property: { scale: 2, unit: "kwh" } }),
  ], [
    { code: "add_ele", value: 5 },
    { code: "ele", value: 3350001 },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.energy, 3350001 / 1000, "ele/1000 is the total (3350.001 kWh)");
  assert.ok(determineCapabilities(device).includes("energy"));
});

test("energy — a partial status carrying only add_ele never fakes a total", () => {
  // `ele` is read only through the cloud poll, so a status update for a meter
  // carries `add_ele` alone. Mapping it would emit a few counts as the meter
  // reading, and the hub would then read the drop as a counter reset.
  const device = makeDevice("cz", [
    makeSchema("ele", "Integer", { property: { scale: 3 } }),
    makeSchema("add_ele", "Integer", { property: { scale: 2 } }),
  ], [
    { code: "add_ele", value: 5 },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(
    "energy" in state,
    false,
    "add_ele must not stand in for the lifetime register",
  );
});

test("energy — a placeholder zero ele yields no reading", () => {
  const device = makeDevice("cz", [
    makeSchema("ele", "Integer", { property: { scale: 3 } }),
    makeSchema("add_ele", "Integer", { property: { scale: 2 } }),
  ], [
    { code: "ele", value: 0 },
    { code: "add_ele", value: 0 },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal("energy" in state, false);
});

test("electricity is a calibration count, not current", () => {
  const device = makeDevice("kg", [makeSchema("electricity", "Integer")], [
    { code: "electricity", value: 1234 },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.current, undefined);
  assert.ok(!determineCapabilities(device).includes("current"));
});

test("countdown_1 maps to countdown and advertises the capability", () => {
  const device = makeDevice("kg", [makeSchema("countdown_1", "Integer")], [
    { code: "countdown_1", value: 120 },
  ]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).countdown, 120);
  assert.ok(determineCapabilities(device).includes("countdown"));
});

test("read-only position does not overwrite the commanded position", () => {
  const device = makeDevice("cl", [
    makeSchema("position", "Integer"),
    makeSchema("current_position", "Integer"),
  ], [
    { code: "position", value: 80 },
    { code: "current_position", value: 20 },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.position, 80);
  assert.equal(state.current_position, 20);
});

test("read-only percent_state does not overwrite percent_control", () => {
  const device = makeDevice("cl", [], [
    { code: "percent_control", value: 80 },
    { code: "percent_state", value: 20 },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.position, 80);
  assert.equal(state.current_position, 20);
});

test("PM1/PM10 sensors", () => {
  const device = makeDevice("wsdcg", [], [
    { code: "pm1_value", value: 10 },
    { code: "pm10_value", value: 25 },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.pm1, 10);
  assert.equal(state.pm10, 25);
});

test("internal keys stripped", () => {
  const device = makeDevice("kg", [], [
    { code: "switch", value: true },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(Object.keys(state).some((k) => k.startsWith("_")), false);
});

test("empty status list returns empty state", () => {
  const device = makeDevice("kg", [], []);
  assert.equal(Object.keys(mapTuyaStatusToDoimusState(device, [], {})).length, 0);
});

test("null status doesn't crash", () => {
  const device = makeDevice("kg", [], []);
  const state = mapTuyaStatusToDoimusState(device, null, {});
  assert.ok(state !== undefined);
});

test("applySchemaOverride — renames schema code via newCode", () => {
  const device = makeDevice("kg",
    [makeSchema("switch", "Boolean")],
    [{ code: "switch", value: false }],
  );
  const options = {
    deviceOverrides: [
      { id: "test-dev", schema: [{ code: "switch", newCode: "switch_override" }] },
    ],
  };
  applySchemaOverride(device, options);
  assert.equal(device.schema[0].code, "switch_override");
  assert.equal(device.status[0].code, "switch_override");
});

// ── buildUiDescriptor + determineCapabilities integration ──
// buildUiDescriptor receives the array returned by determineCapabilities and
// must not assume a Set (regression for "capabilities.has is not a function").

test("buildUiDescriptor accepts the array from determineCapabilities", () => {
  const { buildUiDescriptor } = require("../src/shared/handlers");
  const device = makeDevice("sp", [
    makeSchema("night_vision", "Enum"),
    makeSchema("record_switch", "Boolean"),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(Array.isArray(caps), "determineCapabilities returns an array");
  assert.ok(caps.includes("video"));
  const descriptor = buildUiDescriptor("camera", caps);
  assert.ok(descriptor, "descriptor should be built without throwing");
  const rows = descriptor.ui.sections[0].rows;
  assert.ok(
    !rows.some((r) => r.key === "p2p_start"),
    "no plugin live-view button — the app's own camera section is the entry point",
  );
  assert.ok(rows.some((r) => r.key === "recording"), "capability rows still surface");
});

test("buildUiDescriptor — blind emits position slider + control segment", () => {
  const { buildUiDescriptor } = require("../src/shared/handlers");
  const device = makeDevice("clkg", [
    makeSchema("control", "Enum", { property: { range: ["open", "stop", "close"] } }),
    makeSchema("percent_control", "Integer", { property: { min: 0, max: 100, scale: 0 } }),
  ]);
  const caps = determineCapabilities(device);
  assert.ok(caps.includes("position"), "blind exposes position capability");
  assert.ok(caps.includes("control"), "blind exposes control capability");
  const descriptor = buildUiDescriptor("blind", caps);
  assert.ok(descriptor, "blind descriptor should be built");
  const rows = descriptor.ui.sections[0].rows;
  assert.ok(
    rows.some((r) => r.type === "slider" && r.key === "position"),
    "blind descriptor includes a position slider",
  );
  const control = rows.find((r) => r.type === "segment" && r.key === "control");
  assert.ok(control, "blind descriptor includes a control segment");
  assert.deepEqual(
    control.options.map((o) => o.value),
    ["open", "stop", "close"],
    "control segment offers open/stop/close",
  );
});

test("buildUiDescriptor — position-only blind drives open/close via position DP", () => {
  const { buildUiDescriptor } = require("../src/shared/handlers");
  const device = makeDevice("clkg", [
    makeSchema("percent_control", "Integer", { property: { min: 0, max: 100, scale: 0 } }),
  ]);
  const caps = determineCapabilities(device);
  const descriptor = buildUiDescriptor("blind", caps);
  assert.ok(descriptor, "blind descriptor should be built");
  const rows = descriptor.ui.sections[0].rows;
  assert.ok(
    rows.some((r) => r.type === "segment" && r.key === "position"),
    "position-only blind gets open/close segment on position",
  );
});

test("buildUiDescriptor — air_conditioner shares thermostat rows with its own title", () => {
  const { buildUiDescriptor } = require("../src/shared/handlers");
  const caps = [
    "on", "target_temp", "temperature", "humidity", "heating_mode",
    "eco_mode", "frost_protection", "child_lock",
  ];
  const ac = buildUiDescriptor("air_conditioner", caps);
  const thermostat = buildUiDescriptor("thermostat", caps);
  assert.equal(ac.ui.sections[0].title, "Air conditioner");
  assert.deepEqual(ac.ui.sections[0].rows, thermostat.ui.sections[0].rows);
  const mode = ac.ui.sections[0].rows.find((r) => r.key === "heating_mode");
  assert.deepEqual(mode.options, [
    { value: 0, label: "Off" },
    { value: 1, label: "Heat" },
    { value: 2, label: "Cool" },
    { value: 3, label: "Auto" },
  ]);
});

// ── generic scale on read ──

test("generic scale — thermostat target temperature reads back in human units", () => {
  const device = makeDevice("wk", [
    makeSchema("temp_set", "Integer", { property: { min: 50, max: 300, scale: 1 } }),
  ], [{ code: "temp_set", value: 220 }]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).target_temp, 22);
});

test("generic scale — humidity with scale 1 reads back percent", () => {
  const device = makeDevice("wsdcg", [
    makeSchema("va_humidity", "Integer", { property: { scale: 1 } }),
  ], [{ code: "va_humidity", value: 520 }]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).humidity, 52);
});

// The ksdjml peephole's vendor spec declares scale=1 for wireless_electricity,
// but the firmware reports plain percent — raw 59 read as ~58-59% in Smart
// Life, so the spec-driven ÷10 displayed 5.9% for a ~58% battery (2026-10-06).
test("generic scale — wireless_electricity stays plain percent despite a spec scale", () => {
  const device = makeDevice("ksdjml", [
    makeSchema("wireless_electricity", "Integer", { property: { scale: 1, unit: "%", min: 0, max: 1000 } }),
  ], [{ code: "wireless_electricity", value: 59 }]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).battery, 59);
});

// ── mapping engine ──

test("mapping engine — no entries leaves the value untouched", () => {
  const device = makeDevice("kg", [makeSchema("temp_set", "Integer")], []);
  assert.equal(applyMappingFromDps(device, "temp_set", 42, {}), 42);
  assert.equal(mapStateToDps(device, "temp_set", 42, {}), 42);
});

test("mapping engine — a user override maps dps_val to a state value", () => {
  const device = makeDevice("cl", [makeSchema("control", "Enum")], [
    { code: "control", value: "2" },
  ]);
  const options = {
    deviceOverrides: [{
      id: "test-dev",
      schema: [{ code: "control", mapping: [
        { dps_val: "0", value: "open" },
        { dps_val: "1", value: "stop" },
        { dps_val: "2", value: "close" },
      ] }],
    }],
  };
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, options).control, "close");
});

test("mapping engine — JSON config mapping handles mixed numeric and string values both ways", () => {
  const { validateConfig } = require("../src/shared/plugin-utils");
  const device = makeDevice("cl", [makeSchema("control", "Enum")], [
    { code: "control", value: 2 },
  ]);
  const options = {
    deviceOverrides: [{
      id: "test-dev",
      schema: [{ code: "control", mapping: '[{"dps_val":1,"value":"open"},{"dps_val":2,"value":"close"}]' }],
    }],
  };
  assert.equal(validateConfig(options, () => {}), true);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, options).control, "close");
  assert.equal(mapStateToDps(device, "control", "open", options), 1);
});

test("mapping engine — turn a commanded value back into a dp value", () => {
  const device = makeDevice("cl", [makeSchema("control", "Enum")], []);
  const options = {
    deviceOverrides: [{
      id: "test-dev",
      schema: [{ code: "control", mapping: [
        { dps_val: "0", value: "open" },
        { dps_val: "2", value: "close" },
      ] }],
    }],
  };
  assert.equal(mapStateToDps(device, "control", "close", options), "2");
});

test("mapping engine — invert reflects a numeric value around the range", () => {
  const device = makeDevice("cl", [
    makeSchema("percent_control", "Integer", { property: { min: 0, max: 100 } }),
  ], []);
  const options = { deviceOverrides: [{ id: "test-dev", schema: [{ code: "percent_control", mapping: [{ invert: true }] }] }] };
  assert.equal(applyMappingFromDps(device, "percent_control", 30, options), 70);
  assert.equal(mapStateToDps(device, "percent_control", 70, options), 30);
});

test("mapping engine — value_redirect reads the referenced DP", () => {
  const device = makeDevice("kg", [], [{ code: "cur_voltage", value: 2330 }]);
  const options = { deviceOverrides: [{ id: "test-dev", schema: [{ code: "voltage_readout", mapping: [{ value_redirect: "cur_voltage" }] }] }] };
  assert.equal(applyMappingFromDps(device, "voltage_readout", 0, options), 2330);
});

test("mapping engine — value_mirror duplicates the referenced DP", () => {
  const device = makeDevice("kg", [], [{ code: "cur_current", value: 500 }]);
  const options = { deviceOverrides: [{ id: "test-dev", schema: [{ code: "current_mirror", mapping: [{ value_mirror: "cur_current" }] }] }] };
  assert.equal(applyMappingFromDps(device, "current_mirror", 0, options), 500);
});

test("mapping engine — conditional mapping keyed on a constraint DP", () => {
  const device = makeDevice("wk", [makeSchema("temp_set", "Integer", { property: { min: 0, max: 100 } })], [
    { code: "mode", value: "eco" },
  ]);
  const options = {
    deviceOverrides: [{
      id: "test-dev",
      schema: [{ code: "temp_set", mapping: [
        { constraint: "mode", conditions: [{ dps_val: "eco", value: 40 }, { dps_val: "comfort", value: 70 }] },
      ] }],
    }],
  };
  assert.equal(applyMappingFromDps(device, "temp_set", 20, options), 40);
});

test("mapping engine — model enum metadata drives a code with no handler", () => {
  const device = makeDevice("kg", [
    { code: "zone_source", type: "Enum", property: { range: ["0", "1"] }, mapping: [{ dps_val: "0", value: "manual" }] },
  ], [{ code: "zone_source", value: "0" }]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).zone_source, "manual");
});

// ── bitfield / mask ──

test("bitfield — a fault bitmap surfaces its named flags", () => {
  const device = makeDevice("kg", [
    { code: "fault", type: "Bitmap", property: { range: [] }, bits: [
      { mask: 1, name: "over_current" },
      { mask: 2, name: "over_voltage" },
      { mask: 4, name: "under_voltage" },
    ] },
  ], [{ code: "fault", value: 5 }]);
  assert.deepEqual(
    mapTuyaStatusToDoimusState(device, device.status, {}).fault,
    ["over_current", "under_voltage"],
  );
});

test("bitfield — a clear fault bitmap yields an empty flag list", () => {
  const device = makeDevice("kg", [
    { code: "fault", type: "Bitmap", property: { range: [] }, bits: [{ mask: 1, name: "over_current" }] },
  ], [{ code: "fault", value: 0 }]);
  assert.deepEqual(mapTuyaStatusToDoimusState(device, device.status, {}).fault, []);
});

test("mask — extracts a sub-field and shifts it down", () => {
  const device = makeDevice("kg", [
    makeSchema("pressure", "Integer", { property: { mask: 0xFF00 } }),
  ], [{ code: "pressure", value: 0x1234 }]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).pressure, 0x12);
});

test("mask — a signed field decodes two's complement (to_signed)", () => {
  assert.equal(toSigned(242, 8), -14);
  const device = makeDevice("kg", [
    makeSchema("pressure", "Integer", { property: { mask: 0xFF00, mask_signed: true } }),
  ], [{ code: "pressure", value: 0xF200 }]);
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, {}).pressure, -14);
});

test("mask — a mask supplied by a mapping entry is honoured", () => {
  const device = makeDevice("kg", [makeSchema("pressure", "Integer")], [
    { code: "pressure", value: 0x1234 },
  ]);
  const options = { deviceOverrides: [{ id: "test-dev", schema: [{ code: "pressure", mapping: [{ mask: 0xFF00 }] }] }] };
  assert.equal(mapTuyaStatusToDoimusState(device, device.status, options).pressure, 0x12);
});

// ── base64 raw meter ──

test("base64 meter — a phase_a blob decodes into voltage/current/power", () => {
  const device = makeDevice("zndb", [makeSchema("phase_a", "Raw")], [
    { code: "phase_a", value: "CPwABlwADfk=" },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.voltage, 230);
  assert.equal(state.current, 1.628);
  assert.equal(state.power, 3.577);
});

test("base64 meter — multiple phases sum current and power", () => {
  const device = makeDevice("zndb", [makeSchema("phase_a", "Raw"), makeSchema("phase_b", "Raw")], [
    { code: "phase_a", value: "CPwAA+gAB9A=" },
    { code: "phase_b", value: "CPwAA+gAB9A=" },
  ]);
  const state = mapTuyaStatusToDoimusState(device, device.status, {});
  assert.equal(state.voltage, 230);
  assert.equal(state.current, 2);
  assert.equal(state.power, 4);
});
