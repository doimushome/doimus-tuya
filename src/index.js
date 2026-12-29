const TuyaLocalDeviceManager = require("./local/LocalDeviceManager");
const { ENERGY_FORCE_CODES } = TuyaLocalDeviceManager;
const TuyaHybridDeviceManager = require("./shared/TuyaHybridDeviceManager");
const TuyaDeviceManager = require("./shared/TuyaDeviceManager");

const { mapTuyaStatusToDoimusState } = require("./shared/state-mapper");
const {
  buildDeviceCommands,
  sendCommandsDebounced,
} = require("./shared/command-builder");
const {
  startP2P,
  stopP2P,
  startStreamAllocation,
  stopStreamAllocation,
  notifyCameraAwake,
} = require("./camera/camera-streaming");
const { recordAwake } = require("./camera/awake");
const { startMotionCoalesce, armMotionReset } = require("./camera/motion-pipeline");
const {
  IpcStatusHub,
  UNVERIFIABLE_CAMERA_KEYS,
} = require("./camera/ipc-status");

const {
  isIRControlHub,
  isIRRemoteControl,
} = require("./shared/TuyaDevice");
const {
  isMotionEventDp,
  validateConfig,
  isCameraDevice,
  cameraOnline,
  cameraStatusWithShadow,
} = require("./shared/plugin-utils");
const {
  hasOfflineHold,
  holdOffline,
  clearOfflineHold,
} = require("./shared/online-hysteresis");
const { initCustomProject, initHomeProject } = require("./cloud/init-projects");
const { SharingClient } = require("./cloud/sharing/signing");
const { loadSharing, saveSharing, clearSharing } = require("./cloud/sharing/store");
const { provisionDevices } = require("./cloud/local-provision");
const { resolveAddresses, detectLanSubnet } = require("./local/lan-scan");
const TuyaDiscovery = require("./local/TuyaDiscovery");
const LocalDevice = require("./local/LocalDevice");
const { localKeyBuffer } = require("./local/key");
const {
  registerDevicesWithDoimus,
  handleWebRTCCommand,
  handleIRCommand,
} = require("./shared/handlers");

/**
 * A Device Sharing client for the `usercode` this hub is configured with.
 *
 * The credential IS persisted now: the gate test passed on 2026-10-05 (a battery
 * peephole reports DP 212 `{bucket, files}` on the sharing topics), so this is
 * the transport that carries motion images, and the whole point of it is that
 * one QR buys a credential that renews itself across restarts.
 */
function sharingClient(usercode, log, tokenInfo) {
  return new SharingClient({
    userCode: usercode,
    tokenInfo,
    log: (l, m) => log(l, `[Sharing] ${m}`),
  });
}

/**
 * Persist the sharing credential, keeping the user code alongside it.
 *
 * Called after every successful refresh, because the server rotates the token
 * pair: writing only at link time would leave the file holding the ORIGINAL
 * access token and a still-valid refresh token, which works but wastes a refresh
 * on the next boot. Keeping `userCode` with it means a restart needs no config
 * read to resume.
 */
function persistSharing(ctx) {
  const client = ctx._sharingClient;
  if (!client) return;
  saveSharing({
    userCode: client.userCode,
    tokenInfo: client.tokenInfo,
  });
}

/**
 * Build the broker resolver IpcStatusHub uses when sharing is in charge.
 *
 * Returns the explicit credentials System B hands out — no `web_{msid}`
 * derivation, which is System A's convention — plus the topic templates, which
 * must be read per link because the trailing path segment is a per-account hash.
 *
 * `mqttConfig()` goes through `request()`, which already refreshes the token
 * when `needsRefresh`, so this seam does not have to.
 */
function sharingBrokerFor(ctx, log) {
  return async () => {
    const client = ctx._sharingClient;
    if (!client || !client.loggedIn) {
      throw new Error("the Device Sharing credential is not linked (tuya.sharing.start)");
    }
    const cfg = await client.mqttConfig();
    persistSharing(ctx);
    return {
      url: cfg.url,
      clientId: cfg.clientId,
      username: cfg.username,
      password: cfg.password,
      devTopic: cfg.devTopic,
      ownerTopic: cfg.ownerTopic,
    };
  };
}

// Exponential backoff for init/login retries. Prevents hammering the Tuya API
// when the account is in a bad state (1010/1013 token conflicts): each retry
// doubles the delay up to a cap, and success resets the counter.
let initRetryAttempts = 0;
const INIT_RETRY_MIN_MS = 60 * 1000;
const INIT_RETRY_MAX_MS = 5 * 60 * 1000;

function nextInitRetryDelay() {
  return Math.min(
    INIT_RETRY_MIN_MS * Math.pow(2, initRetryAttempts),
    INIT_RETRY_MAX_MS,
  );
}

/**
 * Whether a mapped state value differs from the last one we published.
 *
 * The mapper returns scalars and strings, so an identity test answers the
 * common case without building two JSON strings on every update. A structured
 * value — a Bitmap's flag list is the only one the mapper produces — still
 * compares by content, so the semantics match the stringify check it replaces.
 */
function stateValueChanged(prev, next) {
  if (prev === next) return false;
  const prevStructured = typeof prev === "object" && prev !== null;
  const nextStructured = typeof next === "object" && next !== null;
  if (prevStructured || nextStructured) {
    return JSON.stringify(prev) !== JSON.stringify(next);
  }
  return true;
}

// Attempts a REST snapshot for a battery camera. The cloud snapshot only
// succeeds while the camera is awake, so retry it right after a wake
// confirmation (or online transition) instead of only on initial discovery.
function scheduleRestSnapshot(device, doimusID, dm, ctx, api, log, delayMs = 4000) {
  if (!ctx._onlineSnapshotTimers) ctx._onlineSnapshotTimers = new Map();
  const pending = ctx._onlineSnapshotTimers.get(device.id);
  if (pending) clearTimeout(pending);
  ctx._onlineSnapshotTimers.set(
    device.id,
    setTimeout(async () => {
      ctx._onlineSnapshotTimers.delete(device.id);
      try {
        const jpeg = await dm.api.getCameraSnapshot(device.id);
        if (jpeg) {
          api.sendMjpegFrame(doimusID, doimusID, jpeg);
          api.updateDeviceImage(
            doimusID,
            "snapshot_latest",
            jpeg,
            "image/jpeg",
          );
          log(
            "info",
            `Online snapshot captured for "${device.name}" size=${jpeg.length}B`,
          );
        } else {
          log(
            "debug",
            `Online snapshot returned no image for "${device.name}"`,
          );
        }
      } catch (e) {
        log(
          "debug",
          `Online snapshot failed for "${device.name}": ${e.message || e}`,
        );
      }
    }, delayMs),
  );
}

/** How a device looks to the local layer, for the tuya.local.start report. */
function localReport(device, localDM, hubId) {
  const connection = localDM.localDevices.get(device.isChild && hubId ? hubId : device.id);
  const connected = !!(connection && connection.connected);
  return {
    name: device.name,
    category: device.category,
    lan: device.lanMatched && device.ip ? device.ip.replace(/\.\d+$/, ".x") : "",
    version: connected ? connection.version : device.version || "auto",
    online: !!device.online,
    dps: connection ? Object.keys(connection.state).length : 0,
  };
}

/**
 * The device a scan dials to learn what sits at an address.
 * The `tuya.local.*` actions and the boot-time LAN auto-scan
 * all probe through here, so every path asks a device the
 * same way instead of each growing its own construction.
 */
