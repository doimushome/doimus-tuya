const WebRTCSignaling = require("../camera/WebRTCSignaling");
const { OpenApiWake } = require("../camera/openapi-wake");
const { AppBrokerWake } = require("../camera/app-broker-wake");
const {
  applySchemaOverride,
  mapTuyaStatusToDoimusState,
  determineCapabilities,
  getDoimusType,
} = require("./state-mapper");
const {
  startP2P,
  stopP2P,
  startStreamAllocation,
  stopStreamAllocation,
  waitForAwake,
} = require("../camera/camera-streaming");
const { isIRControlHub } = require("./TuyaDevice");
const {
  isMotionEventDp,
  generateUUID,
  isCameraDevice,
  cameraStatusWithShadow,
} = require("./plugin-utils");
const { ENERGY_FORCE_CODES } = require("./energy-registers");

// A device whose schema carries a datapoint only a metering device exposes (a
// cur_* reading or an energy register). Those are exactly the devices whose
// account-list state is a placeholder rather than a reading.
const isMeteringDevice = (device) =>
  (device.schema || []).some((s) => ENERGY_FORCE_CODES.has(s.code));

// A relay URL is only real for an AWAKE camera. Allocating for a sleeping one
// yields a dead URL, and by the time the DP-149 awake edge triggers a
// re-allocation the camera has often dropped again. Measured: allocating once the
// camera reports awake gave 253 frames in 130s; allocating first gave none.
const AWAKE_WAIT_TIMEOUT_MS = 30000;

