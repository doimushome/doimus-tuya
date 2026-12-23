"use strict";

const net = require("net");
const { detectProtocol } = require("./protocol-detect");
const { localKeyBuffer } = require("./key");
const TuyaDiscovery = require("./TuyaDiscovery");

// Tuya devices listen for the LAN protocol here; its presence is the cheapest
// way to tell which addresses have a device behind them.
const TUYA_PORT = 6668;

// A gateway is the one device that never answers the older protocols: it drops
// the connection on a 3.1-3.3 frame and then refuses handshakes for minutes, so
// a sweep that dials every version at it is what makes it look dead. The
// reference reaches the same conclusion and re-dials a door-slam as 3.4/3.5
// (scanner.py:496-513); this is the manager's GATEWAY_CANDIDATES.
const GATEWAY_CANDIDATES = ["3.4", "3.5"];

// How long one candidate is given to answer. The reference opens a device with a
// 5 s connect-and-data timeout (XenonDevice.py:239) and its own scanner allows
// 3 s per device (scanner.py:84); the old 1.2 s sat below both, so a device that
// took the socket but answered slowly was discarded as silent. A caller can
// override it through `opts.timeoutMs`, and the sweep's `budgetMs` still caps
// the total.
const DEFAULT_PROBE_TIMEOUT_MS = 5000;

/** Resolves true when something accepts a TCP connection on this address. */
function connectable(ip, port = TUYA_PORT, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/**
 * "192.168.1", "192.168.1.0" and "192.168.1.0/24" all mean the same /24 here.
 *
 * Callers naturally write a subnet as a CIDR; the sweep appends ".1" to ".254",
 * so a CIDR passed through unchanged sent every probe to a nonsense hostname and
 * found nothing at all.
 */
function networkPrefix(subnet) {
  const text = String(subnet || "").trim();
  if (!text) return "";
  const parts = text.split("/")[0].split(".");
  if (parts.length === 4) parts.pop();
  if (parts.length !== 3) return "";
  return parts.join(".");
}

/**
 * Which addresses in a /24 answer on the Tuya control port.
 *
 * `prefix` is the network part, e.g. "192.168.1" — the container's own
 * interface is the Docker bridge, so the LAN prefix has to be supplied.
 */
async function sweepHosts(prefix, options) {
  const opts = options || {};
  const port = opts.port || TUYA_PORT;
  const timeoutMs = opts.timeoutMs || 800;
  // Embedded devices (the Zigbee gateway, ESP32 plugs) start refusing SYNs
  // once their small listen backlog overflows, so a high-concurrency sweep
  // reports them missing intermittently. Probing a handful at a time keeps
  // every live host in the result.
  const concurrency = opts.concurrency || 16;

  const network = networkPrefix(prefix);
  if (!network) return [];

  const ips = [];
  for (let i = 1; i <= 254; i++) ips.push(network + "." + i);

  const live = [];
  for (let i = 0; i < ips.length; i += concurrency) {
    const batch = ips.slice(i, i + concurrency);
    const results = await Promise.all(batch.map((ip) => connectable(ip, port, timeoutMs)));
    for (let j = 0; j < batch.length; j++) {
      if (results[j]) live.push(batch[j]);
    }
  }
  return live;
}

/**
 * The /24 the LAN's Tuya gear sits on, learned by listening.
 *
 * Discovery needs no subnet to work — devices announce to
 * 6666/6667 and answer a broadcast probe on 7000 — so a short
 * listen that catches one provisioned device names the network
 * every other device can then be swept on. Returns "" when
 * nothing answers, which is what a sandboxed plugin (no
 * broadcast reaches its own namespace) hears, so the operator
 * still names the subnet by hand there.
 */
async function detectLanSubnet(provisioned, log, windowMs = 20000) {
  const wanted = new Set(
    (provisioned || [])
      .filter((d) => !d.isChild && d.id)
      .map((d) => d.id),
  );
  if (wanted.size === 0) return "";

  const discovery = new TuyaDiscovery(log, false);
  let subnet = "";
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    discovery.stop();
  };
  return new Promise((resolve) => {
    discovery.on("discover", (result) => {
      if (subnet || !result || !result.ip || !wanted.has(result.id)) return;
      subnet = result.ip.replace(/\.\d+$/, "");
      log(
        "info",
        `LAN auto-detected on ${subnet} from a device at ${result.ip}`,
      );
      finish();
      resolve(subnet);
    });
    discovery.start();
    setTimeout(() => {
      finish();
      resolve(subnet);
    }, windowMs);
  });
}

