// SPDX-License-Identifier: MIT
//
// Ported from homebridge-tuya-platform (MIT) — https://github.com/0x5e/homebridge-tuya-platform
// Copyright (c) 2014-2021 Tuya Inc.
// Modified for Doimus: The upstream's device manager was carried across from TypeScript to JavaScript and adapted to the Doimus plugin lifecycle and local-first discovery.
//
// Full attribution and the upstream licence text: see NOTICE.

const EventEmitter = require("events");
const TuyaOpenMQ = require("../cloud/api/TuyaOpenMQ");
const { PrefixLogger } = require("./Logger");
const { isIRControlHub } = require("./TuyaDevice");
const { isMotionEventDp } = require("./plugin-utils");
const { extractDps } = require("../cloud/local-provision");
const { dpsToSchema } = require("../dp/to-schema");
const { ENERGY_FORCE_CODES } = require("./energy-registers");

const Events = {
  DEVICE_ADD: "DEVICE_ADD",
  DEVICE_INFO_UPDATE: "DEVICE_INFO_UPDATE",
  DEVICE_STATUS_UPDATE: "DEVICE_STATUS_UPDATE",
  DEVICE_DELETE: "DEVICE_DELETE",
};

// Category fallback DPs used when the Tuya specifications API refuses a device
// (e.g. code=2009 "not support this device", common on mobilecam cameras such
// as the Magic S1). These follow the standard Tuya DP conventions so the
// device still gets meaningful capabilities and command targets without specs.
const CATEGORY_FALLBACK_SCHEMAS = {
  mobilecam: [
    { code: "basic_led", type: "Boolean" },
    { code: "basic_indicator", type: "Boolean" },
    { code: "basic_private", type: "Boolean" },
    { code: "basic_flip", type: "Enum" },
    { code: "basic_nightvision", type: "Enum" },
    { code: "basic_osd", type: "Boolean" },
    { code: "basic_lock", type: "Boolean" },
    { code: "basic_motion", type: "Boolean" },
    { code: "motion_tracking", type: "Boolean" },
    { code: "record_switch", type: "Boolean" },
    { code: "ptz_control", type: "Enum" },
    { code: "ipc_work_mode", type: "Enum" },
    { code: "basic_device_volume", type: "Integer", property: { min: 0, max: 100, scale: 0 } },
  ],
  sp: [
    { code: "basic_indicator", type: "Boolean" },
    { code: "basic_private", type: "Boolean" },
    { code: "basic_flip", type: "Enum" },
    { code: "basic_nightvision", type: "Enum" },
    { code: "basic_osd", type: "Boolean" },
    { code: "basic_device_volume", type: "Integer", property: { min: 0, max: 100, scale: 0 } },
    { code: "pir_switch", type: "Boolean" },
    { code: "motion_record", type: "Boolean" },
    { code: "record_switch", type: "Boolean" },
    { code: "record_mode", type: "Enum" },
    { code: "record_loop", type: "Enum" },
    { code: "ipc_work_mode", type: "Enum" },
    { code: "humanoid_filter", type: "Boolean" },
  ],
  doorbell: [
    { code: "basic_indicator", type: "Boolean" },
    { code: "basic_private", type: "Boolean" },
    { code: "basic_flip", type: "Enum" },
    { code: "basic_nightvision", type: "Enum" },
    { code: "basic_osd", type: "Boolean" },
    { code: "basic_device_volume", type: "Integer", property: { min: 0, max: 100, scale: 0 } },
    { code: "pir_switch", type: "Boolean" },
    { code: "motion_record", type: "Boolean" },
    { code: "record_switch", type: "Boolean" },
    { code: "ipc_work_mode", type: "Enum" },
  ],
  wxml: [
    { code: "basic_indicator", type: "Boolean" },
    { code: "basic_private", type: "Boolean" },
    { code: "basic_nightvision", type: "Enum" },
    { code: "basic_osd", type: "Boolean" },
    { code: "pir_switch", type: "Boolean" },
    { code: "record_switch", type: "Boolean" },
  ],
  ipc: [
    { code: "basic_led", type: "Boolean" },
    { code: "basic_private", type: "Boolean" },
    { code: "basic_flip", type: "Enum" },
    { code: "basic_nightvision", type: "Enum" },
    { code: "basic_osd", type: "Boolean" },
    { code: "basic_lock", type: "Boolean" },
    { code: "basic_motion", type: "Boolean" },
    { code: "motion_tracking", type: "Boolean" },
    { code: "record_switch", type: "Boolean" },
    { code: "ptz_control", type: "Enum" },
    { code: "ipc_work_mode", type: "Enum" },
    { code: "basic_device_volume", type: "Integer", property: { min: 0, max: 100, scale: 0 } },
  ],
};

