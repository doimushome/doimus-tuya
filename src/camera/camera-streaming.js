const crypto = require("crypto");
const util = require("util");
const TuyaP2P = require("./TuyaP2P");
const LocalDevice = require("../local/LocalDevice");
const { localKeyBuffer } = require("../local/key");
const { networkPrefix, sweepHosts } = require("../local/lan-scan");
const { detectProtocol } = require("../local/protocol-detect");
const { isCameraDevice } = require("../shared/plugin-utils");
const { isCameraAwake, hasAwakeSignal } = require("./awake");

// ─── LAN address preference for the P2P dial ────────────────────────────────
//
// The cloud only ever reports a device's WAN address, which a battery camera
// sitting behind NAT never listens on — dialling it is a guaranteed
// ECONNREFUSED. Its real address is on the LAN, and the only way to learn it is
// on the wire (UDP discovery cannot cross Docker's bridge). So the P2P dial
// prefers, in order: an address already matched by the local layer, a private
// address the account happened to report, a previously discovered address, and
// finally a bounded sweep of the configured subnet matched by the device's own
// key. The WAN address stays the last resort.
//
// Bounded on purpose: a sweep that runs long would hold a battery camera awake
// for nothing, so every step has a deadline and the whole scan has a budget.

const DEFAULT_LAN_SCAN_BUDGET_MS = 12000;
const LAN_SWEEP_TIMEOUT_MS = 600;
const LAN_MATCH_TIMEOUT_MS = 900;

// The app's cards request snapshot_latest, not snapshot_live — live frames
// were written under a key nothing reads. Publish the last frame to
// snapshot_latest at a low rate (each write emits a frame_updated event that
// makes the app reload its timeline), plus one final flush when the stream
// stops so the just-seen still stays available on the next open.
const SNAPSHOT_REFRESH_MS = 10000;

function saveLatestStill(ctx, doimusID, api, jpeg, force = false) {
  if (!ctx || !doimusID || !api || !jpeg || !jpeg.length) return;
  if (!ctx._latestStills) ctx._latestStills = new Map();
  const prev = ctx._latestStills.get(doimusID);
  const now = Date.now();
  if (!force && prev && now - prev.at < SNAPSHOT_REFRESH_MS) return;
  try {
    api.updateDeviceImage(doimusID, "snapshot_latest", jpeg, "image/jpeg");
    ctx._latestStills.set(doimusID, { jpeg, at: now });
    ctx._latestStillApi = api;
    ctx._flushLatestStill = flushLatestStill;
  } catch (_) {
    /* a failed still must not break the live frames */
  }
}

function flushLatestStill(ctx, doimusID) {
  const entry = ctx && ctx._latestStills && ctx._latestStills.get(doimusID);
  const api = ctx && ctx._latestStillApi;
  if (!entry || !api) return;
  try {
    api.updateDeviceImage(doimusID, "snapshot_latest", entry.jpeg, "image/jpeg");
    ctx._latestStills.set(doimusID, { jpeg: entry.jpeg, at: Date.now() });
  } catch (_) {}
}

// ─── Transcoder binary ──────────────────────────────────────────────────────
//
// The hub image carries no ffmpeg by design (the hub never execs it; the apt
// variant pulled ~300 MB of shared libraries onto the flash-backed board).
// The plugin resolves its own: a system ffmpeg when the host provides one
// (dev container installs it), otherwise the npm-installer binary, which is
// downloaded per-platform by @ffmpeg-installer's optionalDependencies when
// the plugin is installed. Resolved once and cached.
//
// The npm-installer binary can lose its execute bit (extraction, copy, or a
// reinstall with restrictive permissions), which made every spawn fail with
// EACCES and left the stream dead. Ensure it is executable before use so a
// permission drift self-heals instead of breaking playback.
let _ffmpegBinary = null;

function ensureExecutable(filePath) {
  const fs = require("fs");
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return;
  } catch (_) {
    /* missing execute bit (or otherwise not executable) — fix below */
  }
  try {
    const st = fs.statSync(filePath);
    fs.chmodSync(filePath, st.mode | 0o111);
  } catch (_) {
    /* best effort: read-only fs / permission denied — spawn will report it */
  }
}

function ffmpegBinary() {
  if (_ffmpegBinary) return _ffmpegBinary;
  try {
    const { spawnSync } = require("child_process");
    const probe = spawnSync("ffmpeg", ["-version"], { timeout: 5000 });
    if (probe.status === 0) return (_ffmpegBinary = "ffmpeg");
  } catch (_) {
    /* PATH probe failed — npm-installer next */
  }
  try {
    const fs = require("fs");
    const installer = require("@ffmpeg-installer/ffmpeg");
    if (installer && installer.path && fs.existsSync(installer.path)) {
      ensureExecutable(installer.path);
      return (_ffmpegBinary = installer.path);
    }
  } catch (_) {
    /* not installed */
  }
  // Last resort: spawn will report ENOENT loudly.
  return (_ffmpegBinary = "ffmpeg");
}

/** True for an RFC-1918 IPv4 address (the ranges a LAN address falls in). */
function isPrivateIp(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => Number(p));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (octets[0] === 10) return true;
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
  if (octets[0] === 192 && octets[1] === 168) return true;
  return false;
}

/**
 * The /24 prefix to sweep, cached on the context.
 *
 * There is no way to derive the LAN prefix from inside the container (its own
 * interface is the Docker bridge), so it comes from the configured
 * `options.local.subnet`, from an address the local layer already matched, or
 * from any private address the account reported. With none, there is nothing to
 * sweep and the P2P dial falls back to the WAN address.
 */
function lanPrefixFor(tuyaDevice, ctx) {
  if (!ctx) return null;
  if (ctx._p2pSubnet) return ctx._p2pSubnet;

  const opts = ctx._options || {};
  const configured = opts.local && opts.local.subnet;
  if (configured) {
    const prefix = networkPrefix(configured);
    if (prefix) {
      ctx._p2pSubnet = prefix;
      return prefix;
    }
  }

  const seeds = [];
  if (tuyaDevice && tuyaDevice.lanIp) seeds.push(tuyaDevice.lanIp);
  if (tuyaDevice && isPrivateIp(tuyaDevice.ip)) seeds.push(tuyaDevice.ip);
  for (const d of ctx._provisioned || []) {
    if (d && isPrivateIp(d.ip)) seeds.push(d.ip);
  }
  for (const seed of seeds) {
    const prefix = networkPrefix(seed);
    if (prefix) {
      ctx._p2pSubnet = prefix;
      return prefix;
    }
  }
  return null;
}