// Declarative UI descriptor — rendered generically by the mobile app.
// Built from the registered capabilities so each device only surfaces rows
// it can actually serve. Returns undefined for devices whose built-in UI
// (lights, plain switches, simple sensors) is already a good fit.
function buildUiDescriptor(type, capabilities) {
  const has = (key) =>
    capabilities instanceof Set ? capabilities.has(key) : (capabilities || []).includes(key);
  const rows = [];
  let title = "Device";

  // Row templates: each is [capabilityKey, rowObjectOrNull]. The rowObject
  // may use `key` (capability name) or override it. `cond` adds extra gates.
  const toggle = (key, label) => ({ type: "toggle", key, label });
  const value = (key, label, extra = {}) => ({ type: "value", key, label, ...extra });

  const SENSOR_EXTRAS = [
    ["pm25", "PM2.5", "µg/m³"], ["pm10", "PM10", "µg/m³"], ["pm1", "PM1", "µg/m³"],
    ["co2", "CO₂", "ppm"], ["tvoc", "TVOC", "ppb"], ["formaldehyde", "Formaldehyde", "mg/m³"],
    ["air_quality", "Air quality", ""], ["uv_index", "UV index", ""],
    ["illuminance", "Illuminance", "lux"], ["noise", "Noise", "dB"],
    ["pressure", "Pressure", "hPa"], ["windspeed", "Wind speed", "m/s"],
    ["wind_direction", "Wind direction", ""], ["rainfall", "Rainfall", "mm"],
    ["soil_moisture", "Soil moisture", "%"], ["soil_temperature", "Soil temperature", "°C"],
  ];

  const THERMOSTAT_OPTIONS = [
    { value: 0, label: "Off" }, { value: 1, label: "Heat" },
    { value: 2, label: "Cool" }, { value: 3, label: "Auto" },
  ];
  const BLIND_CONTROL = [{ value: "open", label: "Open" }, { value: "stop", label: "Stop" }, { value: "close", label: "Close" }];
  const BLIND_POSITION = [{ value: 100, label: "Open" }, { value: 0, label: "Close" }];
  const ROBOT_CONTROL = [
    { value: "forward", label: "Forward" },
    { value: "turn_left", label: "Left" },
    { value: "stop", label: "Stop" },
    { value: "turn_right", label: "Right" },
    { value: "backward", label: "Backward" },
  ];

  // Add a row if the capability is present. `rowFn` returns the row object.
  const add = (key, rowFn) => { if (has(key)) rows.push(rowFn(key)); };

  switch (type) {
    case "water_heater":
    case "thermostat":
    case "air_conditioner":
      // The app localizes the descriptor title; keep the climate rows identical
      // so a reversible AC gets the same Off/Heat/Cool/Auto mode segment.
      title = type === "air_conditioner" ? "Air conditioner"
        : type === "water_heater" ? "Water heater" : "Thermostat";
      add("on", (k) => toggle(k, "On/Off"));
      if (has("target_temp")) rows.push({ type: "stepper", key: "target_temp", label: "Target temperature", min_key: "min_target_temp", max_key: "max_target_temp", step: 0.5, unit: "celsius" });
      add("temperature", (k) => value(k, "Current temperature", { unit: "celsius" }));
      add("humidity", (k) => value(k, "Humidity", { format: "percent" }));
      if (has("heating_mode")) rows.push({ type: "segment", key: "heating_mode", label: "Mode", options: THERMOSTAT_OPTIONS });
      add("eco_mode", (k) => toggle(k, "Eco"));
      add("frost_protection", (k) => toggle(k, "Frost protection"));
      add("child_lock", (k) => toggle(k, "Child lock"));
      break;

    case "air_purifier":
    case "humidifier":
    case "fan":
      title = type === "air_purifier" ? "Air purifier" : type === "humidifier" ? "Humidifier" : "Fan";
      add("on", (k) => toggle(k, "On/Off"));
      if (has("rotation_speed")) rows.push({ type: "slider", key: "rotation_speed", label: "Fan speed", min: 0, max: 100, step: 10, unit: "%" });
      add("swing", (k) => toggle(k, "Swing"));
      add("anion", (k) => toggle(k, "Ionizer"));
      break;

    case "blind":
      title = "Blind";
      if (has("position")) rows.push({ type: "slider", key: "position", label: "Position", min: 0, max: 100, step: 1, unit: "%" });
      if (has("control")) rows.push({ type: "segment", key: "control", label: "Control", options: BLIND_CONTROL });
      else if (has("position")) rows.push({ type: "segment", key: "position", label: "Control", options: BLIND_POSITION });
      break;

    case "camera":
    case "doorbell":
      title = "Camera";
      // No "Live view" button: the app renders its own camera section (the
      // player over the snapshot) for a camera/doorbell with the `video`
      // capability, and that path does WebRTC with its own P2P fallback. A
      // plugin button only sends `p2p_start`, which dials the device's LAN
      // address and fails for the battery cameras the cloud reports as WAN-only.
      add("privacy_mode", (k) => toggle(k, "Privacy mode"));
      add("night_vision", (k) => toggle(k, "Night vision"));
      add("floodlight", (k) => toggle(k, "Floodlight"));
      add("siren", (k) => toggle(k, "Siren"));
      add("recording", (k) => toggle(k, "Recording"));
      break;

    case "outlet":
    case "switch":
    case "vacuum":
      if (has("power") || has("voltage") || has("current") || has("energy")) {
        title = "Energy";
        add("on", (k) => toggle(k, "On/Off"));
        add("power", (k) => value(k, "Power", { unit: "W" }));
        add("voltage", (k) => value(k, "Voltage", { unit: "V" }));
        add("current", (k) => value(k, "Current", { unit: "A" }));
        add("energy", (k) => value(k, "Energy", { unit: "kWh" }));
      }
      if (has("control") || has("spray_mode") || has("fault")) {
        title = "Robot";
        if (!rows.some((r) => r.key === "on")) add("on", (k) => toggle(k, "Cleaning"));
        add("mode", (k) => value(k, "Mode"));
        if (has("control")) rows.push({ type: "segment", key: "control", label: "Direction", options: ROBOT_CONTROL });
        add("spray_mode", (k) => value(k, "Spray"));
        add("fault", (k) => value(k, "Fault"));
      }
      break;

    case "sensor":
    case "weather_station":
    case "air_quality": {
      const extras = SENSOR_EXTRAS.filter(([key]) => has(key));
      if (extras.length > 0) {
        title = type === "weather_station" ? "Weather station" : "Air quality";
        if (has("temperature")) rows.push({ type: "value", key: "temperature", label: "Temperature", unit: "celsius" });
        if (has("humidity")) rows.push({ type: "value", key: "humidity", label: "Humidity", format: "percent" });
        for (const [key, label, unit] of extras) rows.push({ type: "value", key, label, unit });
      }
      break;
    }
  }

  if (rows.length === 0) return undefined;
  return { ui: { sections: [{ title, rows }] } };
}