function buildProbeDevice(device, ip, version, options) {
  const opts = options || {};
  return new LocalDevice({
    id: device.id,
    key: localKeyBuffer(device.local_key) || Buffer.alloc(0),
    ip,
    version,
    name: device.name,
    // The sweep has to ask the same way the device wants to
    // be asked, or a device22 device reads as a dead address.
    device22: !!opts.device22,
    dpsToRequest: ((device.dpModel && device.dpModel.dps) || []).map(
      (d) => d.dpId,
    ),
    debug: !!opts.debug,
    log: opts.log,
  });
}

/**
 * What the local layer reads the cloud through.
 *
 * `provisionDevices` wants a session it can ask for a device's info and
 * schema; the local layer has no session of its own, so it borrows the cloud's.
 */
function provisioningAdapter(dm, log) {
  return {
    log: (level, msg) => log(level, msg),
    getInfo: (id) => dm.getDeviceInfo(id, { suppressErrorLog: true }),
    getSchema: (d) => dm.getDeviceSchema(d.id, d),
  };
}

/**
 * Re-read one device through the cloud.
 *
 * A rotated local key is invisible to the local layer, which sees only a
 * device that answers on no protocol. When that happens, this re-resolves
 * that one device through the same provisioning path so it comes back with
 * its current key (and address/node id) and can be dialled again.
 */
function makeRefetchDevice(dm, log) {
  return async (id) => {
    const known = dm.devices.find((d) => d.id === id) || { id, name: id };
    const [fresh] = await provisionDevices(
      { devices: [known], api: dm.api },
      provisioningAdapter(dm, log),
    );
    return fresh || null;
  };
}

/**
 * The options a LAN address sweep runs with.
 *
 * `candidates` and `only` let a caller pin the addresses to try: a device
 * serves one client at a time and refuses after a handshake it did not like,
 * so the order matters.
 */
function lanScanOptions(log, options, extra = {}) {
  const { device22, ...scan } = extra;
  return {
    discovery: new TuyaDiscovery(log, false),
    log: (level, msg) => log(level, msg),
    createDevice: (device, ip, version) =>
      buildProbeDevice(device, ip, version, {
        debug: !!options.debug,
        log,
        device22: !!device22,
      }),
    ...scan,
  };
}

/**
 * Build the local (LAN) layer over a set of provisioned devices.
 *
 * The cloud hands out the local keys and the LAN sweep the addresses; both
 * the `tuya.local.start` action and the hybrid boot path need the same
 * `TuyaLocalDeviceManager` over the two.
 *
 * `extra` carries what the two callers disagree on — the pinned devices, the
 * device22 flag, the rediscovery interval. The caller pulls the devices in
 * itself, so it can register the layer before the pull starts. A `debug` key
 * in `extra` overrides the options' own flag, for the boot path where the
 * debug mode comes from the session rather than the options.
 */
function buildLocalLayer(dm, provisioned, options, log, extra = {}) {
  const { debug, ...config } = extra;
  return new TuyaLocalDeviceManager(
    Object.assign({}, options.local || {}, {
      provisioned,
      // The mapping engine reads these, and the local layer has no
      // options object of its own to find them in.
      deviceOverrides: options.deviceOverrides || [],
      // The account already listed every device, and nothing announces
      // itself inside a container, so a discovery wait would only delay
      // startup.
      autoDiscoverDevices: false,
      discoverTimeout: 0.3,
    }, config),
    debug === undefined ? !!options.debug : debug,
    log,
    makeRefetchDevice(dm, log),
  );
}

// How often to re-read the camera facts the OpenAPI gets wrong: the
// persisted account device list (reachability) and each camera's
// cloud shadow (the datapoints the status list reports as defaults).
// A camera's values rarely change, and each pass is a cheap
// correction rather than a poll.
const CAMERA_STATE_REFRESH_MS = 10 * 60 * 1000;