/**
 * A LAN address we already know, without touching the network.
 *
 * `lanMatched` is the local layer's word for "this address answered for this
 * device's key"; a private address the account reported counts too. A WAN
 * address is deliberately not returned — the caller keeps it as the fallback.
 */
function pickKnownAddress(tuyaDevice, ctx) {
  if (!tuyaDevice) return null;
  if (tuyaDevice.lanIp && isPrivateIp(tuyaDevice.lanIp)) return tuyaDevice.lanIp;
  const cached = ctx && ctx._p2pLan && ctx._p2pLan.get(tuyaDevice.id);
  if (cached) return cached;
  if (isPrivateIp(tuyaDevice.ip)) return tuyaDevice.ip;
  return null;
}

/**
 * Which live host answers for this device's key.
 *
 * Hosts are probed in parallel (bounded), not host-by-host, so the whole match
 * costs about one host's probe regardless of how many hosts are live or where
 * the camera sits in the sweep order — the sequential matcher missed the camera
 * whenever it was late in the list and the budget ran out first. Returns
 * `{ ip, version }` for the first host that answers, or null.
 */
async function matchHostsByKey(tuyaDevice, ips, opts) {
  const createDeviceFor = opts.createDeviceFor;
  const timeoutMs = opts.timeoutMs || LAN_MATCH_TIMEOUT_MS;
  const candidates = opts.candidates || ["3.4", "3.3", "3.1"];
  const log = opts.log || (() => {});
  const concurrency = opts.concurrency || 8;
  if (!createDeviceFor) return null;

  const queue = (ips || []).slice();
  let found = null;
  const probe = async () => {
    while (queue.length > 0 && !found) {
      const ip = queue.shift();
      let result = null;
      try {
        result = await detectProtocol({
          createDevice: (version) => createDeviceFor(ip, version),
          timeoutMs,
          candidates,
          log,
        });
      } catch (_) {
        result = null;
      }
      if (result && result.device) {
        try {
          result.device.disconnect();
        } catch (_) {
          /* identifying only */
        }
      }
      if (result && !found) {
        found = { ip, version: result.version };
        log("info", `[P2P] Address ${ip} answered as v${result.version}`);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, probe),
  );
  return found;
}

/**
 * Sweep the configured subnet for port 6668 and match the device by its own
 * key. Returns the LAN address, or null when nothing matches within the budget.
 * `deps` lets a test inject the sweep/matcher instead of touching the network.
 */
async function discoverLanAddress(tuyaDevice, ctx, log, deps) {
  const prefix = lanPrefixFor(tuyaDevice, ctx);
  if (!prefix) return null;
  const opts = ctx._options || {};
  const sweep = (deps && deps.sweep) || sweepHosts;
  const match = (deps && deps.match) || matchHostsByKey;
  const budgetMs =
    (deps && deps.budgetMs) ||
    opts.p2pLanScanBudgetMs ||
    DEFAULT_LAN_SCAN_BUDGET_MS;
  const deadline = Date.now() + budgetMs;

  log("info", `[P2P] Sweeping ${prefix}.0/24 for "${tuyaDevice.name}" LAN address`);
  let live;
  try {
    live = await sweep(prefix, {
      timeoutMs: LAN_SWEEP_TIMEOUT_MS,
      concurrency: 64,
    });
  } catch (e) {
    log("debug", `[P2P] LAN sweep failed for "${tuyaDevice.name}": ${e.message}`);
    return null;
  }
  if (!live || live.length === 0) return null;
  if (Date.now() >= deadline) return null;

  let at = null;
  try {
    at = await match(tuyaDevice, live, {
      createDeviceFor: (ip, version) =>
        new LocalDevice({
          id: tuyaDevice.id,
          key: localKeyBuffer(tuyaDevice.local_key) || Buffer.alloc(0),
          ip,
          version,
          name: tuyaDevice.name,
          log,
        }),
      // Most LAN devices are 3.4; 3.3/3.1 cover the older ones.
      candidates: (deps && deps.candidates) || ["3.4", "3.3", "3.1"],
      timeoutMs: LAN_MATCH_TIMEOUT_MS,
      budgetMs: Math.max(500, deadline - Date.now()),
      log,
    });
  } catch (e) {
    log("debug", `[P2P] LAN match failed for "${tuyaDevice.name}": ${e.message}`);
    return null;
  }
  return at ? at.ip : null;
}

/**
 * The address the P2P dial should use: a LAN address when one can be found,
 * otherwise null so the caller keeps the WAN address the cloud reported.
 */
async function resolveP2PAddress(tuyaDevice, ctx, log, deps) {
  const known = pickKnownAddress(tuyaDevice, ctx);
  if (known) return known;
  // A battery camera should not be held awake by a failing scan: the sweep is
  // bounded and a match is cached so later starts skip it entirely.
  const allowScan = !deps || deps.allowScan !== false;
  if (!allowScan) return null;
  const found = await discoverLanAddress(tuyaDevice, ctx, log, deps);
  if (found) {
    if (!ctx._p2pLan) ctx._p2pLan = new Map();
    ctx._p2pLan.set(tuyaDevice.id, found);
  }
  return found;
}

// ─── Per-device cancellation epoch for startP2P ─────────────────────────────
//
// A stop can arrive while a start is still waiting out the boot delay or the
// LAN sweep. Without this the pending start would carry on and dial after the
// stop, holding a battery camera awake for a viewer that has already left. Same
// idea as the stream-allocation epoch below.
function bumpP2PEpoch(ctx, doimusID) {
  if (!ctx._p2pEpoch) ctx._p2pEpoch = new Map();
  const next = (ctx._p2pEpoch.get(doimusID) || 0) + 1;
  ctx._p2pEpoch.set(doimusID, next);
  return next;
}

function p2pEpoch(ctx, doimusID) {
  return (ctx._p2pEpoch && ctx._p2pEpoch.get(doimusID)) || 0;
}

const JPEG_SOI = Buffer.from([0xff, 0xd8]);

/**
 * Append `chunk` to `buffer` and pull out every complete JPEG frame
 * (SOI 0xFFD8 … EOI 0xFFD9), handing each to `onFrame`. Returns the un-consumed
 * remainder (a frame whose EOI has not arrived yet is kept for the next chunk).
 *
 * Shared by the H264-decoder and RTSP→MJPEG stdout scanners — the exact frame
 * path that feeds live video — so their marker search and remainder handling
 * cannot drift apart.
 */
function scanJpegFrames(buffer, chunk, onFrame) {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length > 1) {
    const startIdx = buffer.indexOf(JPEG_SOI);
    if (startIdx === -1) {
      buffer = Buffer.alloc(0);
      break;
    }
    let endIdx = -1;
    for (let i = startIdx + 2; i < buffer.length - 1; i++) {
      if (buffer[i] === 0xff && buffer[i + 1] === 0xd9) {
        endIdx = i + 2;
        break;
      }
    }
    if (endIdx === -1) break;
    onFrame(buffer.slice(startIdx, endIdx));
    buffer = buffer.slice(endIdx);
  }
  return buffer;
}