/**
 * Register the account's devices with the hub.
 *
 * `devices` narrows the run to a subset — a device that joins the account
 * while the plugin is running is registered through the same path as the ones
 * listed at boot, instead of a second copy of it.
 */
async function registerDevicesWithDoimus(api, dm, options, ctx, log, devices) {
  const list = devices || dm.devices;
  if (!list || list.length === 0) {
    log("warn", "No devices found.");
    return;
  }

  log("info", `Registering ${list.length} Tuya device(s) with Doimus.`);

  let index = -1;
  for (const device of list) {
    index += 1;
    // One torn entry must not kill the other 19: the account's home device
    // list has already handed out a device with no id, which threw out of
    // generateUUID's sha256 and aborted start() past its action handler —
    // leaving the plugin half-init (actions answered, commands buffered
    // forever). Skip it loudly instead.
    if (!device || typeof device.id !== "string" || device.id === "") {
      log(
        "error",
        `Device #${index} in the account has no id ${describeDeviceShape(device)} — skipped (device registration continues)`,
      );
      continue;
    }
    try {
      if (isIRControlHub(device)) continue;
      applySchemaOverride(device, options);
      const type = getDoimusType(device, options);
      if (type === "hidden") continue;

      const doimusID = generateUUID(device.id);
      const capabilities = determineCapabilities(device, type);
      log(
        "debug",
        `Device "${device.name}": category=${device.category} type=${type} ` +
          `capabilities=[${capabilities.join(",")}] ` +
          `schema=[${(device.schema || []).map((s) => s.code).join(",")}] ` +
          `status=[${(device.status || []).map((s) => s.code).join(",")}]`,
      );

      for (const item of device.status || []) {
        if (isMotionEventDp(item.code)) {
          item.value = "";
        }
      }

      // The account's device list carries the DP model with placeholder values,
      // not the device's readings: a meter's lifetime register reads 0 there
      // while the meter shows thousands of kWh, a live switch reads off, and a
      // blind's position reads 0 (closed) even when the curtain is open. Registering
      // around that state anchors the hub on the placeholder — booking a meter's
      // whole lifetime as one day's consumption, or showing every curtain closed
      // until the first push that may never arrive for a device that does not
      // change. Read the device first, folding in the energy registers the status
      // endpoint omits; if the read fails, register without a reading rather than
      // with a fabricated one.
      let readStatus = cameraStatusWithShadow(device, ctx.cameraShadow);
      let readOnline;
      let readOK = false;
      // Blinds (and other position-reporting devices) register with a placeholder
      // position of 0, so a fresh app install shows every curtain closed. Read the
      // real position at registration, the same way metering devices are read.
      const needsInitialRead =
        isMeteringDevice(device) || type === "blind";
      if (needsInitialRead) {
        try {
          const info = await dm.getDeviceInfo(device.id);
          if (info && info.success !== false && info.result) {
            readOK = true;
            readOnline = info.result.online;
            readStatus = await dm.withWithheldEnergyRegisters(
              device.id,
              info.result.status || [],
            );
          }
        } catch (e) {
          log(
            "debug",
            `Device "${device.name}": initial status read failed (${e.message || e})`,
          );
        }
      }

      const initialState = mapTuyaStatusToDoimusState(
        device,
        readStatus,
        options,
      );
      if (readOnline !== undefined) initialState.online = readOnline;
      // A placeholder zero must never seed the hub's energy baseline.
      if (!readOK) delete initialState.energy;

      const tempSetSchema = device.schema.find(
        (s) => s.code === "temp_set" || s.code === "target_temp",
      );
      if (
        tempSetSchema &&
        tempSetSchema.property &&
        tempSetSchema.property.min !== undefined &&
        tempSetSchema.property.max !== undefined
      ) {
        const scale =
          tempSetSchema.property.scale != null
            ? Math.pow(10, tempSetSchema.property.scale)
            : 1;
        initialState.min_target_temp = tempSetSchema.property.min / scale;
        initialState.max_target_temp = tempSetSchema.property.max / scale;
      }

      api.registerDevice({
        id: doimusID,
        name: device.name,
        type: type,
        capabilities: capabilities,
        state: initialState,
        metadata: buildUiDescriptor(type, capabilities),
      });

      // The hub preserves state keys a re-registration no longer sends, so a
      // camera's state can outlive the reading behind it. Drop the keys this
      // device cannot source: `on` with no writable on/off DP (the card would
      // read On forever), and `sd_used_percent` when the status reports no
      // usable card (an old percentage would show forever).
      if (type === "camera") {
        const noSdCard = (readStatus || []).some(
          (s) =>
            (s.code === "sd_storge" || s.code === "sd_storage") &&
            !(Number(String(s.value ?? "").split("|")[0]) > 0),
        );
        const staleKeys = [];
        if (!capabilities.includes("on")) staleKeys.push("on");
        if (noSdCard) staleKeys.push("sd_used_percent");
        if (staleKeys.length) {
          api.updateDeviceState(doimusID, { _remove_state: staleKeys });
        }
      }

      ctx.doimusDeviceMap.set(doimusID, device.id);
      ctx.doimusDeviceMap.set(device.id, doimusID);
      ctx.lastKnownState.set(device.id, initialState);
    } catch (e) {
      log(
        "error",
        `Device "${device.name}" (${device.id}) failed to register: ${e.message || e} — skipped (device registration continues)`,
      );
    }
  }

  log("info", "Device registration complete.");
}