const TuyaMQTTProtocol = {
  DEVICE_STATUS_UPDATE: 4,
  DEVICE_INFO_UPDATE: 20,
};

// Equivalent DP spellings across Tuya generations. The account list and the
// specifications endpoint disagree on some products; the suffix variant is
// the one the hardware actually accepts there.
const COMMAND_DP_VARIANTS = {
  bright_value: "bright_value_v2",
  bright_value_v2: "bright_value",
  bright_value_1: "bright_value",
  temp_value: "temp_value_v2",
  temp_value_v2: "temp_value",
  colour_data: "colour_data_v2",
  colour_data_v2: "colour_data",
  scene_data: "scene_data_v2",
  scene_data_v2: "scene_data",
  countdown: "countdown_1",
  countdown_1: "countdown",
};

function withVariantCodes(commands) {
  let changed = false;
  const variants = commands.map((cmd) => {
    const code = COMMAND_DP_VARIANTS[cmd.code];
    if (!code) return cmd;
    changed = true;
    return { ...cmd, code };
  });
  return changed ? variants : null;
}

class TuyaDeviceManager extends EventEmitter {
  constructor(api, debug = false) {
    super();
    this.api = api;
    this.debug = debug;
    this.ownerIDs = [];
    this.devices = [];
    const log = this.api.log;
    this.log = new PrefixLogger(log, "TuyaDeviceManager", debug);
    this.mq = new TuyaOpenMQ(api, this.log, debug, api.forceIPv4 || false);
    this.mq.addMessageListener(this.onMQTTMessage.bind(this));
  }

  getDevice(deviceID) {
    return this.devices.find((device) => device.id === deviceID);
  }

  async updateDevice(deviceID) {
    const res = await this.getDeviceInfo(deviceID);
    if (!res.success) return null;
    const device = Object.assign({}, res.result);
    device.status.sort((a, b) => (a.code > b.code ? 1 : -1));
    device.schema = await this.getDeviceSchema(deviceID, device);
    const oldDevice = this.getDevice(deviceID);
    if (oldDevice) {
      this.devices.splice(this.devices.indexOf(oldDevice), 1);
    }
    this.devices.push(device);
    return device;
  }

  async getDeviceInfo(deviceID, opts) {
    return this.api.get(`/v1.0/devices/${deviceID}`, null, opts);
  }

  /**
   * The cloud shadow carries the current value of every datapoint, including the
   * registers the status endpoint leaves out — a meter's lifetime `ele`, its
   * `cost` and `balance_energy`. The status endpoint (`/v1.0/devices/{id}`)
   * reports only the DPs the device actively pushes, so a register it never
   * pushes is invisible unless it is read here. Returned in the `{code, value}`
   * shape the mapper consumes.
   */
  async getShadowProperties(deviceID) {
    const res = await this.api.get(
      `/v2.0/cloud/thing/${deviceID}/shadow/properties`,
      null,
      { suppressErrorLog: true },
    );
    const props =
      (res && res.success !== false && res.result && res.result.properties) || [];
    return props
      .filter((p) => p && p.code !== undefined)
      .map((p) => ({ code: p.code, value: p.value }));
  }

  /**
   * The live status list with the energy registers it omits prepended from the
   * cloud shadow — a meter's lifetime `ele` is never in the status list, so a
   * reader that only has the list sees `add_ele` (a few counts) and mistakes it
   * for the total. Prepending keeps a live reading of the same DP winning in the
   * mapper, which applies the last value it sees.
   *
   * Only energy registers are folded in: the shadow carries the whole datapoint
   * set, and pulling all of it in would churn state the status path owns.
   */
  async withWithheldEnergyRegisters(deviceID, liveStatus) {
    const status = liveStatus || [];
    let withheld = [];
    try {
      const seen = new Set(status.map((s) => s.code));
      withheld = (await this.getShadowProperties(deviceID)).filter(
        (s) => ENERGY_FORCE_CODES.has(s.code) && !seen.has(s.code),
      );
    } catch (_) {
      /* the shadow is best-effort; the live status stands on its own */
    }
    return withheld.length ? withheld.concat(status) : status;
  }

