const TuyaDeviceManager = require("../../shared/TuyaDeviceManager");

class TuyaHomeDeviceManager extends TuyaDeviceManager {
  constructor(api, debug = false) {
    super(api, debug);
    // Tuya Smart Home projects use MQTT v2.0 encryption (AES-128-GCM).
    // v1.0 (AES-128-ECB) was deprecated by Tuya in 2025.
    this.mq.version = "2.0";
  }

  async getHomeList() {
    return this.api.get(`/v1.0/users/${this.api.tokenInfo.uid}/homes`);
  }

  async getHomeDeviceList(homeID) {
    return this.api.get(`/v1.0/homes/${homeID}/devices`);
  }

  /**
   * One list call per home carries every device's current status — the same
   * call the initial load uses, so a refresh is a restart minus the reconnect.
   */
  async fetchDeviceStatuses() {
    const out = [];
    for (const homeID of this.ownerIDs || []) {
      const res = await this.getHomeDeviceList(homeID);
      if (!res || res.success === false) continue;
      for (const d of res.result || []) {
        if (d && d.id) out.push({ id: d.id, status: d.status || [], online: d.online });
      }
    }
    return out;
  }

  async updateDevices(homeIDList) {
    let devices = [];
    for (const homeID of homeIDList) {
      const res = await this.getHomeDeviceList(homeID);
      devices = devices.concat(
        (res.result || []).map((obj) => {
          const device = Object.assign({}, obj);
          device.status.sort((a, b) => (a.code > b.code ? 1 : -1));
          return device;
        }),
      );
    }

    if (devices.length === 0) return [];

    for (const device of devices) {
      device.schema = await this.getDeviceSchema(device.id, device);
    }

    this.devices = devices;
    return devices;
  }

  async getSceneList(homeID) {
    const res = await this.api.get(`/v1.1/homes/${homeID}/scenes`);
    if (res.success === false) {
      this.log.warn(
        "Get scene list failed. homeId = %d, code = %s, msg = %s",
        homeID,
        res.code,
        res.msg,
      );
      return [];
    }

    const scenes = [];
    for (const { scene_id, name, enabled, status } of res.result || []) {
      if (enabled !== true || status !== "1") continue;
      const scene = {
        id: scene_id,
        uuid: scene_id,
        name,
        owner_id: homeID.toString(),
        product_id: "scene",
        category: "scene",
        schema: [],
        status: [],
        online: true,
      };
      scene.status.sort((a, b) => (a.code > b.code ? 1 : -1));
      scenes.push(scene);
    }
    return scenes;
  }

  async executeScene(homeID, sceneID) {
    return this.api.post(`/v1.0/homes/${homeID}/scenes/${sceneID}/trigger`);
  }
}

module.exports = TuyaHomeDeviceManager;