// Names only the keys a malformed device entry does carry — enough to
// identify which list broke, no values.
function describeDeviceShape(device) {
  if (!device || typeof device !== "object") return "(not an object)";
  return `(fields=[${Object.keys(device).join(",")}])`;
}

// The official app holds a battery camera awake by keeping its IPC session alive
// for the whole stream — the camera's button stays orange while it streams and
// goes dark the moment streaming stops. That is the mechanism, not a one-shot
// wake: a single IPC-broker wake only buys ~2 seconds (measured), which is not
// enough for a media session to form, so the relay gets a URL and nothing to
// carry. Repeat the wake for as long as a viewer is attached.
//
// The loop is self-terminating: it stops the moment the stream allocation is
// gone, so no failure path can leave a battery camera held awake.
const KEEP_AWAKE_INTERVAL_MS = 5000;

function stopKeepAwake(deviceID, ctx) {
  if (!ctx._keepAwakeTimers) return;
  const timer = ctx._keepAwakeTimers.get(deviceID);
  if (timer) {
    clearInterval(timer);
    ctx._keepAwakeTimers.delete(deviceID);
  }
}

// The wake broker only exists while a camera is being held awake: when no
// keep-awake timer survives, close it so the plugin holds no IPC link open
// for a camera nobody watches. A "restart this viewer's loop" must not
// release — that's why this is called by the stop paths only, never from
// startKeepAwake itself. A warmup probe session is closed with it.
// One signaling session per plugin lifetime while it is in use: every
// webrtc-configs call mints a fresh moto/session and Tuya keeps only the
// newest, so two OpenApiWake instances make the older one's wakes silent.
// Both the probe and the relay share this one instance.
function getWake(dm, ctx, log) {
  if (!ctx._sharedWake) ctx._sharedWake = new OpenApiWake(dm.api, log);
  return ctx._sharedWake;
}

function releaseWakeBrokerIfIdle(ctx) {
  const timers = ctx._keepAwakeTimers;
  if (ctx._openApiWake && (!timers || timers.size === 0)) {
    ctx._openApiWake.end();
    ctx._openApiWake = null;
    ctx._sharedWake = null;
    ctx._offerKeepAlive = false;
    if (ctx._appWake) {
      try { ctx._appWake.end(); } catch (_) {}
      ctx._appWake = null;
    }
  }
}