async function startP2P(doimusID, tuyaDevice, ctx, log, api) {
  if (!ctx.p2pClients) ctx.p2pClients = new Map();
  const existing = ctx.p2pClients.get(doimusID);
  if (existing) {
    const alive = existing.socket && !existing.socket.destroyed;
    if (alive) {
      log("info", `P2P already active for device "${tuyaDevice.name}"`);
      return;
    }
    // Auto-started sessions go stale when the battery camera goes back to
    // sleep. Reconnect fresh instead of skipping a live-view attempt.
    log(
      "info",
      `P2P session for "${tuyaDevice.name}" is stale (socket closed) — reconnecting`,
    );
    try {
      existing.close();
    } catch (_) { /* already closed */ }
    ctx.p2pClients.delete(doimusID);
  }

  if (!tuyaDevice.local_key) {
    log(
      "warn",
      `No local_key for device "${tuyaDevice.name}", cannot start P2P`,
    );
    return false;
  }

  // Any start supersedes an earlier in-flight one for this device.
  const epoch = bumpP2PEpoch(ctx, doimusID);

  if (ctx._p2pRejected && ctx._p2pRejected.has(tuyaDevice.id)) {
    log(
      "info",
      `[P2P] Skipping P2P for "${tuyaDevice.name}" — stream commands were rejected on an earlier attempt; going straight to the relay`,
    );
    return false;
  }

  log(
    "info",
    `[P2P] Device "${tuyaDevice.name}" localKeyLen=${(tuyaDevice.local_key || "").length} category=${tuyaDevice.category} ip=${tuyaDevice.ip || tuyaDevice.ip_address || "?"} online=${tuyaDevice.online}`,
  );

  // mobilecam / sp / doorbell devices (Magic S1, video peephole, wireless
  // doorbells) may use different protocol versions, port 6668, or different
  // key derivations (raw, MD5, SHA256). Try all plausible combinations.
  const isCamera = isCameraDevice(tuyaDevice);
  // v3.1 first: no session-key negotiation → works even with quirky local_key
  // encoding common on battery cameras.  v3.4+ preferred when key is correct.
  // Battery peephole/doorbell P2P listens on port 6668 (not 554 — that's the
  // RTSP listener). Try 6668 first with the standard LAN versions, then 554.
  const configs = isCamera
    ? [
        [6668, 3.3, "raw"],
        [6668, 3.3, "md5"],
        [6668, 3.4, "raw"],
        [6668, 3.4, "md5"],
        [6668, 3.1, "raw"],
        [6668, 3.5, "raw"],
        [6668, 3.5, "md5"],
        [554, 3.1, "md5"],
        [554, 3.1, "raw"],
        [554, 3.4, "raw"],
        [554, 3.4, "md5"],
        [554, 3.3, "raw"],
        [554, 3.5, "raw"],
      ]
    : [
        [554, 3.1, "raw"],
        [554, 3.4, "raw"],
      ];

  // Battery cameras are asleep until the CRC32 wake loop boots them. Give the
  // wake a head start so the P2P dial doesn't burn configs against a
  // still-sleeping camera — the official app wakes the camera before it dials.
  if (isCamera) {
    // Overridable by tests via ctx; production always uses the 5s default.
    const bootDelay = ctx._p2pBootDelay || 5000;
    log(
      "info",
      `[P2P] Battery camera — waiting ${bootDelay}ms for wake before dialing "${tuyaDevice.name}"`,
    );
    await new Promise((r) => setTimeout(r, bootDelay));
  }

  if (p2pEpoch(ctx, doimusID) !== epoch) {
    log("info", `[P2P] Start cancelled for "${tuyaDevice.name}"`);
    return;
  }

  // The cloud reports only the WAN address, which a battery camera behind NAT
  // never listens on. Prefer a LAN address (known, cached, or found by a
  // bounded sweep); the WAN address stays the last resort.
  let ip = tuyaDevice.ip || tuyaDevice.ip_address;
  const lanIp = await resolveP2PAddress(tuyaDevice, ctx, log, {
    allowScan: isCamera,
  });
  if (p2pEpoch(ctx, doimusID) !== epoch) {
    log("info", `[P2P] Start cancelled for "${tuyaDevice.name}"`);
    return;
  }
  if (lanIp && lanIp !== ip) {
    log(
      "info",
      `[P2P] Using LAN address ${lanIp} for "${tuyaDevice.name}" (cloud said ${ip || "?"})`,
    );
    ip = lanIp;
  }
  if (!ip) {
    log("warn", `No IP for device "${tuyaDevice.name}", cannot start P2P`);
    return;
  }

  for (const [port, version, keyType] of configs) {
    if (p2pEpoch(ctx, doimusID) !== epoch) {
      log("info", `[P2P] Start cancelled for "${tuyaDevice.name}"`);
      return;
    }
    // Tuya local_key is a hex string. Derive binary keys for P2P crypto.
    // Use .digest() (binary Buffer) NOT .digest("hex") so TuyaP2P receives
    // a compact 16-byte key suitable for AES-128-ECB.
    let localKey;
    if (keyType === "md5") {
      localKey = crypto.createHash("md5").update(tuyaDevice.local_key).digest();
    } else {
      // "raw" — pass the hex string; TuyaP2P will decode it.
      localKey = tuyaDevice.local_key;
    }
    log(
      "info",
      `Trying P2P for "${tuyaDevice.name}" (port ${port} v${version} key=${keyType})`,
    );

    const p2p = new TuyaP2P({
      deviceId: tuyaDevice.id,
      ip,
      port,
      localKey,
      version,
      // TuyaP2P's messages already carry the [P2P] prefix — don't add it again
      // here or every line becomes "[P2P] [P2P] ...".
      log: {
        info: (m, ...a) => log("info", util.format(m, ...a)),
        debug: (m, ...a) => log("debug", util.format(m, ...a)),
        warn: (m, ...a) => log("warn", util.format(m, ...a)),
        error: (m, ...a) => log("error", util.format(m, ...a)),
      },
    });

    let succeeded = false;
    p2p.on("frame", (jpeg) => {
      log(
        "debug",
        `P2P frame received for "${tuyaDevice.name}": ${jpeg.length} bytes`,
      );
      // Keyed by the Doimus device id, which is what the app addresses in
      // /plugins/:id/mjpeg/:camera and what the hub uses to notify this plugin.
      // A literal "main" here filed frames under a name nobody requested, and the
      // app got a 404 on every live view attempt.
      api.sendMjpegFrame(doimusID, doimusID, jpeg);
      api.updateDeviceImage(doimusID, "snapshot_live", jpeg, "image/jpeg");
      saveLatestStill(ctx, doimusID, api, jpeg);
    });

    // ── H264→MJPEG streaming decoder ─────────────────────────────
    // Battery cameras (peephole, doorbell) send H.264 via P2P tunnel
    // but don't support WebRTC or RTSP StreamAllocation.  We spawn a
    // persistent ffmpeg process to convert H.264→MJPEG in real-time
    // and push frames to the mobile app as a live stream.

    p2p._h264StreamBuffer = Buffer.alloc(0);
    p2p._h264FrameCount = 0;
    p2p._h264StreamProc = null;
    p2p._h264RestartTimer = null;

    function spawnH264Decoder() {
      if (p2p._h264StreamProc) {
        try {
          p2p._h264StreamProc.kill();
        } catch (_) { /* process already dead */ }
        p2p._h264StreamProc = null;
      }

      try {
        const { spawn } = require("child_process");
        const proc = spawn(
          ffmpegBinary(),
          [
            "-f",
            "h264",
            "-i",
            "pipe:0",
            "-f",
            "image2pipe",
            "-q:v",
            "5",
            "-an",
            "pipe:1",
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        );

        // Suppress ffmpeg log output
        proc.stderr.on("data", () => {});

        proc.stdout.on("data", (chunk) => {
          // Extract complete JPEG frames (0xFF 0xD8 … 0xFF 0xD9)
          p2p._h264StreamBuffer = scanJpegFrames(
            p2p._h264StreamBuffer,
            chunk,
            (jpeg) => {
              p2p._h264FrameCount++;

              api.sendMjpegFrame(doimusID, doimusID, jpeg);
              api.updateDeviceImage(
                doimusID,
                "snapshot_live",
                jpeg,
                "image/jpeg",
              );
              saveLatestStill(ctx, doimusID, api, jpeg);

              if (p2p._h264FrameCount % 30 === 0) {
                log(
                  "debug",
                  `[P2P] ${p2p._h264FrameCount} H264→MJPEG frames sent for "${tuyaDevice.name}"`,
                );
              }
            },
          );
        });

        proc.on("error", (err) => {
          log(
            "warn",
            `[P2P] H264 decoder error for "${tuyaDevice.name}": ${err.message}`,
          );
          p2p._h264StreamProc = null;
          // Auto-restart after 1s if still streaming
          if (p2p.streaming && !p2p._h264RestartTimer) {
            p2p._h264RestartTimer = setTimeout(spawnH264Decoder, 1000);
          }
        });

        proc.on("close", (code) => {
          log(
            "debug",
            `[P2P] H264 decoder exited (code=${code}) for "${tuyaDevice.name}"`,
          );
          p2p._h264StreamProc = null;
          // Auto-restart after 1s if still streaming
          if (p2p.streaming && !p2p._h264RestartTimer) {
            p2p._h264RestartTimer = setTimeout(spawnH264Decoder, 1000);
          }
        });

        p2p._h264StreamProc = proc;
        log(
          "info",
          `[P2P] H264→MJPEG decoder started for "${tuyaDevice.name}"`,
        );
      } catch (e) {
        log(
          "debug",
          `[P2P] Failed to spawn H264 decoder for "${tuyaDevice.name}": ${e.message}`,
        );
      }
    }

    // Feed H264 data to the persistent decoder.
    // The h264_nal data already includes the Annex B start code (00 00 00 01).
    p2p.on("h264_nal", (data) => {
      if (!p2p._h264StreamProc) {
        spawnH264Decoder();
      }
      if (p2p._h264StreamProc && p2p._h264StreamProc.stdin.writable) {
        try {
          p2p._h264StreamProc.stdin.write(data);
        } catch (_) { /* ffmpeg may have crashed — close handler restarts */ }
      }
    });

    p2p.on("error", (err) => {
      log("error", `P2P error for "${tuyaDevice.name}": ${err.message}`);
      ctx.p2pClients.delete(doimusID);
    });

    p2p.on("close", () => {
      log("info", `P2P connection closed for "${tuyaDevice.name}"`);
      ctx.p2pClients.delete(doimusID);
      // Clean up the persistent H264 decoder
      if (p2p._h264RestartTimer) {
        clearTimeout(p2p._h264RestartTimer);
        p2p._h264RestartTimer = null;
      }
      if (p2p._h264StreamProc) {
        try {
          p2p._h264StreamProc.kill();
        } catch (_) { /* process already dead */ }
        p2p._h264StreamProc = null;
      }
    });

    p2p.on("streaming", (active) => {
      log(
        "info",
        `P2P streaming ${active ? "started" : "stopped"} for "${tuyaDevice.name}"`,
      );
      // If streaming stops, clean up the decoder to free resources
        if (!active && p2p._h264StreamProc) {
        if (p2p._h264RestartTimer) {
          clearTimeout(p2p._h264RestartTimer);
          p2p._h264RestartTimer = null;
        }
        try {
          p2p._h264StreamProc.kill();
        } catch (_) { /* process already dead */ }
        p2p._h264StreamProc = null;
      }
    });

    try {
      await p2p.connect();
      const streamed = await p2p.startVideoStream();
      if (!streamed) {
        log(
          "warn",
          `P2P config v${version} on port ${port} produced no stream — trying next`,
        );
        try {
          p2p.close();
        } catch (_) { /* already closed */ }
        // A command reply with retcode!=0 is a refusal from this camera, not a
        // wrong port/version. More dial configs only burn its awake window and
        // delay the relay fallback the viewer is waiting for.
        if (p2p._streamRejected) {
          if (!ctx._p2pRejected) ctx._p2pRejected = new Set();
          ctx._p2pRejected.add(tuyaDevice.id);
          break;
        }
        continue;
      }
      ctx.p2pClients.set(doimusID, p2p);
      log(
        "info",
        `P2P connected successfully to "${tuyaDevice.name}" (v${version})`,
      );
      return true; // success — stop trying other configs
    } catch (e) {
      log("warn", `P2P config v${version} failed: ${e.message || e}`);
      try {
        p2p.close();
      } catch (_) { /* P2P may already be closed */ }
      // continue to next config
    }
  }

  log("error", `All P2P configs failed for "${tuyaDevice.name}"`);
  return false;
}

function stopP2P(doimusID, ctx, log) {
  if (!ctx) return;
  flushLatestStill(ctx, doimusID);
  // Cancel a start still waiting out the boot delay or the LAN sweep, even when
  // there is no P2P client yet — otherwise that start dials after the stop and
  // holds a battery camera awake for a viewer that already left.
  bumpP2PEpoch(ctx, doimusID);
  if (!ctx.p2pClients) return;
  const p2p = ctx.p2pClients.get(doimusID);
  if (!p2p) return;
  log("info", `Stopping P2P live view for device ${doimusID}`);
  // Clean up the persistent H264 decoder
  if (p2p._h264RestartTimer) {
    clearTimeout(p2p._h264RestartTimer);
    p2p._h264RestartTimer = null;
  }
  if (p2p._h264StreamProc) {
      try {
        p2p._h264StreamProc.kill();
      } catch (_) { /* process already dead */ }
      p2p._h264StreamProc = null;
  }
  p2p.close();
  ctx.p2pClients.delete(doimusID);
}

/**
 * Try the Tuya cloud stream allocation API to get an RTSP stream from
 * the camera, then proxy JPEG frames to the mobile app via the existing
 * MJPEG pipeline.
 *
 * This is a fallback when WebRTC and P2P both fail — some battery cameras
 * (especially "sp" category peepholes) respond better to the cloud-initiated
 * RTSP stream allocation than to direct P2P/WebRTC.
 */
const STREAM_TYPES = ["rtsp", "flv", "hls"];

// Per-device cancellation epoch for startStreamAllocation.
//
// A stop can arrive while a start is still waiting out the camera's boot delay.
// stopStreamAllocation can only kill a process that already exists, so without
// this the pending start would carry on and spawn ffmpeg *after* the stop,
// leaving a relay running against a camera nobody is watching — and a battery
// camera awake for nothing.
function bumpAllocEpoch(ctx, doimusID) {
  if (!ctx._streamAllocEpoch) ctx._streamAllocEpoch = new Map();
  const next = (ctx._streamAllocEpoch.get(doimusID) || 0) + 1;
  ctx._streamAllocEpoch.set(doimusID, next);
  return next;
}

function allocEpoch(ctx, doimusID) {
  return (ctx._streamAllocEpoch && ctx._streamAllocEpoch.get(doimusID)) || 0;
}

// ─── Allocation timed to the camera's own awake edge ────────────────────────
//
// A relay URL allocated while the peephole is asleep is dead: ffmpeg reads the
// placeholder SDP and hits EOF. The URL only becomes real once the camera is
// awake, and the camera proves that with DP 149 `wireless_awake=true`. So the
// boot delay becomes a *wait for that edge*, and the allocation is re-issued
// the moment it arrives. The fixed timer is kept as the fallback for a camera
// whose DP 149 never reaches us.
//
// The wait is registered per doimus device id and only exists while a viewer
// has asked for the stream: a stop drops it (and bumps the allocation epoch),
// and an edge with no waiter is a no-op, so there is no re-allocation on every
// DP message.

/**
 * Wait for the camera to report itself awake (DP 149), or `timeoutMs` to
 * elapse — whichever comes first. Resolves with "already-awake", "awake",
 * "timeout", "unsupported" (no DP 149 in the device's model) or "cancelled".
 */
function waitForAwake(ctx, doimusID, tuyaDevice, log, deviceName, timeoutMs) {
  if (!hasAwakeSignal(tuyaDevice, ctx)) {
    log("info", `[StreamAlloc] "${deviceName}" has no DP 149 awake flag — re-allocating without a wake wait`);
    return Promise.resolve("unsupported");
  }
  if (isCameraAwake(tuyaDevice, ctx)) {
    log(
      "info",
      `[StreamAlloc] "${deviceName}" already awake (DP 149) — allocating for an awake camera`,
    );
    return Promise.resolve("already-awake");
  }
  return new Promise((resolve) => {
    if (!ctx._awakeWaiters) ctx._awakeWaiters = new Map();
    const list = ctx._awakeWaiters.get(doimusID) || [];
    let settled = false;
    const entry = {};
    const settle = (reason) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const cur = ctx._awakeWaiters.get(doimusID);
      if (cur) {
        const idx = cur.indexOf(entry);
        if (idx >= 0) cur.splice(idx, 1);
        if (cur.length === 0) ctx._awakeWaiters.delete(doimusID);
      }
      resolve(reason);
    };
    entry.release = settle;
    const timer = setTimeout(() => {
      log(
        "info",
        `[StreamAlloc] "${deviceName}" awake wait timed out after ${timeoutMs}ms — falling back to the boot-delay allocation`,
      );
      settle("timeout");
    }, timeoutMs);
    timer.unref();
    list.push(entry);
    ctx._awakeWaiters.set(doimusID, list);
  });
}

