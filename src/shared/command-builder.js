const { kelvinToTuyaTemp } = require("./state-mapper");

function buildCommand(commandSchemas, code, value) {
  const schema = commandSchemas.find((s) => s.code === code);
  if (schema) {
    const { type } = schema;
    const scale =
      schema.property?.scale != null ? Math.pow(10, schema.property.scale) : 1;

    if (type === "Integer" && schema.property?.min !== undefined && schema.property?.max !== undefined) {
      if (typeof value !== "number" || isNaN(value)) return { code, value: null };
      const realMin = schema.property.min / scale;
      const realMax = schema.property.max / scale;
      value = Math.max(realMin, Math.min(realMax, value));
      return { code, value: Math.round(value * scale) };
    }

    if (type === "Enum") {
      return { code, value: String(value) };
    }

    if (type === "Boolean") {
      return { code, value: value === true || value === 1 || value === "true" };
    }

    if (type === "Json") {
      return { code, value: typeof value === "string" ? value : JSON.stringify(value) };
    }

    if (type === "Raw") {
      return { code, value: String(value) };
    }

    if (type === "String") {
      return { code, value: String(value) };
    }
  }
  return { code, value };
}

function sendCommandsDebounced(tuyaDevice, commands, ctx, log) {
  const key = tuyaDevice.id;
  if (!ctx._pendingCommandBatches) ctx._pendingCommandBatches = new Map();

  const existing = ctx._pendingCommandBatches.get(key) || [];
  for (const cmd of commands) {
    const idx = existing.findIndex((e) => e.code === cmd.code);
    if (idx >= 0) existing[idx] = cmd;
    else existing.push(cmd);
  }
  ctx._pendingCommandBatches.set(key, existing);

  // Debounce flush by 50ms: clear any pending timer, then schedule a new one.
  if (!ctx.debounceMap) ctx.debounceMap = new Map();
  if (ctx.debounceMap.has(key)) clearTimeout(ctx.debounceMap.get(key));
  ctx.debounceMap.set(
    key,
    setTimeout(() => {
      ctx.debounceMap.delete(key);
      const batch = ctx._pendingCommandBatches.get(key);
      if (!batch || batch.length === 0) return;
      ctx._pendingCommandBatches.delete(key);
      log("debug", `Sending command batch to ${tuyaDevice.id} (status codes: ${(tuyaDevice.status || []).map((s) => s.code).join(",")}): ${JSON.stringify(batch)}`);
      ctx.deviceManager
        .sendCommands(tuyaDevice.id, batch)
        .catch((e) => log("error", `Command failed for ${tuyaDevice.id}: ${e.message}`));
    }, 50),
  );
}

// Command specs keyed by Doimus command name. Each entry describes how to find
// the target DP code(s) and how to build the value. `match` finds the schema
// entry; `value` transforms the incoming value (defaults to identity).
// `fallback` is an optional DP code used when no schema match is found.
const COMMAND_SPECS = {
  brightness: {
    match: (s) => s.code === "bright_value" || s.code === "bright_value_v2" || s.code === "bright_value_1",
    value: (v) => Math.round((Number(v) / 100) * 1000),
  },
  color_temp: {
    match: (s) => s.code === "temp_value" || s.code === "temp_value_v2",
    value: (v, s) => kelvinToTuyaTemp(v, s.property),
  },
  target_temp: {
    match: (s) => s.code === "temp_set" || s.code === "target_temp",
  },
  heating_mode: {
    match: (s) => s.code === "mode" || s.code === "work_mode" || s.code === "hvac_mode",
  },
  locked: {
    match: (s) => s.code === "lock_state" || s.code === "lock_sta" || s.code === "lock_motor_state",
    value: (v) => v === true,
  },
  child_lock: {
    match: (s) => s.code === "child_lock",
  },
  position: {
    match: (s) => (s.code && s.code.startsWith("percent") && s.code !== "percent_state") || s.code === "position",
    log: true,
  },
  control: {
    match: (s) => s.code === "control" || s.code === "control_back" || s.code === "direction" || s.code === "remote_control" || s.code === "ptz_control" || s.code === "direction_control",
    value: (v) => String(v),
  },
  rotation_speed: {
    match: (s) => (s.code && s.code.startsWith("fan_speed")) || s.code === "wind_speed" || s.code === "suction" || s.code === "suction_power",
  },
  mode: {
    match: (s) => s.code === "work_state" || s.code === "status" || s.code === "clean_state" || s.code === "robot_state",
    fallback: "work_state",
  },
  swing: {
    match: (s) => s.code === "swing" || s.code === "swing_switch" || s.code === "oscillate",
  },
  anion: {
    match: (s) => s.code === "anion" || s.code === "anion_switch" || s.code === "ionizer",
  },
  eco_mode: {
    match: (s) => s.code === "eco" || s.code === "eco_mode" || s.code === "energy_saving",
  },
  night_vision: {
    match: (s) => s.code === "night_vision" || s.code === "infrared_led" || s.code === "night_mode" || s.code === "basic_nightvision",
    value: (v, s) => (s.code === "basic_nightvision" ? (v ? "2" : "1") : v),
  },
  floodlight: {
    match: (s) => s.code === "floodlight" || s.code === "floodlight_switch" || s.code === "floodlight_state",
  },
  siren: {
    match: (s) => s.code === "siren_state" || s.code === "siren_switch" || s.code === "alarm_state",
  },
  privacy_mode: {
    match: (s) => s.code === "basic_private" || s.code === "basics_private" || s.code === "privacy_mode",
  },
  scene: {
    match: (s) => s.code === "scene_data" || s.code === "scene_data_v2" || s.code === "music_data",
  },
  frost_protection: {
    match: (s) => s.code === "frost_protection" || s.code === "anti_freeze",
  },
  recording: {
    match: (s) => s.code === "record_switch" || s.code === "recording_switch" || s.code === "record_state" || s.code === "ipc_record",
  },
  countdown: {
    match: (s) => s.code === "countdown" || s.code === "count_down",
  },
};