function startKeepAwake(deviceID, tuyaDevice, ctx, dm, log) {
  // The wake fans out over the OpenAPI open-iot-hub broker
  // (openapi-wake.js) on the renewable project credential —
  // the one channel a battery camera's IPC subsystem listens
  // on that this plugin can still publish to.
  // Reuse the single shared session — a second one mints a new moto and
  // makes the older session's wakes silent.
  if (!ctx._openApiWake) {
    ctx._openApiWake = getWake(dm, ctx, log);
    const uid = dm.api.tokenInfo && dm.api.tokenInfo.uid;
    ctx._openApiWake.connect(uid).catch((e) =>
      log("warn", `[Relay] wake broker unavailable: ${e.message || e}`),
    );
  }
  if (!ctx._keepAwakeTimers) ctx._keepAwakeTimers = new Map();
  stopKeepAwake(deviceID, ctx);

  // The allocation takes tens of seconds to spawn ffmpeg (it waits out the
  // camera's boot delay), so "no process yet" must not be read as "stream gone":
  // doing that self-terminated the loop on its very first tick and let the camera
  // fall asleep again. Only release once a stream has actually been seen and has
  // since gone.
  let sawStream = false;
  const tick = () => {
    const streaming = ctx._streamAllocProcs && ctx._streamAllocProcs.get(deviceID);
    if (streaming) {
      sawStream = true;
    } else if (sawStream) {
      log("info", `[Relay] stream gone — releasing "${tuyaDevice.name}" so it can sleep`);
      stopKeepAwake(deviceID, ctx);
      releaseWakeBrokerIfIdle(ctx);
      return;
    }
    // The wake that reaches a battery camera goes over the
    // OpenAPI IPC broker at QoS 1 (see openapi-wake.js) — the
    // app-gateway wake publish is gone with the 72h session
    // it rode on, and the Device Sharing broker has no wake
    // topic to publish to.
    ctx._openApiWake.sendWake(tuyaDevice.id, tuyaDevice.local_key);
    // Re-offer on each tick while the camera has not reported awake: a
    // battery peephole boots late and only engages the signaling session
    // when an offer is waiting for it. Stop once DP149 confirms awake.
    if (ctx._offerKeepAlive && !require("../camera/awake").isCameraAwake(tuyaDevice, ctx)) {
      try {
        ctx._openApiWake.sendProbeOffer();
      } catch (_) {
        /* session may be closing — the CRC keep-awake stands */
      }
    }
  };

  tick();
  const timer = setInterval(tick, KEEP_AWAKE_INTERVAL_MS);
  timer.unref();
  ctx._keepAwakeTimers.set(deviceID, timer);
  log(
    "info",
    `[Relay] holding "${tuyaDevice.name}" awake on the OpenAPI IPC broker (every ${KEEP_AWAKE_INTERVAL_MS}ms while the viewer stays)`,
  );
}

