const TuyaDeviceManager = require('../shared/TuyaDeviceManager');
const TuyaDiscovery = require('./TuyaDiscovery');
const LocalDevice = require('./LocalDevice');
const { detectProtocol } = require('./protocol-detect');
const { buildFromDpModel } = require('../dp/to-schema');
const { localKeyBuffer } = require('./key');
const { mapStateToDps } = require('../shared/state-mapper');
const { isCameraDevice, HUB_CATEGORIES } = require('../shared/plugin-utils');
const { GATEWAY_CANDIDATES } = require('./lan-scan');
const { ENERGY_FORCE_CODES } = require('../shared/energy-registers');
const { CHILD_ID } = require('./protocol/ChildPayloadUtility');

/**
 * Whether an address is on the local network. A provisioned device's `ip` is
 * whatever the cloud reported — for anything the LAN scan did not match, that is
 * the WAN address, and the account lists one for every device, Zigbee included.
 */
function isLocalAddress(ip) {
  if (!ip) return false;
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!parts) return true; // a hostname, which the user configured themselves
  const first = Number(parts[1]);
  const second = Number(parts[2]);
  return (
    first === 10 ||
    first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

const DEFAULT_DP_MAP = {
  switch_1: 1,
  switch_2: 2,
  switch_3: 3,
  switch_4: 4,
  bright_value: 2,
  bright_value_v2: 22,
  temp_value: 3,
  temp_value_v2: 23,
  work_mode: 2,
  colour_data: 5,
  colour_data_v2: 24,
  switch_led: 1,
  countdown_1: 9,
};

// How long a connection is left alone before its sub-devices are asked about.
// The ordinary state query goes first: it is the one frame every device
// understands, and a gateway handed a sub-device frame as the first message
// after the handshake closes the connection rather than answering it.
const CHILD_ANNOUNCE_DELAY_MS = 1500;

class LocalDeviceManager extends TuyaDeviceManager {
  constructor(localConfig, debug = false, logFn, refetchDevice = null) {
    const stubApi = {
      log: () => {},
      get: async () => ({ success: false }),
      post: async () => ({ success: false }),
    };
    super(stubApi, debug);
    this.localConfig = localConfig || {};
    // Per-device schema overrides, which is what the mapping engine consults.
    // They travel with the local config because this layer has no options object
    // of its own to look them up in.
    this.deviceOverrides = this.localConfig.deviceOverrides || [];
    // Optional cloud hook: given a device id, returns that device's current
    // credentials ({local_key, ip, node_id}) or null. The local layer never
    // reaches the cloud itself — without this it simply behaves as it always has.
    this.refetchDevice = refetchDevice;
    this.debug = debug;
    this.log = new (require('../shared/Logger').PrefixLogger)(
      logFn || console.log,
      'LocalDeviceManager',
      debug,
    );
    this.discovery = new TuyaDiscovery(this.log, debug);
    this.localDevices = new Map();
    this.discoveredDevices = new Map();
    this._hubChildren = new Map();
    this._discoveryTimer = null;
    this._discoveryPhaseActive = false;

    this.discovery.on('discover', (result) => this._onDiscovered(result));
  }

  async pullDevices() {
    // Rediscovery re-runs this whole path. The dedupe set is per-pass — devices
    // are matched by id anyway — so clearing it here stops it growing for as
    // long as the plugin lives.
    this.discoveredDevices.clear();
    this.initLocalDevices();
    await this._startDiscoveryPhase();
    this.connectAllDevices();
    this._scheduleRediscovery();
    return this.devices;
  }

  _scheduleRediscovery() {
    const interval = this.localConfig.rediscoverInterval;
    if (!interval || interval <= 0) return;
    // A pull outside this timer's own flow (the boot-time
    // auto-scan re-pulls once the sweep has matched addresses)
    // would leave the previous timer armed and stack two loops.
    if (this._rediscoveryTimer) clearTimeout(this._rediscoveryTimer);
    this._rediscoveryTimer = setTimeout(() => {
      this.log.info('Rediscovering devices...');
      this.pullDevices();
    }, interval * 1000);
  }

  initLocalDevices() {
    // Devices provisioned by the account link (local key + DP model from the
    // sharing gateway) come first: they need no hand configuration.
    for (const p of this.localConfig.provisioned || []) {
      this._registerDeviceConfig({
        id: p.id,
        key: p.local_key || p.key,
        ip: p.ip,
        port: p.port,
        version: p.version,
        name: p.name,
        category: p.category,
        productId: p.product_id,
        dpModel: p.dpModel,
        node_id: p.node_id,
      });
    }
    const devices = this.localConfig.devices || [];
    for (const cfg of devices) {
      this._registerDeviceConfig(cfg);
    }
    this._wireChildren();
    if (this.localConfig.autoDiscoverDevices !== false) {
      this.discovery.start();
    }
  }

  /**
   * Point every sub-device at the gateway that can reach it.
   *
   * A sub-device carries no address and no key — the account reports the
   * gateway's WAN address for it, which is useless on the LAN. Everything for
   * it travels over the gateway's connection, tagged with its id.
   */
  _wireChildren() {
    const children = this.devices.filter((d) => d.isChild);
    if (children.length === 0) return;

    // A sub-device is handed its gateway's local key by the app, so a shared key
    // is the authoritative way to say which gateway serves it. The category
    // string is only a hint: relying on it alone left every child unconnected
    // whenever an account spelled the category in a way we do not enumerate.
    const candidates = this.devices.filter((d) => !d.isChild && d.local_key);
    const hubs = candidates.filter((d) => HUB_CATEGORIES.has(d.category));
    const gatewayFor = (child) => {
      const byKey = candidates.find((d) => d.local_key === child.local_key);
      if (byKey) return byKey;
      return hubs.find((d) => d.ip) || hubs[0] || null;
    };

    let wired = 0;
    for (const child of children) {
      const hub = gatewayFor(child);
      if (!hub) continue;
      child.parent_id = hub.id;
      const ids = this._hubChildren.get(hub.id) || [];
      ids.push(child.id);
      this._hubChildren.set(hub.id, ids);
      wired += 1;
    }

    if (wired === 0) {
      this.log.warn(
        `${children.length} sub-device(s) found, but no gateway in this account can host them`,
      );
      return;
    }
    const names = [...this._hubChildren.keys()]
      .map((id) => (this.getDevice(id) || {}).name)
      .filter(Boolean)
      .join(', ');
    this.log.info(`${wired} sub-device(s) reachable through ${names}`);
  }

  _hubOf(device) {
    if (!device || !device.isChild || !device.parent_id) return null;
    return this.getDevice(device.parent_id);
  }

  /**
   * Whether this device is a Zigbee gateway.
   *
   * The account says so either by listing sub-devices behind it or by its
   * category; both are hints, and getting it wrong only changes which protocols
   * are tried first, so either is enough.
   */
  _isGateway(device) {
    return !!device && (this._hubChildren.has(device.id) || HUB_CATEGORIES.has(device.category));
  }

  _childOf(hubId, childId) {
    const ids = this._hubChildren.get(hubId) || [];
    const wired = ids.find((id) => id === childId);
    return (wired && this.getDevice(wired)) ||
      this.devices.find((d) => d.isChild && d.node_id === childId) ||
      null;
  }

  stopLocalDevices() {
    this.discovery.stop();
    for (const [id, device] of this.localDevices) {
      device.disconnect();
    }
    this.localDevices.clear();
    // The discovery dedupe set belongs to the run being torn down; releasing it
    // here stops it surviving into every later rediscovery.
    this.discoveredDevices.clear();
    if (this._discoveryTimer) {
      clearTimeout(this._discoveryTimer);
      this._discoveryTimer = null;
    }
    if (this._rediscoveryTimer) {
      clearTimeout(this._rediscoveryTimer);
      this._rediscoveryTimer = null;
    }
  }

  _registerDeviceConfig(cfg) {
    cfg.id = cfg.tuyaDeviceId || cfg.id;
    cfg.key = cfg.tuyaKey || cfg.key;
    cfg.version = cfg.protocolVersion || cfg.version;
    // A config entry without an id is a leftover template (the settings UI can
    // leave a bare `{ dpMapping: {} }` behind). Registering it creates a device
    // with id undefined, which getDevice(undefined) can hand out for any
    // unknown child frame and which the hub cannot map back to a device.
    if (!cfg.id) {
      this.log.warn("Ignoring a local device entry with no id");
      return;
    }
    const existing = this.devices.find((d) => d.id === cfg.id);
    if (existing) return;

    const device = this._buildTuyaDevice(cfg);

    // A sub-device can be reported with a uuid and no node id. The app uses the
    // uuid as the child id in that case, and so must we — otherwise it is not
    // recognised as a child at all and gets dialled at the gateway's address.
    const nodeId = cfg.node_id || cfg.nodeId || cfg.uuid;
    if (nodeId && CHILD_ID.test(nodeId)) {
      // Zigbee gear behind a gateway: no address and no key of its own.
      device.node_id = nodeId;
      device.isChild = true;
    }

    this.devices.push(device);
    this.emit(TuyaDeviceManager.Events.DEVICE_ADD, device);
  }

  _buildTuyaDevice(cfg) {
    let schema;
    let dpMap = null;
    if (cfg.dpModel && (cfg.dpModel.dps || []).length > 0) {
      // Authoritative DP model for this device (from the account link).
      const built = buildFromDpModel(cfg.dpModel);
      schema = built.schema;
      dpMap = built.dpMap;
    } else {
      const dpMapping = cfg.dpMapping || DEFAULT_DP_MAP;
      const switchCount = cfg.switchCount || 1;
      schema = cfg.schema || this._buildSyntheticSchema(cfg, dpMapping, switchCount);
    }

    const device = {
      id: cfg.id,
      name: cfg.name || cfg.id,
      local_key: cfg.key,
      ip: cfg.ip,
      // Whether that address was found on the wire or merely came from the
      // cloud (which only ever knows the WAN one). Dropping this made every
      // report claim a device had no LAN address even when it had just been
      // matched to one.
      lanMatched: !!cfg.lanMatched,
      version: cfg.version || 'auto',
      online: false,
      category: cfg.category || 'switch',
      product_id: cfg.productId || '',
      schema,
      status: schema.map((s) => ({
        code: s.code,
        value: s.type === 'Boolean' ? false : s.type === 'Integer' ? 0 : '',
      })),
    };
    if (dpMap) device.dpMap = dpMap;
    if (cfg.port) device.port = cfg.port;
    device.status.sort((a, b) => (a.code > b.code ? 1 : -1));

    return device;
  }

  _buildSyntheticSchema(device, dpMapping, switchCount) {
    const schema = [];

    const codeToDp = {};
    const dpToCode = {};
    for (const [code, dp] of Object.entries(dpMapping)) {
      codeToDp[code] = dp;
      dpToCode[dp] = code;
    }

    if (dpMapping.switch_1 || dpMapping.switch_led) {
      const switchCode = dpMapping.switch_led ? 'switch_led' : 'switch_1';
      schema.push({
        code: switchCode,
        mode: 'rw',
        type: 'Boolean',
        property: {},
      });
    }

    for (let i = 2; i <= switchCount; i++) {
      const code = `switch_${i}`;
      if (dpMapping[code]) {
        schema.push({
          code,
          mode: 'rw',
          type: 'Boolean',
          property: {},
        });
      }
    }

    if (dpMapping.bright_value || dpMapping.bright_value_v2) {
      const code = dpMapping.bright_value_v2 ? 'bright_value_v2' : 'bright_value';
      schema.push({
        code,
        mode: 'rw',
        type: 'Integer',
        property: { min: 0, max: 1000, scale: 0 },
      });
    }

    if (dpMapping.temp_value || dpMapping.temp_value_v2) {
      const code = dpMapping.temp_value_v2 ? 'temp_value_v2' : 'temp_value';
      schema.push({
        code,
        mode: 'rw',
        type: 'Integer',
        property: { min: 0, max: 1000, scale: 0 },
      });
    }

    if (dpMapping.work_mode) {
      schema.push({
        code: 'work_mode',
        mode: 'rw',
        type: 'Enum',
        property: { range: ['white', 'colour', 'scene', 'music'] },
      });
    }

    if (dpMapping.colour_data || dpMapping.colour_data_v2) {
      const code = dpMapping.colour_data_v2 ? 'colour_data_v2' : 'colour_data';
      schema.push({
        code,
        mode: 'rw',
        type: 'Json',
        property: {},
      });
    }

    if (dpMapping.countdown_1) {
      schema.push({
        code: 'countdown_1',
        mode: 'rw',
        type: 'Integer',
        property: { min: 0, max: 86400, scale: 0 },
      });
    }

    schema.sort((a, b) => a.code > b.code ? 1 : -1);
    return schema;
  }

  _buildLocalDevice(device, version, withHandlers = true) {
    // The dp ids the account knows are exactly what a device22 query has to
    // name, so they travel with the device.
    const dps = (device.dpModel && device.dpModel.dps) || [];
    const localDevice = new LocalDevice({
      id: device.id,
      key: localKeyBuffer(device.local_key) || Buffer.alloc(0),
      ip: device.ip,
      port: device.port,
      version,
      name: device.name,
      device22: device.device22 !== undefined ? device.device22 : !!this.localConfig.device22,
      dpsToRequest: dps.map((d) => d.dpId),
      forceDps: dps.filter((d) => ENERGY_FORCE_CODES.has(d.code)).map((d) => d.dpId),
      debug: this.debug,
      log: this.log,
    });
    if (withHandlers) this._attachLocalHandlers(device, localDevice);
    return localDevice;
  }

  _attachLocalHandlers(device, localDevice) {
    const deviceID = device.id;
    // A version we were handed (by a scan, or by configuration) is a guess
    // until the device answers on it. Distinguishing the two failures matters:
    // a device that never accepts the socket is simply offline, but a device
    // that accepts it and then goes quiet is the wrong protocol, and only
    // re-detecting gets out of that.
    let reachedSocket = false;
    let answered = false;

    localDevice.on('socketConnect', () => {
      reachedSocket = true;
    });

    localDevice.on('connect', () => {
      reachedSocket = true;
      device.online = true;
      this.emit(TuyaDeviceManager.Events.DEVICE_INFO_UPDATE, device, { online: true });
      clearTimeout(device._announceTimer);
      device._announceTimer = setTimeout(() => {
        device._announceTimer = null;
        if (localDevice.connected) this._announceChildren(device, localDevice);
      }, this._announceDelay());
    });

    localDevice.on('disconnect', () => {
      clearTimeout(device._announceTimer);
      device._announceTimer = null;
      device.online = false;
      this.emit(TuyaDeviceManager.Events.DEVICE_INFO_UPDATE, device, { online: false });
      for (const childId of this._hubChildren.get(device.id) || []) {
        const child = this.getDevice(childId);
        if (!child) continue;
        child.online = false;
        this.emit(TuyaDeviceManager.Events.DEVICE_INFO_UPDATE, child, { online: false });
      }
      if (reachedSocket && !answered) this._protocolGuessFailed(device, localDevice);
      reachedSocket = false;
      answered = false;
    });

    localDevice.on('change', (changed) => {
      answered = true;
      this._applyStatus(device, changed);
    });

    // A gateway carries its sub-devices' traffic: a frame naming one of them
    // belongs to that device, not to the gateway.
    localDevice.on('childChange', (changed, childId) => {
      answered = true;
      const child = this._childOf(device.id, childId);
      if (!child) {
        this.log.debug(`Update from unknown sub-device ${childId}`);
        return;
      }
      this._applyStatus(child, changed);
    });

    // What the gateway says it has, and what it can actually see. This is the
    // only local source of truth for a sub-device's reachability — the cloud
    // cannot know it, and a child the account never described has no device
    // object yet, so it is reported rather than invented here.
    localDevice.on('subdevices', ({ online, offline }) => {
      this.log.info(
        `Gateway "${device.name}": ${online.length} sub-device(s) online, ${offline.length} offline`,
      );
      const reported = [
        ...online.map((childId) => [childId, true]),
        ...offline.map((childId) => [childId, false]),
      ];
      for (const [childId, isOnline] of reported) {
        const child = this.devices.find((d) => d.isChild && d.node_id === childId);
        if (!child || child.online === isOnline) continue;
        child.online = isOnline;
        this.emit(TuyaDeviceManager.Events.DEVICE_INFO_UPDATE, child, { online: isOnline });
      }
    });

    localDevice.on('error', (err) => {
      this.log.warn(`Local device error ${deviceID}: ${err.message}`);
    });
  }

  /**
   * The device accepted the socket and then never answered: the protocol we
   * dialled is not the one it speaks. A version that came from a scan is only a
   * guess, so give it up and let detection find the real one — but not on the
   * first failure, because a device that has just refused one handshake keeps
   * refusing for a while, and re-detecting inside that window finds nothing.
   */
  _protocolGuessFailed(device, localDevice) {
    if (device.version !== 'auto') {
      // Twice in a row with a socket but no answer: the guess is wrong, and
      // reconnecting on it forever is what made this loop endless.
      if ((device._handshakeFailures = (device._handshakeFailures || 0) + 1) < 2) return;
      this.log.warn(
        `"${device.name}" accepted a connection on ${device.version} but never answered; re-detecting the protocol`,
      );
      // Sweeping every version is what poisons a device — it refuses further
      // handshakes for minutes after one it did not like — so a gateway, which
      // speaks 3.4 or 3.5 and never the older ones, is asked only those.
      if (this._isGateway(device)) {
        device.candidates = GATEWAY_CANDIDATES;
      }
      device.version = 'auto';
      device._handshakeFailures = 0;
      this._stopConnection(device.id, localDevice);
      this._createConnection(device.id);
      return;
    }

    // Detection has now failed too. Every version accepts the socket and stays
    // quiet — an address that is not what we think it is, so stop dialling it.
    if ((device._handshakeFailures = (device._handshakeFailures || 0) + 1) < 3) return;
    this._stopConnection(device.id, localDevice);
    // A rotated local key looks exactly like this from the outside, so before
    // giving up, ask the injected provisioning hook for the device's current
    // credentials. With no hook wired this is the old give-up path unchanged.
    if (this.refetchDevice) return this._recoverKey(device);
    this.log.warn(
      `"${device.name}" (${device.ip}) answers on no protocol; leaving it alone`,
    );
  }

  /**
   * A device that accepts the socket but never answers is what a rotated local
   * key looks like: everything we send fails to decrypt, so it stays silent on
   * every version. Re-pairing a device, or relinking the account, rotates that
   * key and only the cloud knows the new one — so ask the provisioning path for
   * the device's current credentials and dial again.
   *
   * The device is only re-dialled when the cloud reports a *different* key. If
   * it still hands back the one that just failed, the device is unreachable
   * rather than re-paired, and reconnecting on the same key would loop forever.
   */
  async _recoverKey(device) {
    const previousKey = device.local_key;
    this.log.warn(
      `"${device.name}" (${device.ip}) answers on no protocol; asking the cloud whether its local key changed`,
    );
    let fresh = null;
    try {
      fresh = await this.refetchDevice(device.id);
    } catch (e) {
      this.log.warn(`Local key re-fetch failed for "${device.name}": ${e.message}`);
    }
    if (!fresh || !fresh.local_key || fresh.local_key === previousKey) {
      this.log.warn(
        `"${device.name}" (${device.ip}) answers on no protocol; leaving it alone`,
      );
      return;
    }
    device.local_key = fresh.local_key;
    // The address and the node id travel with the key: a re-paired device may
    // have taken a new lease, and a re-joined sub-device a new node id.
    if (fresh.ip) device.ip = fresh.ip;
    if (fresh.node_id) device.node_id = fresh.node_id;
    device._handshakeFailures = 0;
    device.version = 'auto';
    this.log.info(`"${device.name}" has a new local key; reconnecting`);
    this._createConnection(device.id);
  }

  /** Drop a connection and stop its own reconnect loop. */
  _stopConnection(deviceId, localDevice) {
    this.localDevices.delete(deviceId);
    try {
      localDevice.disconnect();
    } catch (_) {
      /* already gone */
    }
  }

  /**
   * How long a connection is left to settle before its sub-devices are asked
   * about. Overridable so a test does not sit through the real delay.
   */
  _announceDelay() {
    const configured = this.localConfig.childAnnounceDelayMs;
    return configured === undefined ? CHILD_ANNOUNCE_DELAY_MS : configured;
  }

  /** The node ids of the sub-devices this device is known to carry. */
  _childNodeIds(device) {
    const childIds = this._hubChildren.get(device.id) || [];
    return childIds
      .map((childId) => (this.getDevice(childId) || {}).node_id)
      .filter(Boolean);
  }

  /** Tell the gateway about its sub-devices and ask for their current state. */
  _announceChildren(hubDevice, connection) {
    for (const childId of this._hubChildren.get(hubDevice.id) || []) {
      const child = this.getDevice(childId);
      if (!child || !child.node_id) continue;
      connection.registerChild(child.node_id);
      connection.queryStateChild(child.node_id);
    }
    // Ask every device what it has. Only a gateway answers, the question costs
    // one frame, and it is the only way to hear about a sub-device the account
    // never described — so whether this device is a gateway is not worth
    // guessing from a category string, which is what used to keep children
    // invisible whenever the account's category did not look like one.
    if (typeof connection.querySubDevices === 'function') connection.querySubDevices();
  }

  /**
   * Ask every live connection for its current state so a device we stopped
   * hearing about is re-read instead of going stale. A gateway is asked about
   * each of its children and about itself; the answers arrive through the
   * existing change/childChange handlers and are applied there, so there is
   * nothing to merge here — only the read to trigger.
   *
   * Cameras are skipped. On the local path a state query is a LAN frame to a
   * sleeping battery peephole, and a 60s sweep means a wake every minute for
   * the life of the process — the exact drain this plugin already documents
   * elsewhere ("waking both cameras on each of those flattened the peephole's
   * battery in a day"). Camera state arrives over the app broker's motion
   * events and the REST snapshot fallback instead, so nothing is lost.
   */
  async refreshAllDeviceStatus() {
    let queried = 0;
    let skipped = 0;
    for (const [id, connection] of this.localDevices) {
      if (!connection || !connection.connected) continue;
      const device = this.getDevice(id);
      if (!device) continue;
      for (const childId of this._hubChildren.get(id) || []) {
        const child = this.getDevice(childId);
        if (child && isCameraDevice(child)) {
          skipped += 1;
          continue;
        }
        if (child && child.node_id && typeof connection.queryStateChild === 'function') {
          try {
            connection.registerChild(child.node_id);
            connection.queryStateChild(child.node_id);
            queried += 1;
          } catch (e) {
            this.log.warn(`Local child query failed for "${child.name}": ${e.message}`);
          }
        }
      }
      if (this._isGateway(device) && typeof connection.querySubDevices === 'function') {
        try {
          connection.querySubDevices();
        } catch (_) {
          /* the gateway is gone; the next reconnect re-announces it */
        }
      }
      if (isCameraDevice(device)) {
        skipped += 1;
        continue;
      }
      if (this._queryDevice(device, connection)) queried += 1;
    }
    if (skipped > 0) {
      this.log.debug(`Reconcile skipped ${skipped} camera(s) to avoid waking them`);
    }
    return { devices: queried, changed: 0, skipped };
  }

  async refreshDeviceState(deviceID) {
    const device = this.getDevice(deviceID);
    if (!device) return { refreshed: false, changed: 0 };
    const hub = this._hubOf(device);
    const connection = this.localDevices.get(hub ? hub.id : deviceID);
    if (!connection || !connection.connected) return { refreshed: false, changed: 0 };
    return { refreshed: this._queryDevice(device, connection), changed: 0 };
  }

  /** Send the right read for a device: a child frame for a child, else its own. */
  _queryDevice(device, connection) {
    try {
      if (device.isChild && device.node_id && typeof connection.queryStateChild === 'function') {
        connection.registerChild(device.node_id);
        connection.queryStateChild(device.node_id);
        return true;
      }
      if (typeof connection.queryState === 'function') {
        connection.queryState();
        return true;
      }
      return false;
    } catch (e) {
      this.log.warn(`Local state query failed for "${device.name}": ${e.message}`);
      return false;
    }
  }

  _applyStatus(device, changed) {
    // The wire speaks dp ids; everything downstream speaks Tuya codes.
    const codeByDp = this._codeByDp(device);
    const status = [];
    for (const [key, value] of Object.entries(changed)) {
      const code = codeByDp[key] || key;
      status.push({ code, value });
      const statusItem = device.status.find((s) => s.code === code);
      if (statusItem) {
        statusItem.value = value;
      } else {
        device.status.push({ code, value });
      }
    }
    this.emit(TuyaDeviceManager.Events.DEVICE_STATUS_UPDATE, device, status);
  }

  _codeByDp(device) {
    if (!this._codeByDevice) this._codeByDevice = new Map();
    let map = this._codeByDevice.get(device.id);
    if (!map) {
      map = {};
      for (const [code, dp] of Object.entries(this._getDpMap(device))) {
        map[String(dp)] = code;
      }
      this._codeByDevice.set(device.id, map);
    }
    return map;
  }

  _createConnection(deviceID) {
    const device = this.getDevice(deviceID);
    if (!device) return null;

    if (this.localDevices.has(deviceID)) {
      return this.localDevices.get(deviceID);
    }

    // tinytuya refuses a device whose key is not 16 bytes before it opens a
    // socket at all (XenonDevice.py:380-385). Without the same check here the
    // key reaches AES inside the connect callback, where the throw surfaces as a
    // generic cipher error rather than "this device's key is unusable".
    if (!localKeyBuffer(device.local_key)) {
      this.log.warn(
        `"${device.name}" has no usable local key (a local key is 16 characters); not dialling it`,
      );
      return null;
    }

    if (!device.version || device.version === 'auto') {
      this._connectAutoVersion(device).catch((e) =>
        this.log.warn(`Protocol detection failed for ${deviceID}: ${e.message}`),
      );
      return null;
    }

    const localDevice = this._buildLocalDevice(device, device.version);
    this.localDevices.set(deviceID, localDevice);
    localDevice.connect();
    return localDevice;
  }

  /** No protocol configured: find the one the device answers on, then keep it. */
  async _connectAutoVersion(device) {
    if (!this._autoDetecting) this._autoDetecting = new Set();
    if (this._autoDetecting.has(device.id)) return;
    this._autoDetecting.add(device.id);
    this.log.info(`Detecting protocol for "${device.name}" (${device.ip})...`);
    try {
      const found = await detectProtocol({
        createDevice: (version) => this._buildLocalDevice(device, version, false),
        // A gateway never answers the older protocols and refusing them costs it
        // its connections for a while, so it is asked only the ones it speaks —
        // the same shortcut re-detection takes.
        candidates: device.candidates || (this._isGateway(device) ? GATEWAY_CANDIDATES : undefined),
        // A gateway has no data points of its own and never reports state for
        // itself, so the only proof it is answering is a reply about one of its
        // sub-devices. Without this a gateway reads as a dead address and every
        // child behind it is unreachable.
        children: this._childNodeIds(device),
        log: this.log,
      });
      if (!found) {
        this.log.warn(
          `No local protocol answered for "${device.name}" (${device.ip}) — wrong local key, or the device is not on this LAN`,
        );
        return;
      }
      device.version = found.version;
      this.localDevices.set(device.id, found.device);
      this._attachLocalHandlers(device, found.device);
      // The initial state was consumed by detection; ask again now that the
      // real handlers are attached.
      if (typeof found.device.queryState === 'function') found.device.queryState();
    } finally {
      this._autoDetecting.delete(device.id);
    }
  }

  _onDiscovered(result) {
    const key = `${result.id}:${result.ip}`;
    if (this.discoveredDevices.has(key)) return;
    this.discoveredDevices.set(key, result);

    const existing = this.getDevice(result.id);
    if (existing) {
      existing.ip = result.ip;
      existing.version = result.version;
      return;
    }

    const cfg = {
      id: result.id,
      ip: result.ip,
      version: result.version || '3.1',
      name: result.id,
      key: '',
    };
    this._registerDeviceConfig(cfg);
  }

  _startDiscoveryPhase() {
    return new Promise((resolve) => {
      const timeout = (this.localConfig.discoverTimeout || 30) * 1000;
      this._discoveryPhaseActive = true;
      this._discoveryTimer = setTimeout(() => {
        this._discoveryPhaseActive = false;
        // The window is over and the LAN has been mapped: let the probe drop to
        // its long idle cadence instead of broadcasting every few seconds.
        this.discovery.backOff();
        resolve();
      }, timeout);
    });
  }

  connectAllDevices() {
    for (const device of this.devices) {
      // Sub-devices are never dialled directly: the address the account lists
      // for them is the gateway's WAN address.
      if (device.isChild) continue;
      // A provisioned device's `ip` is whatever the cloud reported, and for one
      // the LAN scan never matched that is the WAN address — the account lists a
      // public address for every device, Zigbee ones included. Dialling it spends
      // a connect timeout that cannot possibly succeed, so only local addresses
      // are worth a socket. A hostname is left alone: it is the user's own
      // configuration and not ours to second-guess.
      if (device.local_key && isLocalAddress(device.ip)) {
        this._createConnection(device.id);
      }
    }
  }

  async sendCommands(deviceID, commands) {
    const device = this.getDevice(deviceID);
    if (!device) {
      this.log.warn(`sendCommands: unknown device ${deviceID}`);
      return;
    }

    // A sub-device has no connection of its own — its gateway carries the
    // command, tagged with the sub-device's id.
    const hub = this._hubOf(device);
    const localDevice = hub ? this.localDevices.get(hub.id) : this.localDevices.get(deviceID);
    if (!localDevice || !localDevice.connected) {
      this.log.warn(`sendCommands: ${deviceID} not connected`);
      return;
    }

    const dpMap = this._getDpMap(device);
    const dpUpdates = {};

    for (const cmd of commands) {
      const dp = dpMap[cmd.code];
      if (dp != null) {
        // The mapping engine runs both ways for a reason: whatever translates a
        // value on the way in has to translate a command on the way out, or the
        // device is told something in a vocabulary it does not speak. With no
        // mapping configured this is the value unchanged.
        dpUpdates[dp] = mapStateToDps(device, cmd.code, cmd.value, {
          deviceOverrides: this.deviceOverrides,
        });
      }
    }

    if (Object.keys(dpUpdates).length === 0) return;
    if (device.isChild) {
      localDevice.updateChild(device.node_id, dpUpdates);
    } else {
      localDevice.update(dpUpdates);
    }
  }

  getDevice(deviceID) {
    return this.devices.find((d) => d.id === deviceID);
  }

  getDeviceConfig(device) {
    const configs = this.localConfig.devices || [];
    return configs.find((c) => c.id === device.id);
  }

  _getDpMap(device) {
    // A DP model from the account link is authoritative; then an explicit
    // per-device mapping, then the built-in default.
    if (device && device.dpMap) {
      return device.dpMap;
    }
    const config = this.getDeviceConfig(device);
    if (config && config.dpMapping) {
      return config.dpMapping;
    }
    return DEFAULT_DP_MAP;
  }
}

module.exports = LocalDeviceManager;
module.exports.ENERGY_FORCE_CODES = ENERGY_FORCE_CODES;