/**
 * The camera just reported DP 149 `wireless_awake=true`. Release any allocation
 * that is waiting for exactly that edge, so it re-allocates for the now-awake
 * camera. Returns true when at least one waiter was released (i.e. a viewer is
 * waiting for this device's stream).
 */
function notifyCameraAwake(ctx, doimusID, log) {
  const list = ctx._awakeWaiters && ctx._awakeWaiters.get(doimusID);
  if (!list || list.length === 0) return false;
  ctx._awakeWaiters.delete(doimusID);
  for (const entry of list) {
    try {
      entry.release("awake");
    } catch (_) { /* one bad waiter must not block the rest */ }
  }
  if (log) {
    log(
      "info",
      `[StreamAlloc] DP 149 awake edge — released ${list.length} allocation wait(s) to re-allocate`,
    );
  }
  return true;
}

/** Drop a device's pending awake waiters (called on stop). */
function cancelAwakeWaiters(ctx, doimusID) {
  const list = ctx._awakeWaiters && ctx._awakeWaiters.get(doimusID);
  if (!list) return;
  ctx._awakeWaiters.delete(doimusID);
  for (const entry of list) {
    try {
      entry.release("cancelled");
    } catch (_) { /* already gone */ }
  }
}

async function startStreamAllocation(doimusID, tuyaDevice, ctx, log, api) {
  if (!tuyaDevice || !tuyaDevice.id || !ctx.deviceManager) return;

  const deviceName = tuyaDevice.name || "unknown";
  const isBatteryCamera = isCameraDevice(tuyaDevice);
  log(
    "info",
    `[StreamAlloc] Start for "${deviceName}" ip=${tuyaDevice.ip || tuyaDevice.ip_address || "?"} online=${tuyaDevice.online} category=${tuyaDevice.category} battery=${isBatteryCamera}`,
  );

  // Try stream types in order: rtsp → flv → hls
  let streamUrl = null;
  let streamType = null;
  const allocated = await allocateStream(ctx, tuyaDevice, log, deviceName);
  if (allocated) {
    streamUrl = allocated.url;
    streamType = allocated.type;
    log(
      "info",
      `[StreamAlloc] Got URL with type="${allocated.type}" for "${deviceName}" (stream_id=${allocated.streamId})`,
    );
  }

  if (!streamUrl) {
    log(
      "warn",
      `[StreamAlloc] All stream types failed for "${deviceName}"`,
    );
    return;
  }

  // Clean up any previous stream allocation for this device. From here on this
  // call is the live attempt: a stop arriving during the waits below bumps the
  // epoch and makes us abort.
  stopStreamAllocation(doimusID, ctx, log);
  const epoch = bumpAllocEpoch(ctx, doimusID);

  // A battery camera's URL is only real once the camera is awake. Wait for the
  // camera's own DP 149 `wireless_awake=true` edge (re-allocating the moment it
  // arrives) and keep the boot-delay timer as the fallback for a camera whose
  // DP 149 never reaches us.
  if (isBatteryCamera) {
    const bootDelay = Math.max(5000, ctx._streamAllocBootDelay || 30000);
    // The wake loop runs for the wake budget, so the allocation waits at least
    // as long — otherwise a camera that boots on a late wake tick would be
    // given a URL allocated before it woke (dead on arrival). The boot delay
    // stays the floor, and is still the fallback timer for a camera whose
    // DP 149 never reaches us.
    const awakeWaitMs = Math.max(bootDelay, ctx._wakeBudgetMs || 0);
    log(
      "info",
      hasAwakeSignal(tuyaDevice, ctx)
        ? `[StreamAlloc] Battery camera "${deviceName}" — waiting up to ${awakeWaitMs}ms for the DP 149 awake edge (timer is the fallback), then re-allocating`
        : `[StreamAlloc] Battery camera "${deviceName}" — no DP 149 in its model, re-allocating after the wake instead of waiting`,
    );
    const how = await waitForAwake(
      ctx,
      doimusID,
      tuyaDevice,
      log,
      deviceName,
      awakeWaitMs,
    );
    if (allocEpoch(ctx, doimusID) !== epoch || how === "cancelled") {
      log("info", `[StreamAlloc] Cancelled during the awake wait for "${deviceName}"`);
      return;
    }
    log(
      "info",
      `[StreamAlloc] Re-allocating for "${deviceName}" (awake=${how}) — the URL must be fresh for an awake camera`,
    );
    // The first allocation (while asleep) returns a placeholder URL that dies
    // immediately (ffmpeg exits code 1). Re-allocate now the camera has booted
    // so the relay actually has a live stream to serve.
    const reallocated = await allocateStream(ctx, tuyaDevice, log, deviceName);
    if (reallocated) {
      streamUrl = reallocated.url;
      streamType = reallocated.type;
      log(
        "info",
        `[StreamAlloc] Re-allocated type="${reallocated.type}" after wake (stream_id=${reallocated.streamId})`,
      );
    }
  }

  if (allocEpoch(ctx, doimusID) !== epoch) {
    log("info", `[StreamAlloc] Cancelled before starting ffmpeg for "${deviceName}"`);
    return;
  }
  // The stream relay hostname (wework-*-eu.stream.iot-11.com) sits behind
  // Docker's embedded resolver and occasionally answers EAI_SYSTEM at the
  // exact moment ffmpeg starts — the allocation itself is fine, the one
  // resolution is not. Retry with a freshly allocated URL so a transient
  // relay failure doesn't kill a wake we just spent 30s earning.
  // Fire-and-forget: the caller must not block on the process lifetime.
  const reallocate = () => allocateStream(ctx, tuyaDevice, log, deviceName);
  spawnFfmpeg(
    doimusID, streamUrl, streamType, deviceName, ctx, log, api, isBatteryCamera,
    reallocate, epoch,
  ).catch((e) => log("debug", `[StreamAlloc] retry loop ended: ${e.message || e}`));
}