async function handleWebRTCCommand(deviceID, value, tuyaDevice, ctx, dm, api, log) {
  if (!ctx._webrtcClients) ctx._webrtcClients = new Map();

  // Explicit go2rtc-aligned warmup: webrtc-configs → IPC broker (subscribe
  // source topic) → CRC32 wake, using the canonical key. Runs the same
  // warmup the relay now uses, then reports the bind proof (uid, moto,
  // key fingerprint, topics) so a silent wake can be attributed. Stops
  // nothing and starts no stream — a pure wake probe.
  if (value.action === "warmup" || value.event === "warmup") {
    log("info", `[Warmup] probe for "${tuyaDevice.name}" id=${tuyaDevice.id}`);
    try {
      const wake = getWake(dm, ctx, log);
      const info = await wake.warmup(tuyaDevice.id, tuyaDevice.local_key);
      log(
        "info",
        `[Warmup] sent via canonical key len=${wake.localKey.length} moto=${info.motoId || "<empty>"} ice=${info.ice} sink=${wake.sinkTopic || "<none>"} src=${wake.sourceTopic || "<none>"}`,
      );
      // go2rtc's second half on the same session: a probe offer to the sink
      // topic. If the camera answers here, the wake path works and the
      // relay's DP149-gate is the thing to fix; if nothing arrives, the
      // wake itself is ineffective and the fix belongs elsewhere.
      try {
        wake.sendProbeOffer();
        // Keep the session open a full wake window so a slow answer is
        // observed — the relay's own 30s gate would cut it off too early.
        await new Promise((r) => setTimeout(r, 60000));
        log("info", `[Warmup] probe window closed for "${tuyaDevice.name}" — see rx lines above for any answer`);
      } catch (e) {
        log("warn", `[Warmup] probe offer failed: ${e.message || e}`);
      }
      return;
    } catch (e) {
      log("warn", `[Warmup] failed for "${tuyaDevice.name}": ${e.message || e}`);
      return;
    }
  }

  // Relay-only live view. A battery camera never answers WebRTC, so the app asks
  // for the hub relay directly: wake the camera and run the relay ffmpeg without
  // ever constructing a WebRTCSignaling client. Nothing below this point runs,
  // and ctx._webrtcClients is never touched — the plugin produces the MJPEG and
  // the hub serves it.
  if (value.action === "relay_start" || value.event === "relay_start") {
    log("info", `[Relay] START device="${tuyaDevice.name}" id=${tuyaDevice.id}`);
    // go2rtc-aligned warmup first: webrtc-configs canonical key + IPC
    // broker with the source topic subscribed, then the CRC32 wake. The
    // keep-awake loop below keeps publishing on this same warmed session.
    try {
      if (!ctx._openApiWake) ctx._openApiWake = getWake(dm, ctx, log);
      const info = await ctx._openApiWake.warmup(tuyaDevice.id, tuyaDevice.local_key);
      if (ctx._openApiWake.localKey && ctx._openApiWake.localKey !== tuyaDevice.local_key) {
        tuyaDevice.local_key = ctx._openApiWake.localKey;
        log("info", `[Relay] canonical key adopted for "${tuyaDevice.name}" (webrtc-configs)`);
      }
      log("info", `[Relay] warmup ok moto=${info.motoId || "<empty>"} ice=${info.ice}`);
      // The offer is what actually engages a sleeping peephole — measured:
      // a probe offer at 13:49:56 produced DP149 at 13:50:27, while CRC-only
      // wakes got no response. Send one now on the same warmed session, and
      // re-send on the keep-awake ticks while the viewer waits (go2rtc does
      // the same for late-booting battery cameras).
      ctx._openApiWake.sendProbeOffer();
      ctx._offerKeepAlive = true;
    } catch (e) {
      log("warn", `[Relay] warmup failed, falling back to keep-awake only: ${e.message || e}`);
    }
    // The camera only answers the CRC wake on the Smart Life APP broker —
    // publishing it on the OpenAPI and Sharing brokers is accepted by those
    // brokers but never reaches the device. Do that first, then keep the
    // OpenAPI session as the signalling/offer path.
    try {
      if (!ctx._appWake) ctx._appWake = new AppBrokerWake(ctx._options || {}, log);
      await ctx._appWake.wake(tuyaDevice.id, tuyaDevice.local_key, { repeats: 3, intervalMs: 2500 });
      log("info", `[Relay] app-broker wake sent for "${tuyaDevice.name}"`);
    } catch (e) {
      log("warn", `[Relay] app-broker wake failed: ${e.message || e}`);
    }

    // The wake that actually reaches a battery camera goes over the
    // OpenAPI IPC broker at QoS 1 — see openapi-wake.js.
    startKeepAwake(deviceID, tuyaDevice, ctx, dm, log);
    // Wake, confirm the camera is actually up, and only then allocate — the order
    // that produces frames. The keep-awake started above is what gets it there.
    // The wait is the DP-149 edge waiter the stream allocation uses: it
    // returns as soon as the camera says it is awake, and the timer is only
    // the fallback for a camera whose DP 149 never reaches us.
    await waitForAwake(
      ctx,
      deviceID,
      tuyaDevice,
      log,
      tuyaDevice.name,
      AWAKE_WAIT_TIMEOUT_MS,
    );
    // The camera and this plugin share a LAN: the direct P2P tunnel loses no
    // packets, while every Tuya cloud-relay hop does (the glitch smears the
    // user sees). Dial it first; the cloud relay stays as the fallback for a
    // camera we cannot reach on the LAN.
    const p2pOk = await startP2P(deviceID, tuyaDevice, ctx, log, api).catch(
      (e) => {
        log("warn", `[Relay] P2P dial failed: ${e.message || e}`);
        return false;
      },
    );
    if (!p2pOk) {
      log(
        "info",
        `[Relay] no LAN P2P for "${tuyaDevice.name}" — falling back to the cloud relay`,
      );
      startStreamAllocation(deviceID, tuyaDevice, ctx, log, api).catch((e) =>
        log("debug", `[Relay] allocate failed: ${e.message || e}`),
      );
    }
    return;
  }

  if (value.action === "relay_stop" || value.event === "relay_stop") {
    log("info", `[Relay] STOP device="${tuyaDevice.name}"`);
    stopKeepAwake(deviceID, ctx);
    releaseWakeBrokerIfIdle(ctx);
    stopP2P(deviceID, ctx, log);
    stopStreamAllocation(deviceID, ctx, log);
    if (ctx._flushLatestStill) ctx._flushLatestStill(ctx, deviceID);
    return;
  }

  if (value.action === "start") {
    log(
      "info",
      `[WebRTC] START device="${tuyaDevice.name}" id=${tuyaDevice.id} category=${tuyaDevice.category} online=${tuyaDevice.online} ip=${tuyaDevice.ip || tuyaDevice.ip_address || "?"} localKeyLen=${(tuyaDevice.local_key || "").length}`,
    );
    const existing = ctx._webrtcClients.get(deviceID);
    if (existing) {
      try {
        existing.disconnect();
      } catch (_) {}
      ctx._webrtcClients.delete(deviceID);
    }

    const wr = new WebRTCSignaling(dm.api, log);
    ctx._webrtcClients.set(deviceID, wr);

    // The stream-allocation API call is what triggers the cloud push that
    // actually wakes battery cameras (per the Smart Life app analysis). Fire it
    // in parallel — if the camera is a battery peephole, this is the wake.
    if (isCameraDevice(tuyaDevice)) {
      startStreamAllocation(deviceID, tuyaDevice, ctx, log, api).catch((e) =>
        log("debug", `[StreamAlloc] Failed: ${e.message || e}`),
      );
    }

    wr.on("config", (cfg) => {
      api.sendWebrtcSignaling(deviceID, { event: "config", ...cfg });
    });
    wr.on("answer", (d) => {
      api.sendWebrtcSignaling(deviceID, { event: "answer", ...d });
      try {
        wr.sendResolution(0);
      } catch (_) {}
    });
    wr.on("candidate", (d) => {
      api.sendWebrtcSignaling(deviceID, { event: "candidate", ...d });
    });
    wr.on("disconnect", (d) => {
      api.sendWebrtcSignaling(deviceID, { event: "disconnect", ...d });
    });
    wr.on("error", (e) => {
      api.sendWebrtcSignaling(deviceID, {
        event: "error",
        message: e.message || String(e),
      });
    });

    try {
      await wr.start(tuyaDevice.id, tuyaDevice.local_key, ctx._options);
    } catch (e) {
      log("warn", `[WebRTC] Start failed: ${e.message || e}`);
      api.sendWebrtcSignaling(deviceID, {
        event: "error",
        message: e.message || "WebRTC start failed",
      });
      ctx._webrtcClients.delete(deviceID);
    }
    return;
  }

  // The hub tells us when the last viewer of the camera's stream went away —
  // including a client that vanished without a disconnect. Stop the relay now
  // rather than leaving a battery camera awake and streaming into the void.
  if (value.event === "stream_idle") {
    log("info", `[WebRTC] stream idle for "${tuyaDevice.name}" — stopping the relay`);
    const idle = ctx._webrtcClients && ctx._webrtcClients.get(deviceID);
    if (idle) {
      try {
        idle.sendDisconnect();
      } catch (_) { /* already gone */ }
      try {
        idle.disconnect();
      } catch (_) { /* already gone */ }
      ctx._webrtcClients.delete(deviceID);
    }
    // Covers the relay path too: no _webrtcClients entry exists
    // there, so without this the keep-awake loop would keep
    // waking a battery camera nobody is watching.
    stopKeepAwake(deviceID, ctx);
    releaseWakeBrokerIfIdle(ctx);
    stopP2P(deviceID, ctx, log);
    stopStreamAllocation(deviceID, ctx, log);
    if (ctx._flushLatestStill) ctx._flushLatestStill(ctx, deviceID);
    return;
  }

  const wr = ctx._webrtcClients.get(deviceID);
  if (!wr) {
    api.sendWebrtcSignaling(deviceID, {
      event: "error",
      message: "No active WebRTC session — call 'start' first",
    });
    return;
  }

  if (value.event === "offer") {
    wr.sendOffer(value.sdp, value.stream_type);
  } else if (value.event === "candidate") {
    wr.sendCandidate(value.candidate);
  } else if (value.event === "disconnect" || value.action === "stop") {
    // `action:"stop"` is what some clients send to end a session; without this
    // it fell through silently and left the relay running.
    wr.sendDisconnect();
    wr.disconnect();
    ctx._webrtcClients.delete(deviceID);
    // Live view is over, so its ffmpeg must stop too: left running, ffmpeg keeps
    // pushing MJPEG frames and every frame makes the app reload the timeline
    // (the view flickers and the activity list churns).
    stopStreamAllocation(deviceID, ctx, log);
  }
}