/**
 * Put discovered addresses (id -> ip, from UDP announcements) onto devices.
 *
 * The cloud only reports the WAN address, so this is the only source of a
 * usable LAN address. Devices that were not seen keep no address and are
 * reported as unmatched rather than guessed at.
 */
function matchAddresses(devices, announcements) {
  const byId = new Map();
  for (const a of announcements || []) {
    if (a && a.id && a.ip) byId.set(a.id, a);
  }

  const out = [];
  const unmatched = [];
  for (const device of devices || []) {
    const found = byId.get(device.id);
    if (found) {
      out.push({
        ...device,
        ip: found.ip,
        version: found.version || device.version,
        productKey: found.productKey || device.productKey,
        lanMatched: true,
      });
    } else {
      out.push({ ...device, ip: "", lanMatched: false });
      unmatched.push(device.id);
    }
  }
  return { devices: out, unmatched };
}

/**
 * Identify which device sits at which address, by trying the harvested keys.
 *
 * UDP discovery cannot work from inside a container — the Docker bridge drops
 * inbound broadcasts and probe replies — but outbound TCP reaches devices fine.
 * So the key is the identifier: the device that answers with a given device's
 * local key is that device's address.
 *
 * Returns a Map of device id to `{ ip, version }`: the address, and the
 * protocol version that answered there. The version is not a guess to be
 * discarded — the device proved it — and keeping it is what stops the next
 * connect from sweeping every protocol at a device that already refused four.
 *
 * Bounded: each address is examined until one device matches it, each device is
 * placed at most once, and every failed attempt costs one timeout.
 */
async function matchByKey(devices, ips, options) {
  const opts = options || {};
  const createDeviceFor = opts.createDevice;
  const timeoutMs = opts.timeoutMs || DEFAULT_PROBE_TIMEOUT_MS;
  const childIds = opts.childIds || [];
  const isGateway = typeof opts.isGateway === "function" ? opts.isGateway : null;
  const log = opts.log || (() => {});
  const placed = new Map();
  if (!createDeviceFor) return placed;

  // A gateway never answers the legacy protocols, so it is dialled with the ones
  // it speaks — but only for a device the caller identified as one, and only in
  // the default sweep. An explicit `candidates` list is the caller's choice and
  // stays in charge for every device, so a genuinely older device is never swept
  // out of order either way.
  const candidatesFor = (device) =>
    opts.candidates || (isGateway && isGateway(device) ? GATEWAY_CANDIDATES : undefined);

  const deadline = Date.now() + (opts.budgetMs || 90 * 1000);
  const claimed = new Set();
  // A device serves one LAN client at a time and refuses further attempts for
  // minutes after a handshake it did not like, so a wrong guess costs the whole
  // address. `only` narrows the trial to one device by id or name, which is how
  // the hub — and through it every Zigbee device behind it — gets matched
  // without burning the other addresses on guesses.
  const only = String(opts.only || "").trim().toLowerCase();
  const isOnly = (device) => {
    if (!only) return true;
    return (
      String(device.id || "").toLowerCase() === only ||
      String(device.name || "").toLowerCase() === only
    );
  };
  // Device-major on purpose: every device gets a fair chance at the addresses
  // before the budget runs out. Address-major let the first address consume all
  // of it, so the rest were never tried at all.
  for (const device of devices || []) {
    if (!device.local_key || !isOnly(device)) continue;
    for (const ip of ips || []) {
      if (claimed.has(ip)) continue;
      if (Date.now() > deadline) {
        log("warn", "[Local] address matching ran out of time; some devices were not placed");
        return placed;
      }

      log("debug", "[Local] trying " + describe(device) + " against an address");
      const found = await detectProtocol({
        createDevice: (version) => createDeviceFor(device, ip, version),
        timeoutMs: timeoutMs,
        candidates: candidatesFor(device),
        children: childIds,
        log: log,
      });
      if (!found) continue;

      try {
        found.device.disconnect(); // identifying only; connecting happens later
      } catch (_) {
        /* ignore */
      }
      placed.set(device.id, { ip, version: found.version });
      claimed.add(ip);
      log("info", "[Local] matched " + describe(device) + " to an address");
      break; // one device per address
    }
  }
  return placed;
}

/**
 * The local keys that belong to a gateway.
 *
 * The account hands a gateway's local key to each of its sub-devices, so a key
 * shared with a sub-device is the authoritative way to say which device the
 * sub-devices hang off — the same signal the manager wires them by. A device the
 * account lists without its children cannot be told apart from any other, so it
 * is not returned here and the sweep keeps its usual order for it.
 */
function gatewayKeys(devices) {
  const keys = new Set();
  for (const device of devices || []) {
    if (device && device.node_id && device.local_key) keys.add(device.local_key);
  }
  return keys;
}