async function tryAllocate(ctx, deviceId, type, log, deviceName) {
  try {
    // The homebridge-tuya-camera plugin calls the user-scoped path
    // (/v1.0/users/{uid}/devices/{id}/stream/actions/allocate) and uses the
    // returned URL as-is — it does NOT require a stream_id. The URL points to
    // the cloud RTSP relay; battery cameras register with it after waking.
    const uid = ctx.deviceManager?.api?.tokenInfo?.uid;
    const params = { type };
    const path = uid
      ? `/v1.0/users/${uid}/devices/${deviceId}/stream/actions/allocate`
      : `/v1.0/devices/${deviceId}/stream/actions/allocate`;
    const result = await ctx.deviceManager.api.post(path, params);
    if (result && result.success && result.result && result.result.url) {
      return {
        url: result.result.url,
        streamId: result.result.stream_id || "",
      };
    }
    log(
      "debug",
      `[StreamAlloc] type="${type}" no URL for "${deviceName}" (code=${result?.code} msg=${result?.msg})`,
    );
  } catch (e) {
    log("debug", `[StreamAlloc] type="${type}" failed for "${deviceName}": ${e.message}`);
  }
  return null;
}

/**
 * Try each stream type in order (rtsp → flv → hls) until one allocates a URL.
 * Returns `{ url, type, streamId }` for the first success, or null.
 */
