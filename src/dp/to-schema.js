"use strict";

/**
 * Tuya DP model -> the device `schema` this plugin already consumes.
 *
 * The sharing gateway returns, per device:
 *   { dpId, code, type, values, enumMap, supportLocal }
 * where `values` is a JSON string ({"min":0,"max":1000,"scale":0} for Integer,
 * {"range":["white","colour"]} for Enum). That maps 1:1 onto the schema entries
 * state-mapper.js / command-builder.js already understand, so the DP model can
 * drive real devices with no hand-written per-code tables.
 */

function parseValues(values) {
  if (values && typeof values === "object") return values;
  if (typeof values !== "string" || values.trim() === "") return {};
  try {
    return JSON.parse(values) || {};
  } catch (_) {
    return {};
  }
}

/** Schema property block for a DP descriptor (only the keys the mapper reads). */
function propertyFor(dp) {
  const values = parseValues(dp.values);
  switch (dp.type) {
    case "Integer": {
      const prop = {
        min: values.min,
        max: values.max,
        scale: values.scale,
        step: values.step,
        unit: values.unit,
      };
      if (values.mask != null) prop.mask = values.mask;
      if (values.mask_signed != null) prop.mask_signed = values.mask_signed;
      return prop;
    }
    case "Enum":
    case "Bitmap":
      return { range: values.range || [] };
    default:
      return {};
  }
}

/**
 * Enum metadata -> mapping entries for the value-mapping engine. The gateway's
 * `enumMap` maps each dp value to its display name; identity pairs are dropped
 * because they would carry no translation and only risk churning state.
 */
function mappingFor(dp) {
  const enumMap = parseValues(dp.enumMap);
  const entries = [];
  for (const [key, label] of Object.entries(enumMap)) {
    if (label == null || String(label) === key) continue;
    entries.push({ dps_val: key, value: label });
  }
  return entries;
}

/**
 * Bitmap metadata -> named flag definitions (bit index = flag, mask = 1 << index)
 * so a fault code can be reported as the flags that are set.
 */
function bitsFor(dp) {
  const values = parseValues(dp.values);
  const labels = values.label || values.range || [];
  return labels.map((name, i) => ({ mask: 1 << i, name: String(name) }));
}

/** DP descriptors -> sorted schema entries ({code, mode, type, property}). */
function dpsToSchema(dps) {
  return (dps || [])
    .filter((dp) => dp && dp.code)
    .map((dp) => {
      const entry = {
        code: dp.code,
        mode: dp.mode || (dp.supportLocal === false ? "ro" : "rw"),
        type: dp.type || "Raw",
        property: propertyFor(dp),
      };
      const mapping = mappingFor(dp);
      if (mapping.length) entry.mapping = mapping;
      if (dp.type === "Bitmap") {
        const bits = bitsFor(dp);
        if (bits.length) entry.bits = bits;
      }
      return entry;
    })
    .sort((a, b) => (a.code > b.code ? 1 : -1));
}

/** DP descriptors -> {code: dpId}, which is what sending a command needs. */
function dpsToDpMap(dps) {
  const map = {};
  for (const dp of dps || []) {
    if (dp && dp.code && dp.dpId != null) map[dp.code] = dp.dpId;
  }
  return map;
}

/** Convenience: everything the local layer needs from one device's DP model. */
function buildFromDpModel(model) {
  const dps = (model && model.dps) || [];
  return {
    schema: dpsToSchema(dps),
    dpMap: dpsToDpMap(dps),
    supportLocal: !!(model && model.supportLocal),
    productKey: model && model.productKey,
  };
}

module.exports = { dpsToSchema, dpsToDpMap, buildFromDpModel };