module.exports = {
  async start(cfg, api) {
    // The plugin's shared state. Only the maps every code path touches live
    // here; everything else is created on first use.
    const ctx = {
      doimusDeviceMap: new Map(),
      lastKnownState: new Map(),
      debounceMap: new Map(),
    };
    ctx.apiRef = api;
    this._ctx = ctx;
    const options = (cfg && cfg.options) || {};
    const log = (level, msg) => api.log(level, `[TuyaPlatform] ${msg}`);
    ctx._options = options;

    // A broker reconnect briefly removes the IPC subscription, but the camera
    // has not gone anywhere. Hold the last good `online=true` for a grace
    // window instead of greying out the card on every reconnect.
    const holdCameraOffline = (device, doimusID) =>
      holdOffline(ctx, device.id, () => {
        const current = ctx.lastKnownState.get(device.id) || {};
        if (current.online === false) return;
        api.updateDeviceState(doimusID, { online: false });
        ctx.lastKnownState.set(device.id, { ...current, online: false });
        log(
          "info",
          `[IPC] "${device.name}" stayed unreachable past the grace period — marking offline`,
        );
      }, ctx._onlineFalseGraceMs);
    const restoreCameraOnline = (deviceId, online) => {
      if (online === true) clearOfflineHold(ctx, deviceId);
      return online;
    };

    // Hub actions are the app-only setup surface: the app starts a local run
    // and polls its status through these.
    api.onAction(async (action, params) => {
      switch (action) {
        case "tuya.local.start": {
          // Run the local layer against the real gear, alongside the cloud
          // session it borrows its keys from.
          const dmNow = ctx.deviceManager;
          if (!dmNow) throw new Error("plugin has no cloud session yet");
          // Polling this action reports the run; `{"restart":true}` starts over.
          if (ctx._localRun && !(params && params.restart)) return ctx._localRun;

          const subnet =
            (params && params.subnet) ||
            (options.local && options.local.subnet) ||
            "";
          if (ctx._localDM) {
            try {
              ctx._localDM.stopLocalDevices();
            } catch (_) {
              /* replacing it */
            }
            ctx._localDM = null;
          }

          // The sweep, the key matching and the handshakes take minutes — far
          // longer than an action may — so they run in the background and are
          // reported through this same action.
          ctx._localRun = { state: "starting", subnet: subnet || null };
          (async () => {
            try {
              let provisioned = ctx._provisioned;
              if (!provisioned || provisioned.length === 0) {
                provisioned = await provisionDevices(
                  dmNow,
                  provisioningAdapter(dmNow, log),
                );
                ctx._provisioned = provisioned;
              }

              // The cloud hands out WAN addresses, which are useless here.
              if (subnet && provisioned.some((d) => !d.isChild && !d.lanMatched)) {
                const scan = await resolveAddresses(
                  provisioned,
                  subnet,
                  lanScanOptions(log, options, {
                    // A device serves one client at a time and refuses after a
                    // handshake it did not like, so the order matters: a caller
                    // can pin the candidates to give one a clean run, and `only`
                    // to spend one address on one device instead of guessing
                    // across all of them.
                    candidates: params && params.candidates,
                    only: params && params.only,
                    // A caller can ask for device22 querying outright — the
                    // device will not ask for it if it is not answering at all.
                    device22: !!(params && params.device22),
                  }),
                );
                provisioned = scan.devices;
                ctx._provisioned = provisioned;
                ctx._scan = {
                  state: "done",
                  liveHosts: scan.liveHosts,
                  announced: scan.announced,
                  candidates: scan.candidates,
                  matched: scan.matched,
                  total: provisioned.length,
                };
              }

              const localDM = buildLocalLayer(
                dmNow,
                provisioned,
                options,
                log,
                {
                  devices: [],
                  rediscoverInterval: 0,
                  device22: !!(params && params.device22),
                },
              );
              ctx._localDM = localDM;
              await localDM.pullDevices();
              await new Promise((r) => setTimeout(r, 5000));

              const hub = localDM.devices.find((d) => localDM._hubChildren.has(d.id));
              ctx._localRun = {
                state: "running",
                subnet: subnet || null,
                known: provisioned.length,
                scan: ctx._scan || null,
                direct: localDM.devices
                  .filter((d) => !d.isChild)
                  .map((d) => localReport(d, localDM, hub && hub.id)),
                children: localDM.devices
                  .filter((d) => d.isChild)
                  .map((d) => localReport(d, localDM, hub && hub.id)),
              };
            } catch (e) {
              ctx._localRun = { state: "error", error: e.message };
            }
          })();

          return { state: "starting" };
        }
        case "tuya.local.stop": {
          if (ctx._localDM) {
            ctx._localDM.stopLocalDevices();
            ctx._localDM = null;
          }
          ctx._localRun = null;
          return { stopped: true };
        }
        case "tuya.local.provision": {
          // Harvest local keys + DP models from the session the plugin already
          // has — no QR, no user code, no browser.
          const dmNow = ctx.deviceManager;
          if (!dmNow) throw new Error("plugin has no cloud session yet");
          const devices = await provisionDevices(
            dmNow,
            provisioningAdapter(dmNow, log),
          );

          // The cloud only ever reports the WAN address, so the LAN address has
          // to be found on the wire. That takes far longer than a request may,
          // so it runs in the background and reports through tuya.local.status.
          const subnet =
            (params && params.subnet) ||
            (options.local && options.local.subnet) ||
            "";
          ctx._provisioned = devices;
          ctx._scan = subnet ? { state: "scanning" } : { state: "idle", reason: "no subnet given" };

          if (subnet) {
            resolveAddresses(devices, subnet, lanScanOptions(log, options))
              .then((scan) => {
                ctx._provisioned = scan.devices;
                ctx._scan = {
                  state: "done",
                  liveHosts: scan.liveHosts,
                  announced: scan.announced,
                  candidates: scan.candidates,
                  matched: scan.matched,
                  total: scan.devices.length,
                };
              })
              .catch((e) => {
                ctx._scan = { state: "error", error: e.message };
                log("warn", "[Local] address scan failed: " + e.message);
              });
          }

          const sources = {};
          for (const d of devices) sources[d.dpSource] = (sources[d.dpSource] || 0) + 1;
          return {
            count: devices.length,
            sources,
            subnet: subnet || "(none given)",
            scanning: !!subnet,
            devices: devices.map((d) => ({
              name: d.name,
              category: d.category,
              product_id: d.product_id,
              lanFound: !!d.lanMatched,
              keyLength: (d.local_key || "").length,
              dp: d.dpModel ? d.dpModel.dps.length : 0,
              dpIds: d.dpModel ? d.dpModel.dps.filter((x) => x.dpId != null).length : 0,
              node_id: d.node_id,
              source: d.dpSource,
            })),
          };
        }
        case "tuya.local.status":
          return ctx._scan || { state: "idle" };
        case "tuya.sharing.start": {
          // Begin a Device Sharing ("System B") link — the one
          // setup flow the plugin has. The hub's setup page
          // renders it directly (it is the manifest's declared
          // pair), and an action button's result is not
          // guaranteed a scanning UI — so the link is also
          // logged here, where a user (or a `docker logs` tail)
          // can open it directly. Single-use, 10-minute window,
          // the user's own hub log.
          //
          // This credential is renewable: the QR is once, and
          // `refreshAccessToken` keeps it alive afterwards.
          const usercode = (params && params.usercode) || options.userCode;
          if (!usercode) {
            throw new Error(
              "missing the Tuya user code — copy it from Smart Life: Me -> Account and Security -> User Code",
            );
          }
          const client = sharingClient(usercode, log);
          const qrToken = await client.createQrToken();
          ctx._sharingLink = { state: "waiting", qr: `tuyaSmart--qrLogin?token=${qrToken}` };
          // The setup page drives this flow directly now (it is
          // the manifest's declared pair), and an action button's
          // result is not guaranteed a scanning UI —
          // so the link is also logged here, where a user (or a
          // `docker logs` tail) can open it directly. Single-use,
          // 10-minute window, the user's own hub log.
          log(
            "info",
            `[Sharing] scan to link the renewable account: tuyaSmart--qrLogin?token=${qrToken}`,
          );

          // The window must cover a human, so it is generous
          // and polling is in the background.
          (async () => {
            const deadline = Date.now() + 10 * 60 * 1000;
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 2000));
              if (!ctx._sharingLink || ctx._sharingLink.state !== "waiting") return;
              let info = null;
              try {
                info = await client.pollQrToken(qrToken);
              } catch (e) {
                log("warn", `[Sharing] link poll failed: ${e.message}`);
                return;
              }
              if (info) {
                ctx._sharingLink = { state: "linked", uid: info.uid };
                ctx._sharingClient = client;
                persistSharing(ctx);
                log(
                  "info",
                  `[Sharing] linked; renewable credential saved for uid ${info.uid}`,
                );
                // The channel may already be running from an
                // older credential. Rebuild it so this run —
                // and the next restart — reads motion from the
                // fresh transport.
                if (ctx._ipcStatusHub) {
                  try {
                    ctx._ipcStatusHub.stop();
                  } catch (_) {
                    /* cleanup */
                  }
                  ctx._ipcStatusHub = null;
                }
                if (ctx._startIpcCapture) ctx._startIpcCapture();
                return;
              }
            }
            if (ctx._sharingLink && ctx._sharingLink.state === "waiting") {
              ctx._sharingLink = { state: "timeout" };
            }
          })();

          return { state: "waiting", qr: ctx._sharingLink.qr };
        }
        case "tuya.sharing.status": {
          if (ctx._sharingLink) return ctx._sharingLink;
          // Fall back to what is on disk, so a restart does not read as
          // "never linked" — the credential is what matters, not the
          // in-memory state of the process that created it.
          const stored = loadSharing();
          if (stored && stored.tokenInfo) {
            const client = ctx._sharingClient || sharingClient(stored.userCode, log, stored.tokenInfo);
            return {
              state: client.loggedIn ? "linked" : "expired",
              uid: stored.tokenInfo.uid || "",
              expiringSoon: client.needsRefresh,
            };
          }
          return { state: "idle" };
        }
        case "tuya.sharing.unlink": {
          // Forget the renewable credential. Without it the
          // camera DP channel has no transport until a new
          // link, so this is a deliberate one-way step.
          ctx._sharingClient = null;
          ctx._sharingLink = null;
          const cleared = clearSharing();
          log("info", `[Sharing] credential cleared (${cleared ? "removed" : "nothing to remove"})`);
          if (ctx._ipcStatusHub) {
            try {
              ctx._ipcStatusHub.stop();
            } catch (_) {
               /* cleanup */
             }
             ctx._ipcStatusHub = null;
           }
           if (ctx._startIpcCapture) ctx._startIpcCapture();
           return { cleared };
         }
        default:
          throw new Error(`unknown action "${action}"`);
      }
    });

    ctx._streamAllocBootDelay = options.streamAllocBootDelay || 30000;
    // Persistent-until-awake wake budget: the CRC32 wake repeats for up to this
    // long and stops the instant DP 149 `wireless_awake` reads true. ~2 min is
    // the ceiling, not the duration — the allocation waits on the same budget
    // so a late wake edge still re-allocates before ffmpeg starts.
    ctx._wakeBudgetMs = options.wakeBudgetMs || 120000;

    log("info", "Starting Tuya Platform plugin");

    const mode = options.mode || "both";

    if (!options.accessId || !options.accessKey) {
      log("error", "Access ID and Access Secret are required.");
      return;
    }

    if (!options.projectType) {
      log("error", "Project type is required.");
      return;
    }

    if (options.projectType === "2") {
      if (!options.countryCode) {
        log("error", "Smart Home: countryCode is required.");
        return;
      }
      if (!options.username) {
        log("error", "Smart Home: username is required.");
        return;
      }
      if (!options.password) {
        log("error", "Smart Home: password is required.");
        return;
      }
    }

    if (!validateConfig(options, log)) {
      log("error", "Configuration validation failed.");
      return;
    }

    let dm = null;
    let debugMode = false;

    try {
      let result = null;
      if (options.projectType === "1") {
        result = await initCustomProject(api, options, log);
      } else if (options.projectType === "2") {
        result = await initHomeProject(api, options, log);
      } else {
        log("error", `Unsupported projectType: ${options.projectType}`);
        return;
      }
      if (!result || !result.dm) {
        initRetryAttempts += 1;
        const delay = nextInitRetryDelay();
        log(
          "error",
          `Failed to initialize Tuya connection. Will retry in ${Math.round(delay / 1000)}s.`,
        );
        ctx._initRetryTimer = setTimeout(
          () => module.exports.start(cfg, api),
          delay,
        );
        return;
      }
      dm = result.dm;
      debugMode = result.debugMode;

      if (mode === "both") {
        // Hybrid mode hands the cloud's devices to the local layer, so the
        // local layer has to be given them. The account link is the only place
        // a device's `local_key` and DP model come from — the same list the
        // `tuya.local.start` action harvests. Building the local layer from
        // `options.local` alone left it empty: the loop that used to run here
        // copied keys onto devices that were never created, so nothing ever
        // connected and every command fell through to the cloud.
        const cloudDM = dm;
        const localConfig = options.local || {};
        const provisioned = await provisionDevices(
          cloudDM,
          provisioningAdapter(cloudDM, log),
        );

        // The account reports the WAN address for every device, so a device
        // the user has paired with a LAN address (`options.local.devices`)
        // is pointed at that address here. A device already reported on the
        // LAN is left as it is; one with no local address is simply not
        // dialled, which is what keeps the cloud the route for it.
        for (const cfgDev of localConfig.devices || []) {
          const id = cfgDev.tuyaDeviceId || cfgDev.id;
          const target = id && provisioned.find((d) => d.id === id);
          if (!target) continue;
          if (cfgDev.ip) target.ip = cfgDev.ip;
          if (cfgDev.protocolVersion) target.version = cfgDev.protocolVersion;
        }

        const localDM = buildLocalLayer(
          cloudDM,
          provisioned,
          options,
          log,
          { debug: debugMode },
        );
        await localDM.pullDevices();
        dm = new TuyaHybridDeviceManager(cloudDM, localDM, debugMode);

        // The layer that just started only knows the addresses
        // the cloud and the pins gave it, so nothing has been
        // swept yet. Sweep now — with the subnet the operator
        // named, or one learned by listening for a device
        // answering on the LAN — so every device, the gateway
        // the zigbee gear hangs off included, is matched to
        // its LAN address. The sweep takes about a minute, so
        // it runs in the background and upgrades the layer
        // that just started rather than delaying boot. A plugin
        // sandboxed into its own network namespace hears no
        // broadcasts and answers no sweep, so there the operator
        // still names the subnet by hand.
        if (provisioned.some((d) => !d.isChild && !d.lanMatched)) {
          const bootDM = localDM;
          const bootProvisioned = provisioned;
          (async () => {
            try {
              let subnet = localConfig.subnet;
              if (!subnet) {
                subnet = await detectLanSubnet(bootProvisioned, log);
              }
              if (!subnet) {
                log(
                  "debug",
                  "LAN auto-scan skipped: no subnet named and no device answered on the LAN",
                );
                return;
              }
              const scan = await resolveAddresses(
                bootProvisioned,
                subnet,
                lanScanOptions(log, options),
              );
              // A restart or a config change rebuilt the layer
              // while the sweep ran; its result wins and this
              // pass is discarded.
              if (!ctx.deviceManager || ctx.deviceManager.localDM !== bootDM) {
                return;
              }
              ctx._provisioned = scan.devices;
              bootDM.localConfig.provisioned = scan.devices;
              // Re-registration keeps the device objects already
              // in the list, so the addresses the sweep found are
              // put on them here — the only place the live layer
              // ever learns them.
              for (const fresh of scan.devices) {
                if (!fresh.lanMatched) continue;
                const existing = bootDM.getDevice(fresh.id);
                if (!existing) continue;
                existing.ip = fresh.ip;
                if (fresh.version) existing.version = fresh.version;
                existing.lanMatched = true;
              }
              await bootDM.pullDevices();
              log(
                "info",
                `LAN auto-scan on ${subnet}: ${scan.matched}/${scan.devices.length} device(s) matched, ${scan.liveHosts} host(s) answered`,
              );
            } catch (e) {
              log("debug", `LAN auto-scan failed: ${e.message}`);
            }
          })();
        }
      }
    } catch (e) {
      initRetryAttempts += 1;
      const delay = nextInitRetryDelay();
      log(
        "warn",
        `Initialization failed: ${e.message}. Will retry in ${Math.round(delay / 1000)}s.`,
      );
      ctx._initRetryTimer = setTimeout(
        () => module.exports.start(cfg, api),
        delay,
      );
      return;
    }

    initRetryAttempts = 0;
    ctx.deviceManager = dm;

    await dm.updateInfraredRemotes(dm.devices);

    for (const device of dm.devices) {
      if (isCameraDevice(device) && !device.local_key) {
        const info = await dm.getDeviceInfo(device.id);
        if (info.success && info.result && info.result.local_key) {
          device.local_key = info.result.local_key;
          log(
            "info",
            `Fetched local_key for camera device "${device.name}"`,
          );
        } else {
          log(
            "warn",
            `No local_key for camera device "${device.name}" (api success=${info.success})`,
          );
        }
      }
    }

    await registerDevicesWithDoimus(api, dm, options, ctx, log);

    // Cameras: drop telemetry we have no source for (a device with an empty
    // schema reports no datapoints through the OpenAPI), then read the camera's
    // own DP reports off the Device Sharing transport — the only channel
    // that carries battery/motion/doorbell for these devices.
    //
    // The device model, when the account exposes it, gives the authoritative
    // dpId -> code map; the built-in table is the fallback.
    const loadDpCodeMap = async (cameras) => {
      const map = {};
      for (const device of cameras) {
        try {
          const res = await dm.api.get(
            `/v1.0/m/life/devices/${device.id}/status`,
            null,
            { suppressErrorLog: true },
          );
          const list = (res && res.result && res.result.dpStatusRelationDTOS) || [];
          if (list.length === 0) {
            log(
              "debug",
              `[IPC] device model empty for "${device.name}" (success=${res && res.success} code=${res && res.code}) — using the built-in dp table`,
            );
            continue;
          }
          for (const d of list) {
            if (d && d.dpId != null) map[String(d.dpId)] = d.statusCode || d.dpCode;
          }
        } catch (e) {
          log("debug", `[IPC] device model unavailable for "${device.name}": ${e.message}`);
        }
      }
      return Object.keys(map).length > 0 ? map : null;
    };

    const startIpcCapture = () => {
      if (ctx._ipcStatusHub) return;
      const cameras = (dm.devices || []).filter((d) => isCameraDevice(d));

      // Cameras report their alarm-image DP (212) only on the
      // Device Sharing transport, which this channel opens.
      for (const device of cameras) {
        const doimusID = ctx.doimusDeviceMap.get(device.id);
        if (doimusID && !(device.schema || []).length) {
          api.updateDeviceState(doimusID, {
            _remove_state: UNVERIFIABLE_CAMERA_KEYS,
          });
        }
      }
      if (cameras.length === 0) return;

      (async () => {
        const codeMap = await loadDpCodeMap(cameras);
        if (codeMap) {
          log("info", `[IPC] device model supplied ${Object.keys(codeMap).length} dp id(s)`);
        }
        // `api` (the Doimus plugin api) is passed so a dead channel can raise a
        // user-visible warning, not just a log line.
        const hub = new IpcStatusHub(options, dm, dm.api, log, codeMap, api);

        // Device Sharing, when a credential exists, owns the camera
        // topics — it is the only DP transport the plugin has.
        const stored = loadSharing();
        if (stored && stored.tokenInfo) {
          ctx._sharingClient = sharingClient(
            stored.userCode || options.userCode,
            log,
            stored.tokenInfo,
          );
          hub._sharingClient = ctx._sharingClient;
          hub._sharingBroker = sharingBrokerFor(ctx, log);
          hub._onSharingToken = () => persistSharing(ctx);
          log(
            "info",
            `[IPC] using the Device Sharing transport for uid ${stored.tokenInfo.uid || "?"}` +
              (ctx._sharingClient.needsRefresh
                ? " (token expired — renewing on first use)"
                : ""),
          );
        } else if (options.userCode) {
          log(
            "info",
            "[IPC] a Tuya user code is configured but no credential is saved yet — " +
              "run tuya.sharing.start once to link, then motion needs no re-scan",
          );
        } else {
          // Without the sharing link there is no transport for any
          // camera DP — motion, battery, doorbell images. Say so,
          // and point at the one setting that fixes it.
          const message =
            "Cameras are linked but no Tuya User Code is set, so motion, " +
            "battery and doorbell images have no channel. Add the User " +
            "Code (Smart Life → Me → Account and Security → User Code) in " +
            "the plugin settings, then run the Link renewable account action.";
          log("warn", `[IPC] ${message}`);
          if (api && typeof api.reportWarning === "function") {
            try {
              api.reportWarning("tuya_user_code_missing", message);
            } catch (e) {
              log("warn", `reportWarning threw: ${e.message}`);
            }
          }
        }

        // The hub is sharing-only: with no credential there is no
        // broker to subscribe, so it stays down until a link exists
        // (the warning above says why). A link at runtime re-runs
        // this and starts it.
        if (!hub._sharingBroker) return;

        hub.onReachabilityChanged = () => {
          const cams = (dm.devices || []).filter((d) => isCameraDevice(d));
          for (const d of cams) {
            const doimusID = ctx.doimusDeviceMap.get(d.id);
            if (!doimusID) continue;
            const lastKnown = ctx.lastKnownState.get(d.id) || {};
            const online = restoreCameraOnline(d.id, cameraOnline(d, null, ctx));
            if (lastKnown.online === online) continue;
            if (online === false && hasOfflineHold(ctx, d.id) === false) {
              holdCameraOffline(d, doimusID);
              log("info", `[IPC] "${d.name}" lost its IPC channel — holding online briefly`);
              continue;
            }
            if (online === false) continue;
            api.updateDeviceState(doimusID, { online });
            ctx.lastKnownState.set(d.id, { ...lastKnown, online });
            log(
              "info",
              `[IPC] "${d.name}" reachability changed via Device Sharing → online=${online}`,
            );
          }
        };

        ctx._ipcStatusHub = hub;
        await hub.start(cameras);
      })().catch((e) => log("error", `[IPC] start failed: ${e.message}`));
    };
    ctx._startIpcCapture = startIpcCapture;
    startIpcCapture();

    // Cameras: the cloud shadow is the only source of the real values for
    // these P2P devices — the OpenAPI status list reports defaults (a 0%
    // battery, SD status "0", privacy off). Read it slowly and re-emit the
    // state it corrects, because nothing else would push those values.
    ctx.cameraShadow = new Map();
    const refreshCameraShadows = async () => {
      const cameras = (dm.devices || []).filter((d) => isCameraDevice(d));
      if (cameras.length === 0) return;
      const shadow = new Map();
      for (const d of cameras) {
        try {
          shadow.set(d.id, await dm.getShadowProperties(d.id));
        } catch (e) {
          log("debug", `[Shadow] "${d.name}" unavailable: ${e.message}`);
        }
      }
      ctx.cameraShadow = shadow;
      log("debug", `[Shadow] read ${shadow.size} camera shadow(s)`);
      for (const d of cameras) {
        const doimusID = ctx.doimusDeviceMap.get(d.id);
        if (!doimusID) continue;
        const state = mapTuyaStatusToDoimusState(
          d,
          cameraStatusWithShadow(d, shadow),
          options,
        );
        const lastKnown = ctx.lastKnownState.get(d.id) || {};
        const diff = {};
        let any = false;
        for (const [k, v] of Object.entries(state)) {
          if (!stateValueChanged(lastKnown[k], v)) continue;
          diff[k] = v;
          any = true;
        }
        const online = restoreCameraOnline(d.id, cameraOnline(d, null, ctx));
        if (online === false) holdCameraOffline(d, doimusID);
        else diff.online = online;
        if (!any && diff.online === undefined) continue;
        api.updateDeviceState(doimusID, diff);
        ctx.lastKnownState.set(d.id, { ...lastKnown, ...diff });
        log(
          "info",
          `[Shadow] "${d.name}" corrected ${Object.keys(diff).join(", ")}`,
        );
      }
    };

    // One cadence for the camera facts: the shadow is the only source of the
    // real values for these P2P devices.
    refreshCameraShadows();
    ctx._cameraFactsTimer = setInterval(
      refreshCameraShadows,
      CAMERA_STATE_REFRESH_MS,
    );
    ctx._cameraFactsTimer.unref();

    // Note: there used to be an `options.p2pAutoStart` block here that opened a
    // P2P stream for every camera at boot. It was removed with the rest of the
    // autostart work (9f8db5c) because it drained the battery — starting a
    // stream woke the camera, which fired another awake edge, which started
    // another stream, ~120 times over 3.5 hours. Live video is viewer-initiated
    // only now, and the flag was left behind with no way to set it.

    // Share the local layer's list rather than keeping a second copy: a DP that
    // is forced over LAN but missing here is polled and discarded, which is how
    // the cumulative register froze in the first place.
    const energyPollDevices = dm.devices.filter(
      (device) =>
        device.schema &&
        device.schema.some((s) => ENERGY_FORCE_CODES.has(s.code)),
    );

    if (energyPollDevices.length > 0) {
      log(
        "info",
        `Starting energy monitoring polling for ${energyPollDevices.length} device(s): ${energyPollDevices.map((d) => d.name).join(", ")}`,
      );
      const runEnergyPoll = async () => {
        if (!this._ctx) return;
        // If the API token is dead (e.g. account used elsewhere and re-auth
        // failed), don't hammer the API every poll cycle. Back off at a slower
        // cadence. Recovery is driven by the request() 1010 path: once the
        // re-login cooldown in TuyaOpenAPI elapses, the next request that
        // flows (user command, wake snapshot, etc.) triggers refresh → re-login.
        if (dm.api && dm.api.isAuthHealthy && !dm.api.isAuthHealthy()) {
          ctx._energyPollTimer = setTimeout(
            runEnergyPoll,
            Math.max(5000, (options.energyPollInterval || 30000) * 2),
          );
          return;
        }
        for (const device of energyPollDevices) {
          try {
            const res = await dm.getDeviceInfo(device.id);
            if (!res.success || !res.result) {
              log(
                "debug",
                `Energy poll: ${device.name} → API returned error`,
              );
              continue;
            }
            // The status endpoint omits registers the device does not actively
            // push — on a meter that is the lifetime `ele`. Read back the
            // withheld energy ones from the cloud shadow.
            const status = await dm.withWithheldEnergyRegisters(
              device.id,
              res.result.status || [],
            );
            const doimusID = ctx.doimusDeviceMap.get(device.id);
            if (!doimusID) {
              log(
                "warn",
                `Energy poll: no doimusID for ${device.name} (${device.id})`,
              );
              continue;
            }

            for (const item of device.status) {
              const match = status.find((s) => s.code === item.code);
              if (match) item.value = match.value;
            }

            const state = mapTuyaStatusToDoimusState(
              device,
              status,
              options,
            );
            log(
              "debug",
              `Energy poll: ${device.name} → API status returned codes=[${status.map((s) => `${s.code}=${s.value}`).join(",")}]`,
            );
            log(
              "debug",
              `Energy poll: ${device.name} → mapped stateKeys=[${Object.keys(state).join(",")}]`,
            );
            if (Object.keys(state).length > 0) {
              state.online = res.result.online ?? device.online;
              const lastKnown =
                ctx.lastKnownState.get(device.id) || {};
              const changed = Object.keys(state).some((k) =>
                stateValueChanged(lastKnown[k], state[k]),
              );
              log(
                "debug",
                `Energy poll: ${device.name} → changed=${changed} state=${JSON.stringify(state)}`,
              );
              if (changed) {
                api.updateDeviceState(doimusID, state);
                ctx.lastKnownState.set(device.id, {
                  ...lastKnown,
                  ...state,
                });
              }
            }
          } catch (e) {
            log(
              "warn",
              `Energy poll error for ${device.name}: ${e.message}`,
            );
          }
        }
        ctx._energyPollTimer = setTimeout(
          runEnergyPoll,
          Math.max(5000, options.energyPollInterval || 30000),
        );
      };
      ctx._energyPollTimer = setTimeout(
        runEnergyPoll,
        Math.max(5000, options.energyPollInterval || 30000),
      );
    }

    // ── State reconciliation ───────────────────────────────────────────────
    // The push channels (cloud MQTT, LAN sockets) carry changes, but if one
    // drops a message — or our own command's echo never arrives — nothing
    // re-reads the device and the hub's copy stays stale until the plugin is
    // restarted. Re-read on a timer, right after our own commands, and when the
    // push channel reconnects, so freshness never depends on a restart.
    const statusPollSeconds = Math.max(
      15,
      Number(options.statusPollSeconds) || 60,
    );

    ctx._reconcileInFlight = false;
    const reconcile = async () => {
      if (ctx._reconcileInFlight || !ctx.deviceManager) return;
      const dmNow = ctx.deviceManager;
      // Don't hammer a dead session; the energy poll backs off the same way.
      if (dmNow.api && dmNow.api.isAuthHealthy && !dmNow.api.isAuthHealthy()) {
        return;
      }
      ctx._reconcileInFlight = true;
      try {
        const res = await dmNow.refreshAllDeviceStatus();
        log("debug", `[Reconcile] devices=${res.devices} changed=${res.changed}`);
      } catch (e) {
        log("warn", `[Reconcile] refresh failed: ${e.message}`);
      } finally {
        ctx._reconcileInFlight = false;
      }
    };

    // A reconnect means updates may have been missed while the channel was down.
    if (dm.mq) dm.mq.onConnect = () => reconcile();

    ctx._reconcileTimer = setTimeout(function tick() {
      reconcile().finally(() => {
        if (!ctx._stopped) {
          ctx._reconcileTimer = setTimeout(tick, statusPollSeconds * 1000);
        }
      });
    }, statusPollSeconds * 1000);

    // After our own command, read the device back — the push echo is what
    // normally reports the result, and it is exactly what is missing when the
    // channel is down. Two reads cover a motor that travels over a few seconds.
    ctx._commandRefreshTimers = new Set();
    const scheduleCommandRefresh = (tuyaID) => {
      for (const ms of [2000, 6000]) {
        const t = setTimeout(() => {
          ctx._commandRefreshTimers.delete(t);
          if (!ctx.deviceManager) return;
          ctx.deviceManager
            .refreshDeviceState(tuyaID)
            .catch((e) =>
              log("debug", `[Reconcile] post-command refresh failed: ${e.message}`),
            );
        }, ms);
        ctx._commandRefreshTimers.add(t);
      }
    };

    const cameraDevices = dm.devices.filter((d) => isCameraDevice(d));
    if (cameraDevices.length > 0) {
      log(
        "info",
        `Camera snapshot capture is event-driven (MQTT motion triggers). ${cameraDevices.length} camera(s): ${cameraDevices.map((d) => `"${d.name}" (id=${d.id})`).join(", ")}`,
      );
    }

    api.onCommand(async (deviceID, key, value) => {
      if (key === "webrtc" && value && typeof value === "object") {
        const tuyaDevice = dm.getDevice(
          ctx.doimusDeviceMap.get(deviceID),
        );
        if (!tuyaDevice) return;
        return handleWebRTCCommand(
          deviceID,
          value,
          tuyaDevice,
          ctx,
          dm,
          api,
          log,
        );
      }

      const tuyaID = ctx.doimusDeviceMap.get(deviceID);
      if (!tuyaID) {
        log(
          "warn",
          `onCommand: no Tuya device mapped for doimusID="${deviceID}" (key=${key}). Map has ${ctx.doimusDeviceMap.size} entries.`,
        );
        return;
      }
      try {
        const tuyaDevice = dm.getDevice(tuyaID);
        if (!tuyaDevice) return;

        if (key === "p2p_start") {
          // The cloud relay is the transport that actually yields video for a
          // battery camera — its P2P port is unreachable from outside the LAN —
          // so start it alongside, not only on the WebRTC path. The allocation
          // is also what wakes the camera.
          startStreamAllocation(deviceID, tuyaDevice, ctx, log, api).catch((e) =>
            log("debug", `[StreamAlloc] start failed: ${e.message || e}`),
          );
          return startP2P(deviceID, tuyaDevice, ctx, log, api);
        }
        if (key === "p2p_stop") {
          stopP2P(deviceID, ctx, log);
          stopStreamAllocation(deviceID, ctx, log);
          return;
        }

        if (
          tuyaDevice &&
          isIRRemoteControl(tuyaDevice)
        ) {
          return handleIRCommand(
            deviceID,
            key,
            value,
            tuyaDevice,
            ctx,
            dm,
            api,
            log,
          );
        }

        if (
          tuyaDevice.category === "scene" &&
          key === "on" &&
          value === true
        ) {
          const homeID = tuyaDevice.owner_id
            ? Number(tuyaDevice.owner_id)
            : null;
          if (homeID && typeof dm.executeScene === "function") {
            await dm.executeScene(homeID, tuyaDevice.id);
            api.updateDeviceState(deviceID, { on: true });
            ctx.lastKnownState.set(tuyaDevice.id, {
              ...ctx.lastKnownState.get(tuyaDevice.id),
              on: true,
            });
            setTimeout(() => {
              api.updateDeviceState(deviceID, { on: false });
              ctx.lastKnownState.set(tuyaDevice.id, {
                ...ctx.lastKnownState.get(tuyaDevice.id),
                on: false,
              });
            }, 3000);
          }
          return;
        }

        const commands = buildDeviceCommands(
          key,
          value,
          tuyaDevice,
          deviceID,
          log,
          ctx,
        );
        if (commands.length > 0) {
          sendCommandsDebounced(tuyaDevice, commands, ctx, log);
          // Read the device back shortly after, so our own action reconciles
          // its result even when the push echo is missing.
          scheduleCommandRefresh(tuyaID);
        }
      } catch (e) {
        log("error", `Command handler error: ${e.message}`);
      }
    });

    // Live video is viewer-initiated only: the relay starts when the app asks
    // for a stream (relay_start) and stops when it leaves (relay_stop /
    // stream_idle). Motion and awake events deliberately do not start it — a
    // battery camera must not be woken to stream to nobody.

    dm.on(
      TuyaDeviceManager.Events.DEVICE_STATUS_UPDATE,
      async (device, status) => {
        const doimusID = ctx.doimusDeviceMap.get(device.id);
        if (!doimusID) {
          log(
            "warn",
            `DEVICE_STATUS_UPDATE: no doimusID for device ${device.id}`,
          );
          return;
        }

        // DP 149 `wireless_awake` is the camera's own awake flag — ground
        // truth. Record every report so the wake loop and the relay allocation
        // can read it, and act on the asleep→awake edge: a relay URL handed out
        // while the camera slept is dead, so re-allocate for the now-awake one.
        const wakeItem = (status || []).find(
          (s) => s && s.code === "wireless_awake",
        );
        if (wakeItem) {
          const awakeNow = wakeItem.value === true || wakeItem.value === "true";
          const { edge } = recordAwake(ctx, device.id, awakeNow);
          if (!awakeNow) {
            log("debug", `[Relay] "${device.name}" reported wireless_awake=false (asleep)`);
          } else {
            log(
              "info",
              `Wake confirmed for "${device.name}" — wireless_awake=true`,
            );
            // Camera just woke: release any waiting allocation so it re-issues
            // a fresh URL. No-op unless a viewer actually asked for the stream,
            // and only on the edge — never on every DP message.
            if (edge && notifyCameraAwake(ctx, doimusID, log)) {
              log(
                "info",
                `[Relay] DP 149 awake edge for "${device.name}" — relay allocation released to re-allocate`,
              );
            }
            // Late wake confirmation — the camera just came awake, so the
            // cloud REST snapshot now has a real chance of succeeding. Retry
            // it instead of dropping the event.
            log(
              "debug",
              `Wake confirmed for "${device.name}" — retrying REST snapshot after late wake`,
            );
            if (isCameraDevice(device)) {
              scheduleRestSnapshot(
                device,
                doimusID,
                dm,
                ctx,
                api,
                log,
                1500,
              );
            }
          }
        }

        const state = mapTuyaStatusToDoimusState(
          device,
          cameraStatusWithShadow(device, ctx.cameraShadow),
          options,
        );
        log(
          "info",
          `DEVICE_STATUS_UPDATE: ${device.name} → stateKeys=[${Object.keys(state).join(",")}]`,
        );
        log(
          "debug",
          `DEVICE_STATUS_UPDATE full: ${device.name} → ${JSON.stringify(state).slice(0, 500)}`,
        );
        let motionActivated = false;
        if (Object.keys(state).length > 0) {
          const online = restoreCameraOnline(device.id, cameraOnline(device, null, ctx));
          if (online === false) {
            holdCameraOffline(device, doimusID);
            delete state.online;
          } else {
            state.online = online;
          }
          const lastKnown = ctx.lastKnownState.get(device.id) || {};

          if (!ctx._firstUpdateSeen)
            ctx._firstUpdateSeen = new Set();
          const isFirst = !ctx._firstUpdateSeen.has(device.id);
          if (isFirst && state.motion === true) {
            log(
              "info",
              `DEVICE_STATUS_UPDATE: ${device.name} → suppressing initial motion=true (grace period)`,
            );
            delete state.motion;
          }
          if (isFirst) {
            ctx._firstUpdateSeen.add(device.id);
          }
          motionActivated =
            state.motion === true && !lastKnown.motion;

          if (motionActivated) {
            delete state.motion;
          }

          const changed = Object.keys(state).some((k) =>
            stateValueChanged(lastKnown[k], state[k]),
          );
          if (changed) {
            api.updateDeviceState(doimusID, state);
          }
          ctx.lastKnownState.set(device.id, {
            ...lastKnown,
            ...state,
            ...(motionActivated ? { motion: true } : {}),
          });

          if (motionActivated) {
            armMotionReset(ctx, device, device.id, doimusID, api, log, " (5s timeout)");
          }
          if (state.motion === false && ctx._motionTimers) {
            const pending = ctx._motionTimers.get(device.id);
            if (pending) {
              clearTimeout(pending);
              ctx._motionTimers.delete(device.id);
            }
          }
        }

        const hasMotionSignalInPacket = (status || []).some(
          (s) => {
            if (!s || typeof s.code !== "string") return false;
            const code = s.code;
            const value = s.value;
            const active =
              typeof value === "string"
                ? value.length > 0
                : !!value;
            if (!active) return false;
            return (
              code === "movement_detect_pic" ||
              code === "doorbell_pic" ||
              code === "ipc_human" ||
              code === "initiative_message" ||
              isMotionEventDp(code)
            );
          },
        );
        const shouldCaptureMotionImage =
          motionActivated ||
          state.motion === true ||
          hasMotionSignalInPacket;

        // Motion and alarm datapoints deliberately do NOT start the relay. Live
        // video is viewer-initiated only: the app asks for it with relay_start.
        // A battery camera must not be woken to stream to nobody.

        if (isCameraDevice(device) && shouldCaptureMotionImage) {
          startMotionCoalesce(
            device,
            status,
            doimusID,
            ctx,
            dm,
            api,
            log,
          );
        }
      },
    );

    dm.on(TuyaDeviceManager.Events.DEVICE_INFO_UPDATE, (device, info) => {
      const doimusID = ctx.doimusDeviceMap.get(device.id);
      if (!doimusID) return;

      const prevOnline = ctx.lastKnownState.get(device.id)?.online;
      const online = restoreCameraOnline(device.id, cameraOnline(device, null, ctx));
      const state = { online };

      if (info && info.name) {
        log("info", `Device renamed: ${device.name}`);
      }

      if (prevOnline !== undefined && prevOnline !== state.online) {
        log(
          "info",
          `Camera "${device.name}" online transition: ${prevOnline} → ${state.online}`,
        );
      }

      if (device.online === false && Array.isArray(device.status)) {
        for (const dp of device.status) {
          if (isMotionEventDp(dp.code)) {
            dp.value = "";
          }
        }
      }

      if (
        device.online === true &&
        prevOnline === false &&
        isCameraDevice(device) &&
        device.id
      ) {
        log(
          "info",
          `Camera "${device.name}" came online — scheduling REST snapshot fallback in 4s`,
        );
        scheduleRestSnapshot(device, doimusID, dm, ctx, api, log, 4000);
      }

      if (online === false) holdCameraOffline(device, doimusID);
      if (online !== false || !hasOfflineHold(ctx, device.id)) {
        api.updateDeviceState(doimusID, state);
        ctx.lastKnownState.set(device.id, {
          ...ctx.lastKnownState.get(device.id),
          ...state,
        });
      }
    });

    dm.on(TuyaDeviceManager.Events.DEVICE_ADD, async (device) => {
      if (isIRControlHub(device)) return;
      log("info", `New device added: ${device.name}`);
      const options2 = (cfg && cfg.options) || {};
      device.schema = await dm.getDeviceSchema(device.id, device);
      if (isCameraDevice(device) && !device.local_key) {
        const info = await dm.getDeviceInfo(device.id);
        if (info.success && info.result && info.result.local_key) {
          device.local_key = info.result.local_key;
          log(
            "info",
            `Fetched local_key for new camera device "${device.name}"`,
          );
        }
      }
      applySchemaOverride(device, options2);
      dm.devices.push(device);

      // The same registration the account's devices get at boot — a device
      // that joins the account while the plugin runs is no longer a second
      // copy of it.
      await registerDevicesWithDoimus(api, dm, options2, ctx, log, [device]);
    });

    dm.on(TuyaDeviceManager.Events.DEVICE_DELETE, (deviceID) => {
      const doimusID = ctx.doimusDeviceMap.get(deviceID);
      if (!doimusID) return;
      log("info", `Device removed: ${deviceID}`);
      ctx.doimusDeviceMap.delete(doimusID);
      ctx.doimusDeviceMap.delete(deviceID);
      ctx.lastKnownState.delete(deviceID);
    });

    log("info", "Tuya Platform plugin ready.");
    log(
      "info",
      `Energy polling: ${energyPollDevices.length} device(s) monitored, MJPEG snapshot: event-driven`,
    );
  },

  async setConfig(cfg) {
    const api = this._ctx ? this._ctx.apiRef : null;
    if (!api) return;
    this.stop();
    await this.start(cfg, api);
  },

  stop() {
    const ctx = this._ctx;
    if (!ctx) return;
    ctx._stopped = true;

    // Every timer, map and handle the plugin owns, and how it has to be
    // released. One table, one loop — the teardown used to be 21 hand-written
    // blocks, and a field added in one place was easy to forget in the other.
    const teardown = [
      ["_reconcileTimer", "timeout"],
      ["_cameraFactsTimer", "interval"],
      ["_commandRefreshTimers", "timeoutSet"],
      ["_energyPollTimer", "timeout"],
      ["_initRetryTimer", "timeout"],
      // The relay keep-awake timers publish a wake to the camera every few
      // seconds, so leaking one is not a harmless idle timer: after a stop or a
      // config change it kept waking a battery device with nobody watching.
      ["_keepAwakeTimers", "intervalMap"],
      ["deviceManager", "deviceManager"],
      ["debounceMap", "debounceMap"],
      ["lastKnownState", "clear"],
      // The local layer built by `tuya.local.start` lives beside the device
      // manager rather than inside it, and the hybrid only exposes the teardown
      // under the name checked above — so without this its sockets, ping timers
      // and rediscovery loop outlive every config change and restart.
      ["_localDM", "localManager"],
      ["_localRun", "null"],
      ["doimusDeviceMap", "clear"],
      ["p2pClients", "closeMap"],
      ["_streamAllocProcs", "killMap"],
      ["_motionTimers", "timeoutMap"],
      ["_motionCoalesce", "coalesceMap"],
      ["_awakeWaiters", "awakeWaiters"],
      ["_streamAllocEpoch", "clear"],
      ["_p2pLan", "clear"],
      ["_p2pEpoch", "clear"],
      ["_p2pRejected", "clear"],
      ["_cameraAwake", "clear"],
      ["_latestStills", "clear"],
      ["cameraShadow", "clear"],
      ["_onlineSnapshotTimers", "timeoutMap"],
      ["_onlineFalseTimers", "timeoutMap"],
      ["_pendingCommandBatches", "clear"],
      ["_webrtcClients", "disconnectMap"],
      ["_firstUpdateSeen", "clear"],
      ["_ipcStatusHub", "stopHub"],
      ["_startIpcCapture", "null"],
      ["apiRef", "null"],
    ];

    for (const [key, kind] of teardown) {
      const value = ctx[key];
      switch (kind) {
        case "timeout":
          if (value) clearTimeout(value);
          ctx[key] = null;
          break;
        case "interval":
          if (value) clearInterval(value);
          ctx[key] = null;
          break;
        case "timeoutSet":
          if (!value) break;
          for (const t of value) clearTimeout(t);
          value.clear();
          break;
        case "timeoutMap":
          if (!value) break;
          for (const timer of value.values()) clearTimeout(timer);
          value.clear();
          break;
        case "intervalMap":
          if (!value) break;
          for (const timer of value.values()) clearInterval(timer);
          value.clear();
          break;
        case "coalesceMap":
          if (!value) break;
          for (const entry of value.values()) {
            clearTimeout(entry.timer);
            clearTimeout(entry.asyncTimer);
          }
          value.clear();
          break;
        case "awakeWaiters":
          if (!value) break;
          for (const list of value.values()) {
            for (const entry of list) {
              try {
                entry.release("cancelled");
              } catch (_) { /* cleanup */ }
            }
          }
          value.clear();
          break;
        case "closeMap":
          if (!value) break;
          for (const p2p of value.values()) {
            try {
              p2p.close();
            } catch (_) { /* cleanup */ }
          }
          value.clear();
          break;
        case "killMap":
          if (!value) break;
          for (const proc of value.values()) {
            try {
              proc.kill("SIGTERM");
            } catch (_) { /* cleanup */ }
          }
          value.clear();
          break;
        case "disconnectMap":
          if (!value) break;
          for (const wr of value.values()) {
            try {
              wr.disconnect();
            } catch (_) { /* cleanup */ }
          }
          value.clear();
          break;
        case "debounceMap":
          if (!value) break;
          for (const debounced of value.values()) debounced.clear();
          value.clear();
          break;
        case "deviceManager":
          if (value) {
            if (value.mq) {
              try {
                value.mq.stop();
              } catch (_) { /* cleanup */ }
            }
            if (value.stopLocalDevices) {
              try {
                value.stopLocalDevices();
              } catch (_) { /* cleanup */ }
            }
          }
          ctx[key] = null;
          break;
        case "localManager":
          if (value) {
            try {
              value.stopLocalDevices();
            } catch (_) { /* cleanup */ }
          }
          ctx[key] = null;
          break;
        case "stopHub":
          if (value) {
            try {
              value.stop();
            } catch (_) { /* cleanup */ }
          }
          ctx[key] = null;
          break;
        case "clear":
          if (value) value.clear();
          break;
        case "null":
          ctx[key] = null;
          break;
      }
    }
    this._ctx = null;
  },
};