async function allocateStream(ctx, tuyaDevice, log, deviceName) {
  for (const type of STREAM_TYPES) {
    log("info", `[StreamAlloc] Trying type="${type}" for "${deviceName}"`);
    const result = await tryAllocate(ctx, tuyaDevice.id, type, log, deviceName);
    if (result && result.url) {
      return { url: result.url, type, streamId: result.streamId };
    }
  }
  return null;
}

// Spawns one ffmpeg attempt. Resolves with "frames" (first frame delivered),
// "network" (early DNS/connect/IO failure), or "failed" (other early exit).
// The process keeps running after "frames" — the outcome only gates retries.
async function spawnFfmpegOnce(doimusID, streamUrl, streamType, deviceName, ctx, log, api, isBatteryCamera) {
  let buffer = Buffer.alloc(0);
  let frameCount = 0;
  let frameTimer = null;
  let settled = false;
  const settle = (outcome) => {
    if (settled) return;
    settled = true;
    resolve(outcome);
  };
  let resolve;
  const outcome = new Promise((r) => { resolve = r; });

  try {
    const { spawn } = require("child_process");
    // Audio on a peephole is never used, and decoding it only costs CPU. 4 rather
    // than 5: cleaner frames for a little more size. Two encoder threads are
    // enough to keep up without monopolising a small hub: measured on this
    // camera, the default managed 8 fps at 0.46x speed while two threads reached
    // 17 fps at 0.68x. Four threads did not help further and cost more peak
    // CPU/memory on the 2-4 core boards these images run on.
    // Deliberately no -r: the relay delivers a low variable rate and any output
    // cap read badly — at 1 fps each dropped-recovery frame is HELD a full
    // second, so the smears last longer, which is the opposite of the intent;
    // let the relay's own rate pass through.
    const baseArgs = [
      "-i",
      streamUrl,
      "-an",
      "-f",
      "mjpeg",
      "-q:v",
      "4",
      "-threads",
      "2",
      "-vsync",
      "0",
      "pipe:1",
    ];
      // The relay is reached over a wireless link, so packet loss shows up as
      // smearing that persists until the next keyframe. discardcorrupt drops a
      // damaged frame instead of displaying it mangled — a brief skip reads far
      // better than a corrupt picture — and ignore_err stops ffmpeg aborting the
      // stream on that same damage. These flags must precede -i.
      const ffmpegArgs =
        streamType === "rtsp"
          ? [
              "-rtsp_transport",
              "tcp",
              "-fflags",
              "+discardcorrupt",
              "-err_detect",
              "ignore_err",
              ...baseArgs,
            ]
          : baseArgs;

    // The query-param redaction needs the \S+ run to stop AT the next
    // &, or it swallows *value&key=value* pairs wholesale and leaves
    // nothing a reader can parse. [^&\s]+ instead of \S+.
    log(
      "info",
      `[StreamAlloc] Streaming URL for "${deviceName}": ` +
        String(streamUrl)
          .replace(/(rtsps?:\/\/)([^:/\s@]+):[^:/@\s]+@/, "$1$2:REDACTED@")
          .replace(/[?&](token|sign\w*|password|auth)=[^&\s]+/g, "$1=REDACTED"),
    );

    // The npm-installed static ffmpeg cannot use Docker's embedded resolver
    // (127.0.0.11) — getaddrinfo returns EAI_SYSTEM even though Node's
    // dns.lookup resolves the same name. Resolve here and hand ffmpeg the
    // numeric host so the relay connection can actually be opened.
    let ffmpegUrl = streamUrl;
    try {
      const parsed = new URL(streamUrl);
      const host = parsed.hostname;
      // Only resolve real DNS names (a dot in the host); test/local stubs
      // like "relay" pass through untouched.
      if (host && host.includes(".") && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
        const address = await require("dns").promises.lookup(host, { family: 4 });
        parsed.hostname = address.address;
        ffmpegUrl = parsed.toString();
        log("info", `[StreamAlloc] resolved relay ${host} → ${address.address} for ffmpeg`);
      }
    } catch (e) {
      log("warn", `[StreamAlloc] relay host resolve failed for "${deviceName}": ${e.message || e}`);
      settle("network");
      return outcome;
    }
    // Keep the original URL in baseArgs (set below) — swap in the resolved one.
    const resolvedArgs = ffmpegArgs.map((a) => (a === streamUrl ? ffmpegUrl : a));

    const proc = spawn(ffmpegBinary(), resolvedArgs, {
      stdio: ["pipe", "pipe", "pipe"],
    });

    // Capture the first lines of ffmpeg stderr so failures are diagnosable
    // (e.g. an RTSP placeholder URL that the camera never made live).
    let stderrLines = "";
    proc.stderr.on("data", (d) => {
      stderrLines += d.toString();
      if (stderrLines.length > 2000) stderrLines = stderrLines.slice(-2000);
    });
    proc.on("close", (code) => {
      if (code !== 0) {
        // The real error is the LAST lines of stderr (the banner is first).
        const tail = stderrLines.split("\n").slice(-12).join("\n");
        log("warn", `[StreamAlloc] ffmpeg exit ${code} stderr:\n${tail}`);
      }
    });

    if (!ctx._streamAllocProcs) ctx._streamAllocProcs = new Map();
    ctx._streamAllocProcs.set(doimusID, proc);

    proc.stdout.on("data", (chunk) => {
      buffer = scanJpegFrames(buffer, chunk, (jpeg) => {
        frameCount++;
        if (frameCount === 1) {
          log(
            "info",
            `[StreamAlloc] First frame received for "${deviceName}" (${jpeg.length} bytes) — RTSP is live`,
          );
          settle("frames");
        }

        api.sendMjpegFrame(doimusID, doimusID, jpeg);
        api.updateDeviceImage(doimusID, "snapshot_live", jpeg, "image/jpeg");
        saveLatestStill(ctx, doimusID, api, jpeg);

        if (frameCount % 30 === 0) {
          log(
            "debug",
            `[StreamAlloc] ${frameCount} frames sent for "${deviceName}"`,
          );
        }
      });
    });

    // Battery cameras can take 60-90s to boot after the allocation wakes them
    // and register with the cloud RTSP relay — wait longer before giving up.
    const noFrameTimeout = isBatteryCamera ? 90000 : 30000;
    frameTimer = setTimeout(() => {
      if (frameCount === 0) {
        log(
          "warn",
          `[StreamAlloc] No frames within ${noFrameTimeout / 1000}s for "${deviceName}" — giving up`,
        );
        try { proc.kill("SIGTERM"); } catch (_) {}
        if (ctx._streamAllocProcs?.get(doimusID) === proc) ctx._streamAllocProcs.delete(doimusID);
        settle("failed");
      }
    }, noFrameTimeout);
    frameTimer.unref();

    proc.on("error", (err) => {
      log("warn", `[StreamAlloc] ffmpeg error for "${deviceName}": ${err.message}`);
      if (ctx._streamAllocProcs?.get(doimusID) === proc) ctx._streamAllocProcs.delete(doimusID);
      settle(/error|refused|network|ENOENT/i.test(err.message) ? "network" : "failed");
    });

    proc.on("close", (code) => {
      if (frameTimer) {
        clearTimeout(frameTimer);
        frameTimer = null;
      }
      if (ctx._streamAllocProcs?.get(doimusID) === proc) {
        ctx._streamAllocProcs.delete(doimusID);
      }
      log(
        "info",
        `[StreamAlloc] ffmpeg exited (code=${code}) for "${deviceName}"`,
      );
      if (!settled && frameCount === 0) {
        const network =
          /resolve hostname|System error|Input\/output error|Connection refused|timed out|Network is unreachable|Name or service not known/i.test(
            stderrLines,
          );
        settle(network ? "network" : "failed");
      }
    });

    log("info", `[StreamAlloc] Streaming started for "${deviceName}"`);
  } catch (e) {
    log(
      "debug",
      `[StreamAlloc] ffmpeg spawn failed for "${deviceName}": ${e.message}`,
    );
    settle("network");
  }
  return outcome;
}