/**
 * Resolve a LAN address for every device that can have one.
 *
 * Long by nature (a /24 sweep plus, when nothing announces itself, a bounded
 * trial of each key against each live address), so callers run it in the
 * background rather than inside a request.
 */
async function resolveAddresses(devices, subnet, options) {
  const opts = options || {};
  const log = opts.log || (() => {});
  const seen = [];
  const discovery = opts.discovery;
  if (discovery) {
    discovery.on("discover", (d) => seen.push(d));
    discovery.start();
  }

  const sweep = opts.sweepHosts || sweepHosts;
  const liveHosts = await sweep(subnet);
  if (discovery && liveHosts.length > 0) await discovery.probeHosts(liveHosts);
  await new Promise((r) => setTimeout(r, opts.announceWaitMs === undefined ? 2500 : opts.announceWaitMs));

  let matched = matchAddresses(devices, seen);

  // Only directly-addressable devices are candidates: a sub-device (node_id)
  // lives behind the hub and has no address of its own, and a key we cannot
  // decode must not be dialled. A DP model is *not* required — identifying a
  // device needs only its key, and a camera with no DPs still has an address
  // worth knowing.
  const candidates = (devices || []).filter(
    (d) => localKeyBuffer(d.local_key) && !d.node_id,
  );

  // Node ids of the sub-devices in this account, for probing an address that may
  // be a gateway: a hub has no data points of its own, so the only way it can
  // prove it is there is by answering for one of the devices behind it.
  const childIds = (devices || []).filter((d) => d.node_id).map((d) => d.node_id);

  // A gateway's sub-devices carry its key, so a shared key names the hub. A hub
  // never answers the legacy protocols and each refusal puts it out of service
  // for minutes, so the sweep dials it with its own protocols; when nothing here
  // says a device is a gateway, the ordinary order is untouched.
  const childKeys = gatewayKeys(devices);
  const isGateway = (device) => childKeys.has(device.local_key);

  // Announcements often name only the devices that spoke during the short
  // window, and a gateway can stay silent for it. Do not stop at that: try the
  // keys of every still-unmatched direct device against the live addresses no
  // announcement claimed, gateway first — it is the one address that unlocks
  // every Zigbee device behind it.
  const claimedIps = new Set(
    matched.devices.filter((d) => d.lanMatched && d.ip).map((d) => d.ip),
  );
  const remainingIps = liveHosts.filter((ip) => !claimedIps.has(ip));
  const matchedIds = new Set(matched.devices.filter((d) => d.lanMatched).map((d) => d.id));
  const remainingCandidates = candidates.filter((d) => !matchedIds.has(d.id));
  if (remainingIps.length > 0 && remainingCandidates.length > 0) {
    const ordered = [
      ...remainingCandidates.filter((d) => isGateway(d)),
      ...remainingCandidates.filter((d) => !isGateway(d)),
    ];
    const placed = await matchByKey(ordered, remainingIps, {
      ...opts,
      childIds,
      isGateway,
    });
    if (placed.size > 0) {
      matched = {
        devices: matched.devices.map((d) => {
          const at = placed.get(d.id);
          if (!at) return d;
          return Object.assign({}, d, {
            ip: at.ip,
            version: at.version || d.version,
            lanMatched: true,
          });
        }),
        unmatched: matched.devices
          .filter((d) => !d.lanMatched && !placed.has(d.id))
          .map((d) => d.id),
      };
    }
  }

  // A 3.4 device announces on its own schedule rather than answering the
  // broadcast probe, so an announcement can land while the key trial is still
  // running. The discovery stays up for exactly this, and anything it names
  // after the trial is matched here — from a container the bridge drops the
  // broadcasts, so this only ever helps a host-network deployment, where it
  // is the whole point.
  if (discovery) {
    const announced = matchAddresses(devices, seen);
    matched = {
      devices: matched.devices.map((device, i) =>
        device.lanMatched ? device : announced.devices[i],
      ),
      unmatched: matched.unmatched,
    };
    discovery.stop();
  }

  return {
    devices: matched.devices,
    unmatched: matched.unmatched,
    liveHosts: liveHosts.length,
    announced: seen.length,
    candidates: candidates.length,
    matched: matched.devices.filter((d) => d.lanMatched).length,
  };
}

function describe(device) {
  return (device && device.name) || (device && device.id) || "device";
}

module.exports = {
  networkPrefix,
  sweepHosts,
  matchAddresses,
  gatewayKeys,
  matchByKey,
  resolveAddresses,
  detectLanSubnet,
  DEFAULT_PROBE_TIMEOUT_MS,
  GATEWAY_CANDIDATES,
};