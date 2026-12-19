"use strict";

// Harvest what the local layer needs from the cloud session the plugin already
// has: local key, LAN address, and the DP model (dpId + code + type/range).
// This avoids the device-sharing QR flow entirely.
//
// The DP ids are the uncertain part: Tuya's plain specifications endpoint
// returns codes without dp ids, so the richer sources are tried first and
// whichever answered is reported, so it can be verified against real devices
// rather than assumed.

const DP_MODEL_SOURCES = [
  { name: "things-model", path: (id) => "/v1.0/iot-03/devices/" + id + "/model" },
  // The v2.0 cloud-thing pair LocalTuya reads in place of the iot-03 model above.
  // The model carries abilityId + typeSpec like the iot-03 one; the shadow is the
  // one source that names a dp_id for every data point, which is what makes a
  // command addressable at all.
  { name: "cloud-thing-model", path: (id) => "/v2.0/cloud/thing/" + id + "/model" },
  { name: "specifications-v11", path: (id) => "/v1.1/devices/" + id + "/specifications" },
  { name: "specifications", path: (id) => "/v1.0/devices/" + id + "/specifications" },
  { name: "shadow-properties", path: (id) => "/v2.0/cloud/thing/" + id + "/shadow/properties" },
];

function tryJson(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch (_) {
    return null;
  }
}

function typeName(t) {
  const name = String(t || "").toLowerCase();
  if (name === "bool" || name === "boolean") return "Boolean";
  if (name === "value" || name === "integer") return "Integer";
  if (name === "enum") return "Enum";
  if (name === "json") return "Json";
  if (name === "string") return "String";
  return "Raw";
}

// The things-data-model keeps its structure in a JSON string under "model".
function dpsFromThingsModel(result) {
  const model = tryJson(result.model);
  if (!model) return [];
  const services = model.services || model.service || [];
  const out = [];
  for (const service of services) {
    const properties = service.properties || [];
    for (const prop of properties) {
      const dpId = prop.abilityId == null ? null : Number(prop.abilityId);
      if (!dpId || !prop.code) continue;
      const spec = tryJson(prop.typeSpec) || prop.typeSpec || {};
      out.push({
        dpId: dpId,
        code: prop.code,
        // The v2.0 model can omit the high-level `type`; the descriptor inside
        // typeSpec carries it instead (LocalTuya's get_dp_values reads it the
        // same way: "Some DPS doesn't have the type, in high level data").
        type: typeName(prop.type || spec.type),
        values: JSON.stringify(spec),
        supportLocal: true,
      });
    }
  }
  return out;
}

// specifications: functions (rw) + status (ro). dp ids only on some versions.
function dpsFromSpecifications(result) {
  const out = [];
  const groups = [["functions", "rw"], ["status", "ro"]];
  for (const group of groups) {
    const items = result[group[0]] || [];
    for (const item of items) {
      if (!item.code) continue;
      const rawId = item.dp_id != null ? item.dp_id : item.dpId;
      out.push({
        dpId: rawId == null ? null : Number(rawId),
        code: item.code,
        type: typeName(item.type),
        values: typeof item.values === "string" ? item.values : JSON.stringify(item.values || {}),
        mode: group[1],
        supportLocal: true,
      });
    }
  }
  return out;
}

// The cloud-thing shadow: one entry per data point under `properties`, each
// naming its dp id in `dp_id` and its high-level type next to the code. It
// carries no value descriptor, so a schema built from it alone loses the
// ranges — but it is the source that always names the dp id.
function dpsFromShadowProperties(result) {
  const rows = result.properties || [];
  const out = [];
  for (const p of rows) {
    const dpId = p.dp_id == null ? null : Number(p.dp_id);
    if (!dpId || !p.code) continue;
    out.push({
      dpId: dpId,
      code: p.code,
      type: typeName(p.type),
      values: "{}",
      supportLocal: true,
    });
  }
  return out;
}

// The app-sharing shape, in case a response carries it.
function dpsFromRelation(result) {
  const rows = result.dpStatusRelationDTOS || [];
  return rows.map((d) => ({
    dpId: Number(d.dpId),
    code: d.statusCode,
    type: d.valueType,
    values: d.valueDesc,
    supportLocal: !!d.supportLocal,
  }));
}

function extractDps(result) {
  if (!result || typeof result !== "object") return [];
  if (result.dpStatusRelationDTOS) return dpsFromRelation(result);
  if (result.model) return dpsFromThingsModel(result);
  if (result.functions || result.status) return dpsFromSpecifications(result);
  if (Array.isArray(result.properties)) return dpsFromShadowProperties(result);
  return [];
}

// True when every DP has an id, i.e. commands can be addressed.
function hasDpIds(dps) {
  if (!dps || dps.length === 0) return false;
  return dps.every((d) => d.dpId != null);
}

async function fetchDpModel(api, deviceId) {
  let best = null;
  const sources = DP_MODEL_SOURCES;
  for (const source of sources) {
    let res = null;
    try {
      res = await api.get(source.path(deviceId), null, { suppressErrorLog: true });
    } catch (_) {
      res = null;
    }
    if (!res || res.success === false) continue;
    const dps = extractDps(res.result);
    if (dps.length === 0) continue;
    best = { dps: dps, supportLocal: hasDpIds(dps), source: source.name };
    if (best.supportLocal) return best;
  }
  return best;
}

function fallbackFromSchema(schema, previousSource) {
  if (!schema || schema.length === 0) return null;
  const dps = schema.map((s) => ({
    dpId: null,
    code: s.code,
    type: s.type,
    values: JSON.stringify(s.property || {}),
  }));
  const name = previousSource === "none" ? "plugin-schema" : previousSource + "+no-dpids";
  return { dps: dps, source: name };
}

function describeDevice(device) {
  return device && device.name ? device.name : (device && device.id) || "device";
}

async function provisionDevices(dm, options) {
  const opts = options || {};
  const log = opts.log || (() => {});
  const getInfo = opts.getInfo;
  const getSchema = opts.getSchema;
  const devices = dm.devices || [];
  const out = [];

  for (const device of devices) {
    let detail = {};
    if (getInfo) {
      let info = null;
      try {
        info = await getInfo(device.id);
      } catch (_) {
        info = null;
      }
      detail = (info && info.result) || {};
    }

    const localKey = detail.local_key || device.local_key || "";
    const ip = detail.ip || device.ip || "";
    if (!localKey) {
      log("debug", "[Local] no local key for " + describeDevice(device));
      continue;
    }

    let resolved = await fetchDpModel(dm.api, device.id);
    if (!resolved || !resolved.supportLocal) {
      const schema = getSchema ? await getSchema(device) : [];
      const fallback = fallbackFromSchema(schema, resolved ? resolved.source : "none");
      if (fallback) {
        resolved = { dps: fallback.dps, supportLocal: false, source: fallback.source };
      }
    }

    out.push({
      id: device.id,
      name: device.name,
      category: device.category || "",
      product_id: device.product_id || "",
      ip: ip,
      local_key: localKey,
      node_id: device.node_id || detail.node_id || "",
      sub: !!device.sub,
      dpModel: resolved ? { dps: resolved.dps, supportLocal: resolved.supportLocal } : null,
      dpSource: resolved ? resolved.source : "none",
    });
  }

  return out;
}

module.exports = { provisionDevices, extractDps, hasDpIds, DP_MODEL_SOURCES };
