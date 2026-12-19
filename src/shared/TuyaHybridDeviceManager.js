// SPDX-License-Identifier: MIT
//
// Ported from homebridge-tuya-platform (MIT) — https://github.com/0x5e/homebridge-tuya-platform
// Copyright (c) 2014-2021 Tuya Inc.
// Modified for Doimus: The upstream's home and custom device managers were carried across from TypeScript to JavaScript and merged for the Doimus plugin lifecycle.
//
// Full attribution and the upstream licence text: see NOTICE.

const TuyaDeviceManager = require("./TuyaDeviceManager");

class TuyaHybridDeviceManager extends TuyaDeviceManager {
  constructor(cloudDM, localDM, debugMode = false) {
    super(cloudDM.api, debugMode);
    this.cloudDM = cloudDM;
    this.localDM = localDM;
    this._forwardEvents(cloudDM);
    this._forwardEvents(localDM);
  }

  _forwardEvents(dm) {
    for (const evt of Object.values(TuyaDeviceManager.Events)) {
      dm.on(evt, (...args) => this.emit(evt, ...args));
    }
  }

  get devices() {
    const seen = new Set();
    const merged = [];
    for (const device of this.localDM.devices) {
      merged.push(device);
      seen.add(device.id);
    }
    for (const device of this.cloudDM.devices) {
      if (!seen.has(device.id)) {
        merged.push(device);
        seen.add(device.id);
      }
    }
    return merged;
  }

  /**
   * The base constructor assigns `this.devices = []`. This class computes
   * `devices` from the two managers it wraps, and a class body is strict mode,
   * so that assignment would throw a TypeError — which is exactly what stopped
   * hybrid mode from ever coming up. Swallow it: the merged view is the truth.
   */
  set devices(_devices) {
    /* derived below; nothing to store */
  }

  async pullDevices() {
    await Promise.all([
      this.cloudDM.pullDevices(),
      this.localDM.pullDevices(),
    ]);
    this._enrichLocalFromCloud();
    return this.devices;
  }

  _enrichLocalFromCloud() {
    for (const cloudDev of this.cloudDM.devices) {
      const localDev = this.localDM.getDevice(cloudDev.id);
      if (localDev && cloudDev.local_key) {
        // The local layer reads `local_key` and `version`. Assigning camelCase
        // copies of the same names handed it nothing, so hybrid mode could not
        // borrow the cloud's keys — which is the whole reason the mode exists.
        if (!localDev.local_key) {
          localDev.local_key = cloudDev.local_key;
        }
        if ((!localDev.version || localDev.version === "auto") && cloudDev.local_version) {
          localDev.version = cloudDev.local_version;
        }
      }
    }
  }

  getDevice(deviceID) {
    return this.localDM.getDevice(deviceID) || this.cloudDM.getDevice(deviceID);
  }

  async sendCommands(deviceID, commands) {
    const localDev = this.localDM.getDevice(deviceID);
    const isLocal = localDev && localDev.online;
    if (isLocal) {
      try {
        return await this.localDM.sendCommands(deviceID, commands);
      } catch (e) {
        this.log.warn(`Local command failed for ${deviceID}, falling back to cloud: ${e.message}`);
      }
    }
    return this.cloudDM.sendCommands(deviceID, commands);
  }

  /**
   * Refresh over the LAN where a connection is live, then ask the cloud for the
   * rest. The cloud pass skips devices the local layer just served so a
   * LAN-reachable device is not read twice; cloud-only devices still get their
   * status from the API, which is the only path that reaches them.
   */
  async refreshAllDeviceStatus() {
    let local = { devices: 0, changed: 0 };
    try {
      local = await this.localDM.refreshAllDeviceStatus();
    } catch (e) {
      this.log.warn(`Local refresh failed: ${e.message}`);
    }

    const skipIds = new Set();
    if (this.localDM.localDevices) {
      for (const [id, connection] of this.localDM.localDevices) {
        if (connection && connection.connected) skipIds.add(id);
      }
    }

    let cloud = { devices: 0, changed: 0 };
    try {
      cloud = await this.cloudDM.refreshAllDeviceStatus({ skipIds });
    } catch (e) {
      this.log.warn(`Cloud refresh failed: ${e.message}`);
    }

    return {
      devices: local.devices + cloud.devices,
      changed: local.changed + cloud.changed,
    };
  }

  /** Local first, cloud only when no live LAN connection can answer. */
  async refreshDeviceState(deviceID) {
    const localDev = this.localDM.getDevice(deviceID);
    if (localDev) {
      const r = await this.localDM.refreshDeviceState(deviceID);
      if (r.refreshed) return r;
    }
    return this.cloudDM.refreshDeviceState(deviceID);
  }

  stop() {
    this.cloudDM.stop();
    this.stopLocalDevices();
  }

  /** The hub tears the local layer down by this name; keep it reachable here. */
  stopLocalDevices() {
    if (this.localDM.stopLocalDevices) {
      this.localDM.stopLocalDevices();
    }
  }
}

module.exports = TuyaHybridDeviceManager;