  /**
   * Re-read every device's current status and merge it into `this.devices`,
   * emitting a DEVICE_STATUS_UPDATE only for the devices whose values changed.
   *
   * The push channels (cloud MQTT, LAN sockets) deliver changes, but if one
   * drops a message nothing re-reads the device and the hub's copy goes stale
   * until the plugin is restarted. This is the read that closes that gap.
   * Subclasses override `fetchDeviceStatuses` with the cheapest list call their
   * project kind offers; the base has none.
   */
  async refreshAllDeviceStatus({ skipIds } = {}) {
    const fresh = await this.fetchDeviceStatuses();
    return this.applyFreshStatuses(fresh, skipIds);
  }

  /** The authoritative status list call. Overridden per project kind. */
  async fetchDeviceStatuses() {
    return [];
  }

  /**
   * Merge fresh `{id, status, online}` records into the known devices. Emits the
   * full fresh status array (not just the changed items) so the downstream
   * mapper sees the same complete picture a push message would have given it.
   */
  applyFreshStatuses(fresh, skipIds) {
    let devices = 0;
    let changed = 0;
    for (const record of fresh || []) {
      if (!record || !record.id) continue;
      if (skipIds && skipIds.has(record.id)) continue;
      const device = this.getDevice(record.id);
      if (!device) continue;
      devices += 1;
      const status = Array.isArray(record.status) ? record.status : [];
      if (this._mergeStatus(device, status, record.online)) {
        changed += 1;
        this.emit(Events.DEVICE_STATUS_UPDATE, device, status);
      }
    }
    return { devices, changed };
  }