// Retry wrapper: a transient relay/network failure gets a fresh allocation
// and up to 4 attempts. Runs fire-and-forget from startStreamAllocation so
// the caller doesn't block on the ffmpeg process lifetime.
async function spawnFfmpeg(
  doimusID, streamUrl, streamType, deviceName, ctx, log, api, isBatteryCamera,
  reallocate, epoch,
) {
  const MAX_ATTEMPTS = 4;
  let url = streamUrl;
  let type = streamType;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (epoch !== undefined && allocEpoch(ctx, doimusID) !== epoch) return;
    const outcome = await spawnFfmpegOnce(
      doimusID, url, type, deviceName, ctx, log, api, isBatteryCamera,
    );
    if (outcome === "frames") return;
    if (outcome !== "network" || attempt === MAX_ATTEMPTS) {
      if (outcome === "network") {
        log("warn", `[StreamAlloc] relay failed ${MAX_ATTEMPTS} time(s) for "${deviceName}" — giving up`);
      }
      return;
    }
    const delayMs = 1500 * attempt;
    log(
      "info",
      `[StreamAlloc] relay network failure for "${deviceName}" (attempt ${attempt}/${MAX_ATTEMPTS}) — retrying in ${delayMs}ms with a fresh URL`,
    );
    await new Promise((r) => setTimeout(r, delayMs));
    if (epoch !== undefined && allocEpoch(ctx, doimusID) !== epoch) return;
    if (reallocate) {
      try {
        const fresh = await reallocate();
        if (fresh) {
          url = fresh.url;
          type = fresh.type;
          log("info", `[StreamAlloc] Fresh relay URL for "${deviceName}" — retry ${attempt + 1}`);
        }
      } catch (e) {
        log("warn", `[StreamAlloc] re-allocate failed for "${deviceName}": ${e.message || e}`);
      }
    }
  }
}