async function handleIRCommand(
  deviceID,
  key,
  value,
  tuyaDevice,
  ctx,
  dm,
  api,
  log,
) {
  if (tuyaDevice.category === "infrared_ac") {
    const cur = {};
    for (const s of tuyaDevice.status || []) {
      if (s.code === "power") cur.power = Number(s.value);
      if (s.code === "mode") cur.mode = Number(s.value);
      if (s.code === "temp") cur.temp = Number(s.value);
      if (s.code === "wind") cur.wind = Number(s.value);
    }
    if (key === "on") cur.power = value === true ? 1 : 0;
    if (key === "target_temp") cur.temp = Number(value);
    if (key === "heating_mode") cur.mode = Number(value);
    if (key === "rotation_speed") cur.wind = Number(value);
    await dm.sendInfraredACCommands(
      tuyaDevice.parent_id,
      tuyaDevice.id,
      cur.power,
      cur.mode,
      cur.temp,
      cur.wind,
    );
    const newState = {};
    if (cur.power !== undefined) newState.on = cur.power === 1;
    if (cur.temp !== undefined) newState.target_temp = cur.temp;
    if (cur.mode !== undefined) newState.heating_mode = cur.mode;
    if (cur.wind !== undefined) newState.rotation_speed = cur.wind;
    api.updateDeviceState(deviceID, newState);
    ctx.lastKnownState.set(tuyaDevice.id, {
      ...ctx.lastKnownState.get(tuyaDevice.id),
      ...newState,
    });
  } else {
    const keyList = tuyaDevice.remote_keys && tuyaDevice.remote_keys.key_list;
    if (keyList && key === "on") {
      const powerKey = keyList.find(
        (k) => k.key === "power" || /power/i.test(k.key_name || ""),
      );
      if (powerKey) {
        await dm.sendInfraredCommands(
          tuyaDevice.parent_id,
          tuyaDevice.id,
          5,
          0,
          powerKey.key,
          powerKey.key_id,
        );
        api.updateDeviceState(deviceID, { on: value === true });
        ctx.lastKnownState.set(tuyaDevice.id, {
          ...ctx.lastKnownState.get(tuyaDevice.id),
          on: value === true,
        });
      }
    }
  }
}

module.exports = {
  registerDevicesWithDoimus,
  buildUiDescriptor,
  handleWebRTCCommand,
  handleIRCommand,
};