function buildDeviceCommands(key, value, tuyaDevice, deviceID, log, ctx) {
  const commands = [];

  // "on" has cascading fallback logic + brightness restore — kept inline.
  if (key === "on") {
    const onSchema = tuyaDevice.schema.find(
      (s) => s.code === "switch_1" || s.code === "switch_fan" || s.code === "fan_switch" || s.code === "switch_go",
    );
    if (onSchema) {
      commands.push({ code: onSchema.code, value: value === true });
    } else if (tuyaDevice.schema.some((s) => s.code === "switch")) {
      commands.push({ code: "switch", value: value === true });
    } else if (tuyaDevice.schema.some((s) => s.code === "light")) {
      commands.push({ code: "light", value: value === true });
      if (value === true) {
        const brightSchema = tuyaDevice.schema.find(
          (s) => s.code === "bright_value" || s.code === "bright_value_v2" || s.code === "bright_value_1",
        );
        if (brightSchema) {
          const currentBright = tuyaDevice.status.find((s) => s.code === brightSchema.code);
          if (currentBright && currentBright.value !== undefined) {
            commands.push(buildCommand(tuyaDevice.schema, brightSchema.code, currentBright.value));
          }
        }
      }
    } else if (tuyaDevice.schema.some((s) => s.code === "switch_led")) {
      commands.push({ code: "switch_led", value: value === true });
    } else {
      const anySwitch = tuyaDevice.schema.find((s) => s.code && s.code.startsWith("switch") && s.mode !== "ro");
      if (anySwitch) {
        commands.push({ code: anySwitch.code, value: value === true });
      }
    }
    return commands;
  }

  // "hue" / "saturation" target the colour_data DP, which Tuya keeps as a hex
  // string — a JSON object is silently dropped. Decode what the device reports,
  // apply the change, then re-encode in the layout the device uses (reference
  // light.py __to_color_v2 / __to_color_common). Kept inline.
  if (key === "hue" || key === "saturation") {
    const colourSchema = tuyaDevice.schema.find((s) => s.code === "colour_data" || s.code === "colour_data_v2");
    if (colourSchema) {
      const currentColour = (tuyaDevice.status || []).find((s) => s.code === colourSchema.code);
      const raw = currentColour ? currentColour.value : undefined;
      let hue = 0;
      let saturation = 0;
      let brightness = 1000;
      if (raw && typeof raw === "object") {
        hue = Number(raw.hue ?? 0);
        saturation = Number(raw.saturation ?? 0);
        brightness = Number(raw.value ?? 1000);
      } else if (typeof raw === "string" && /^[0-9a-f]+$/i.test(raw) && raw.length >= 12) {
        // 12 hex chars is the colour_data_v2 layout (hhhh ssss vvvv); 14 is the
        // undocumented RGB-encoded one (rrggbb hhhh ss vv).
        if (raw.length > 12) {
          hue = parseInt(raw.slice(6, 10), 16);
          saturation = (parseInt(raw.slice(10, 12), 16) * 100) / 255;
          brightness = parseInt(raw.slice(12, 14), 16);
        } else {
          hue = parseInt(raw.slice(0, 4), 16);
          saturation = parseInt(raw.slice(4, 8), 16) / 10;
          brightness = parseInt(raw.slice(8, 12), 16);
        }
      }
      if (key === "hue") hue = Number(value);
      else saturation = Number(value);
      saturation = Math.max(0, Math.min(100, saturation));

      let colour;
      if (typeof raw === "string" && raw.length > 12) {
        // RGB-encoded layout: Tuya wants the colour expanded to RGB first, then
        // hue, saturation and brightness appended (reference __to_color_common).
        const h = ((hue % 360) + 360) % 360;
        const c = (brightness / 1000) * (saturation / 100);
        const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
        const m = brightness / 1000 - c;
        const rgb = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h / 60) % 6]
          .map((n) => Math.round((n + m) * 255).toString(16).padStart(2, "0"))
          .join("");
        colour = rgb +
          Math.round(h).toString(16).padStart(4, "0") +
          Math.round((saturation * 255) / 100).toString(16).padStart(2, "0") +
          Math.round(brightness).toString(16).padStart(2, "0");
      } else {
        colour = [hue, saturation * 10, brightness]
          .map((n) => Math.round(n).toString(16).padStart(4, "0"))
          .join("");
      }
      commands.push({ code: colourSchema.code, value: colour });
    }
    return commands;
  }

  const spec = COMMAND_SPECS[key];
  if (!spec) return commands;

  const schema = tuyaDevice.schema.find((s) => spec.match(s));
  if (schema) {
    const val = spec.value ? spec.value(value, schema) : value;
    const cmd = buildCommand(tuyaDevice.schema, schema.code, val);
    if (spec.log) {
      log("info", `${key.toUpperCase()} command → DP=${schema.code} raw=${value} cmd=${JSON.stringify(cmd)}`);
    }

    // A cover motor ignores a position written while it is already travelling
    // ("set 40% did nothing"), so write a stop first — the reference stops the
    // cover before every set-position write (LocalTuya cover.py
    // async_set_cover_position).
    if (key === "position") {
      const control = tuyaDevice.schema.find((s) => s.code === "control" || s.code === "control_back");
      const reported = control && (tuyaDevice.status || []).find((s) => s.code === control.code);
      const range = control && control.property && control.property.range;
      const stopValue = (Array.isArray(range) && range.find((v) => /stop/i.test(v))) || "stop";
      if (reported && reported.value != null && reported.value !== stopValue) {
        // Some motors leave the last command in the control DP, so a cover that
        // has already reached the end it was heading for is not moving.
        const target = /open|on|fz/i.test(reported.value)
          ? 100
          : /close|off|zz/i.test(reported.value) ? 0 : null;
        const posSchema = tuyaDevice.schema.find(
          (s) => s.code === "percent_state" || s.code === "current_position" || s.code === "percent_control" || s.code === "position",
        );
        const pos = posSchema && (tuyaDevice.status || []).find((s) => s.code === posSchema.code);
        if (!(target != null && pos && Number(pos.value) === target)) {
          const stopDp = tuyaDevice.schema.find((s) => s.code === "stop" || s.code === "stop_switch");
          if (stopDp) commands.push({ code: stopDp.code, value: true });
          else commands.push({ code: control.code, value: stopValue });
        }
      }
    }

    // A colour-temp write needs the brightness beside it or the bulb keeps the
    // old one — the reference co-writes both in one set_dps (LocalTuya light.py
    // async_turn_on, colour-temp branch).
    if (key === "color_temp") {
      const brightSchema = tuyaDevice.schema.find(
        (s) => s.code === "bright_value" || s.code === "bright_value_v2" || s.code === "bright_value_1",
      );
      // An orchestrator writes brightness and temperature in the same tick.
      // The queued brightness is newer than the cached status; co-writing the
      // stale value would undo it when the debounced batch dedupes by DP code.
      const queued = ctx && ctx._pendingCommandBatches && ctx._pendingCommandBatches.get(tuyaDevice.id);
      const queuedBright = queued && brightSchema && queued.find((c) => c.code === brightSchema.code);
      if (!queuedBright) {
        const currentBright = brightSchema && (tuyaDevice.status || []).find((s) => s.code === brightSchema.code);
        if (currentBright && currentBright.value !== undefined) {
          commands.push(buildCommand(tuyaDevice.schema, brightSchema.code, currentBright.value));
        }
      }
    }

    commands.push(cmd);
  } else if (spec.fallback) {
    commands.push(buildCommand(tuyaDevice.schema, spec.fallback, value));
  } else if (spec.log) {
    log("warn", `No writable ${key} DP found for device ${deviceID} ` +
      `(schema: [${(tuyaDevice.schema || []).map((s) => s.code).join(", ")}])`);
  }

  return commands;
}

module.exports = {
  sendCommandsDebounced,
  buildCommand,
  buildDeviceCommands,
};