  /** Fold a fresh status list into the device's cached one; true if it moved. */
  _mergeStatus(device, status, online) {
    let changed = false;
    if (typeof online === "boolean" && device.online !== online) {
      device.online = online;
      changed = true;
    }
    if (!Array.isArray(device.status)) device.status = [];
    for (const item of status) {
      if (!item || item.code === undefined) continue;
      const existing = device.status.find((s) => s.code === item.code);
      if (!existing) {
        device.status.push({ code: item.code, value: item.value });
        changed = true;
      } else if (existing.value !== item.value) {
        existing.value = item.value;
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Re-read a single device's status. Used right after we command it, so our own
   * action reconciles its result even when the push echo does not arrive.
   */
  async refreshDeviceState(deviceID) {
    const res = await this.getDeviceInfo(deviceID);
    if (!res || res.success === false || !res.result) {
      return { refreshed: false, changed: 0 };
    }
    const r = this.applyFreshStatuses([
      { id: deviceID, status: res.result.status || [], online: res.result.online },
    ]);
    return { refreshed: true, changed: r.changed };
  }

  async getDeviceSchema(deviceID, device = null) {
    // suppressErrorLog: failure is expected for devices that refuse the specs
    // API — getDeviceSchema logs at debug and builds a fallback schema itself.
    const res = await this.api.get(`/v1.0/devices/${deviceID}/specifications`, null, {
      suppressErrorLog: true,
    });
    if (res.success === false) {
      // Expected for devices that refuse the specifications API (e.g. Magic S1).
      // The fallback schema is the designed path — log at debug to avoid noise.
      this.log.debug(
        "Get device specification failed. devId = %s, code = %s, msg = %s",
        deviceID,
        res.code,
        res.msg,
      );
      const fallback = {};
      for (const entry of this.buildFallbackSchema(device)) fallback[entry.code] = entry;
      // Camera models such as the Magic S1 refuse /specifications but still
      // publish a complete DP model through /v2.0/cloud/thing/{id}/model. Fold
      // it in read-only here too, otherwise the fallback would hide every DP
      // the category table does not happen to name.
      await this.mergeModelSchema(deviceID, fallback);
      return Object.values(fallback).sort((a, b) => (a.code > b.code ? 1 : -1));
    }

    const schemas = new Map();
    for (const { code, type, values } of [
      ...(res.result.status || []),
      ...(res.result.functions || []),
    ]) {
      if (schemas[code]) continue;

      const read =
        (res.result.status || []).find((s) => s.code === code) !== undefined;
      const write =
        (res.result.functions || []).find((s) => s.code === code) !== undefined;
      let mode = "rw";
      if (read && write) mode = "rw";
      else if (read && !write) mode = "ro";
      else if (!read && write) mode = "wo";

      try {
        const property = JSON.parse(values);
        schemas[code] = { code, mode, type, property };
      } catch (_) { /* invalid property JSON — skip */ }
    }

    // The specifications endpoint lists only the DPs the device actively
    // reports; a meter's lifetime register (`ele`) is absent from it, while the
    // cloud-thing model carries every datapoint with its unit and scale. Fold in
    // the missing codes so the mapper can scale them (an unscaled 3350001 would
    // display as 3350001 kWh instead of 3350.001).
    await this.mergeModelSchema(deviceID, schemas);

    return Object.values(schemas).sort((a, b) => (a.code > b.code ? 1 : -1));
  }

  /**
   * Add the datapoints the specifications response omitted, taken from the
   * cloud-thing model (its `typeSpec` carries unit, scale and range). Entries
   * added here are marked read-only: only the specs response can declare a code
   * writable, so this stays display-only.
   */
  async mergeModelSchema(deviceID, schemas) {
    try {
      const res = await this.api.get(`/v2.0/cloud/thing/${deviceID}/model`, null, {
        suppressErrorLog: true,
      });
      if (!res || res.success === false || !res.result) return;
      for (const entry of dpsToSchema(extractDps(res.result))) {
        if (!schemas[entry.code]) schemas[entry.code] = { ...entry, mode: "ro" };
      }
    } catch (_) {
      /* the model is optional; the specs-derived schema stands on its own */
    }
  }

  // buildFallbackSchema produces a best-effort schema for devices whose
  // specifications endpoint is unavailable. Read-only entries are derived from
  // the DPs the device actually reports; known-writable codes come from the
  // category table above. Duplicates keep the most useful (rw) mode.
  buildFallbackSchema(device) {
    if (!device) return [];

    const schemas = new Map();
    const categoryDefaults = CATEGORY_FALLBACK_SCHEMAS[device.category] || [];

    for (const dp of categoryDefaults) {
      schemas[dp.code] = { code: dp.code, mode: "rw", type: dp.type, property: dp.property || {} };
    }

    for (const s of device.status || []) {
      if (schemas[s.code]) continue;
      const type = typeof s.value === "number" ? "Integer" : typeof s.value === "boolean" ? "Boolean" : "String";
      schemas[s.code] = { code: s.code, mode: "ro", type, property: {} };
    }

    return Object.values(schemas).sort((a, b) => (a.code > b.code ? 1 : -1));
  }

  async getInfraredRemotes(infraredID) {
    return this.api.get(`/v2.0/infrareds/${infraredID}/remotes`);
  }

  async getInfraredKeys(infraredID, remoteID) {
    return this.api.get(
      `/v2.0/infrareds/${infraredID}/remotes/${remoteID}/keys`,
    );
  }

  async getInfraredACStatus(infraredID, remoteID) {
    return this.api.get(
      `/v2.0/infrareds/${infraredID}/remotes/${remoteID}/ac/status`,
    );
  }

  async getInfraredDIYKeys(infraredID, remoteID) {
    return this.api.get(
      `/v2.0/infrareds/${infraredID}/remotes/${remoteID}/learning-codes`,
    );
  }

  async updateInfraredRemotes(allDevices) {
    const irDevices = allDevices.filter((device) => isIRControlHub(device));
    for (const irDevice of irDevices) {
      const res = await this.getInfraredRemotes(irDevice.id);
      if (!res.success) {
        this.log.warn(
          "Get infrared remotes failed. deviceId = %d, code = %s, msg = %s",
          irDevice.id,
          res.code,
          res.msg,
        );
        continue;
      }

      for (const { category_id, remote_id } of res.result) {
        const subDevice = allDevices.find((d) => d.id === remote_id);
        if (!subDevice) continue;

        subDevice.parent_id = irDevice.id;
        subDevice.schema = [];

        const keysRes = await this.getInfraredKeys(irDevice.id, subDevice.id);
        if (!keysRes.success) {
          this.log.warn(
            "Get infrared remote keys failed. deviceId = %d, code = %s, msg = %s",
            subDevice.id,
            keysRes.code,
            keysRes.msg,
          );
          continue;
        }
        subDevice.remote_keys = keysRes.result;

        if (subDevice.category === "infrared_ac") {
          const acRes = await this.getInfraredACStatus(
            irDevice.id,
            subDevice.id,
          );
          if (acRes.success) {
            subDevice.status = Object.entries(acRes.result).map(
              ([key, value]) => ({ code: key, value }),
            );
          }
        } else if (category_id === 999) {
          const diyRes = await this.getInfraredDIYKeys(
            irDevice.id,
            subDevice.id,
          );
          if (diyRes.success && subDevice.remote_keys) {
            for (const key of subDevice.remote_keys.key_list || []) {
              const item = (diyRes.result || []).find(
                (i) => i.id === key.key_id && i.key === key.key,
              );
              if (item) key.learning_code = item.code;
            }
          }
        }
      }
    }
  }

  async sendInfraredCommands(
    infraredID,
    remoteID,
    category_id,
    remote_index,
    key,
    key_id,
  ) {
    return this.api.post(
      `/v2.0/infrareds/${infraredID}/remotes/${remoteID}/raw/command`,
      {
        category_id,
        remote_index,
        key,
        key_id,
      },
    );
  }

  async sendInfraredACCommands(infraredID, remoteID, power, mode, temp, wind) {
    const commands = power === 1 ? { power, mode, temp, wind } : { power };
    return this.api.post(
      `/v2.0/infrareds/${infraredID}/air-conditioners/${remoteID}/scenes/command`,
      commands,
    );
  }

  async sendCommands(deviceID, commands, options = {}) {
    const res = await this.api.post(`/v1.0/devices/${deviceID}/commands`, {
      commands,
    });
    // The account device list often reports the legacy DP spelling while the
    // hardware only accepts the v1/v2 suffix (Smart Life itself writes
    // bright_value_v2 on these bulbs). A 2008 rejection is the only evidence
    // available at write time, so try the equivalent code once before giving
    // up. No retry loop: a genuinely unsupported value must stay a failure.
    if (!options.variantRetried && res && res.success === false && res.code === 2008) {
      const variants = withVariantCodes(commands);
      if (variants) {
        this.log.debug(
          "Command code rejected for %s, retrying with DP variants: %s",
          deviceID,
          variants.map((c) => c.code).join(","),
        );
        return this.sendCommands(deviceID, variants, { variantRetried: true });
      }
    }
    return res && res.result;
  }

  async onMQTTMessage(topic, protocol, message) {
    switch (protocol) {
      case TuyaMQTTProtocol.DEVICE_STATUS_UPDATE: {
        const { devId, status } = message;
        const device = this.getDevice(devId);
        if (!device) {
          this.log.warn(
            "MQTT status update for unknown device: devId=%s (not yet fetched?)",
            devId,
          );
          return;
        }
        for (const item of device.status) {
          const _item = status.find((s) => s.code === item.code);
          if (!_item) {
            // Clear transient camera/doorbell DPs that are absent from this
            // update. These DPs only appear when an event is active; when
            // absent, the event has ended but device.status retains the old
            // value indefinitely, causing perpetual motion/doorbell state.
            if (isMotionEventDp(item.code)) {
              item.value = "";
            }
            continue;
          }
          item.value = _item.value;
        }
        // Add new DPs from the MQTT update that aren't yet in device.status
        // (e.g. initiative_message, or movement_detect_pic arriving for the
        // first time on a doorbell device whose initial status snapshot didn't
        // include it). Without this, transient DPs never enter device.status
        // and the auto-reset motion logic in mapTuyaStatusToDoimusState can't
        // detect them.
        for (const newItem of status) {
          if (!device.status.some((s) => s.code === newItem.code)) {
            device.status.push({ code: newItem.code, value: newItem.value });
          }
        }
        this.log.debug(`MQTT status update: devId=${devId} status=${JSON.stringify(status)}`);
        this.emit(Events.DEVICE_STATUS_UPDATE, device, status);
        break;
      }
      case TuyaMQTTProtocol.DEVICE_INFO_UPDATE: {
        const { bizCode, bizData, devId } = message;
        if (bizCode === "bindUser") {
          const { ownerId } = bizData;
          if (!this.ownerIDs.includes(ownerId)) {
            this.log.warn(
              "Update devId = %s not included in your ownerIDs. Skip.",
              devId,
            );
            return;
          }
          await new Promise((r) => setTimeout(r, 10000));
          if (!this.mq.running) return; // plugin stopped during delay
          const device = await this.updateDevice(devId);
          if (!device) return;
          this.mq.start();
          this.emit(Events.DEVICE_ADD, device);
        } else if (bizCode === "nameUpdate") {
          const device = this.getDevice(devId);
          if (!device) return;
          device.name = bizData.name;
          this.emit(Events.DEVICE_INFO_UPDATE, device, bizData);
        } else if (bizCode === "online" || bizCode === "offline") {
          const device = this.getDevice(devId);
          if (!device) return;
          device.online = bizCode === "online";
          this.emit(Events.DEVICE_INFO_UPDATE, device, bizData);
        } else if (bizCode === "delete") {
          const { ownerId } = bizData;
          if (!this.ownerIDs.includes(ownerId)) return;
          const device = this.getDevice(devId);
          if (!device) return;
          this.devices.splice(this.devices.indexOf(device), 1);
          this.emit(Events.DEVICE_DELETE, devId);
        }
        break;
      }
      default:
        this.log.warn(
          "Unhandled mqtt message: protocol = %s, message = %o",
          protocol,
          message,
        );
        break;
    }
  }
}

TuyaDeviceManager.Events = Events;
module.exports = TuyaDeviceManager;