/**
 * Stop an active stream allocation ffmpeg process.
 */
function stopStreamAllocation(doimusID, ctx, log) {
  // Cancel a start still waiting out the boot delay, even when there is no
  // process to kill yet — otherwise that start spawns ffmpeg after us. Release
  // any pending awake-edge waiter too, so its timer is freed and it aborts the
  // moment it wakes instead of waiting out the whole window.
  bumpAllocEpoch(ctx, doimusID);
  cancelAwakeWaiters(ctx, doimusID);
  if (!ctx._streamAllocProcs) return;
  const proc = ctx._streamAllocProcs.get(doimusID);
  if (!proc) return;
  log("info", `Stopping stream allocation for device ${doimusID}`);
  try {
    proc.kill("SIGTERM");
  } catch (_) { /* process already dead */ }
  ctx._streamAllocProcs.delete(doimusID);
}

module.exports = {
  startP2P,
  stopP2P,
  startStreamAllocation,
  stopStreamAllocation,
  // The transcoder path (exported for tests).
  ffmpegBinary,
  // LAN-address preference (exported for tests).
  isPrivateIp,
  lanPrefixFor,
  pickKnownAddress,
  discoverLanAddress,
  resolveP2PAddress,
  bumpP2PEpoch,
  p2pEpoch,
  // Allocation-on-awake-edge (exported for index.js and tests).
  notifyCameraAwake,
  waitForAwake,
  cancelAwakeWaiters,
};
