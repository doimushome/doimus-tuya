"use strict";

/**
 * Local protocol auto-detection.
 *
 * A device's protocol version is not discoverable from the LAN alone, and a
 * wrong guess silently fails (frames never decode). We try the candidates in
 * the order the community integrations found most likely — 3.3 first, then 3.1,
 * then the newer key-exchanged protocols — and keep the first one that returns
 * real state. The winner is cached on the device so later connects go straight
 * there.
 *
 * Note: Tuya's "3.22" (device22) variant is not implemented by this plugin's
 * ProtocolFactory yet, so it is not a candidate.
 */
const PROTOCOL_CANDIDATES = ["3.3", "3.1", "3.2", "3.4", "3.5"];

// A device serves one LAN client at a time, and does not accept the next
// connection until it has let the previous socket go. Moving straight on to the
// next version left that attempt talking to a device that was still busy — so
// the version that would have answered looked dead.
const SETTLE_MS = 400;

/**
 * Resolves true if the device reports state before the timeout.
 *
 * `children` are the node ids of sub-devices this address might serve. A gateway
 * reports nothing about itself — localtuya's FAQ is explicit that a ZigBee
 * gateway has no data points and fails with "no datapoints could be found" —
 * so an answer for one of its children is the only proof that it is awake and
 * speaking our protocol. Asking for one is what tinytuya's gateway example does.
 */
function waitForState(device, timeoutMs, children) {
  const childIds = (children || []).filter(Boolean);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      device.removeListener("change", onState);
      device.removeListener("childChange", onState);
      device.removeListener("connect", onConnect);
      // The 'error' and 'disconnect' listeners stay attached for the life of the
      // probe: a refused or dropped connection can raise them after the probe
      // already resolved, and Node throws on an unhandled 'error' event — which
      // would take the whole plugin process down mid-scan. Both are guarded by
      // `done`, so a late event is a no-op.
      // A probe that lost the socket is over. The device's own reconnect loop
      // would otherwise re-dial the same candidate from the beginning while the
      // sweep has already moved on, hammering a device that answers nothing and
      // restarting the walk behind the next candidate's back.
      if (!ok) {
        try {
          device.disconnect();
        } catch (_) {
          /* already closing */
        }
      }
      resolve(ok);
    };
    const onState = () => finish(true);
    // Asked once the handshake has completed: on 3.4/3.5 the session key does
    // not exist before that, so a query sent at connect time would go out
    // unencrypted and be ignored.
    const onConnect = () => {
      for (const id of childIds) {
        try {
          if (typeof device.queryStateChild === "function") device.queryStateChild(id);
        } catch (_) {
          /* a device that cannot be asked is simply not asked */
        }
      }
    };
    // A probe against a sleeping or non-Tuya address fails routinely, and a
    // failing socket can emit 'error' after the attempt already gave up (the
    // device has reconnect logic). Node throws on an 'error' event with no
    // listener, which would take the whole plugin process down mid-scan — so
    // this listener stays attached for the life of the probe.
    const onError = () => finish(false);
    // The device dropped the connection: the reference ends the probe there, it
    // does not wait the whole timeout while the device re-dials itself.
    const onDisconnect = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    device.once("change", onState);
    device.on("childChange", onState);
    device.on("connect", onConnect);
    device.on("error", onError);
    device.on("disconnect", onDisconnect);
    try {
      device.connect();
    } catch (_) {
      finish(false);
    }
  });
}

/**
 * Try each candidate in order. `createDevice(version)` must return a fresh,
 * unconnected LocalDevice — reusing one across attempts carries stale session
 * state and makes the 3.4/3.5 handshakes fail.
 *
 * Returns { version, device } for the first working candidate, else null.
 */
async function detectProtocol({
  createDevice,
  timeoutMs = 6000,
  candidates = PROTOCOL_CANDIDATES,
  children = [],
  log = () => {},
}) {
  for (const version of candidates) {
    let device;
    try {
      device = createDevice(version);
    } catch (e) {
      log("debug", `[Protocol] ${version} could not be built: ${e.message}`);
      continue;
    }
    if (!device) continue;

    const ok = await waitForState(device, timeoutMs, children);
    if (ok) {
      log("info", `[Protocol] ${device.id || ""} answered on ${version}`);
      return { version, device };
    }
    log("debug", `[Protocol] ${version} gave no state`);
    try {
      device.disconnect();
    } catch (_) {
      /* already closing */
    }
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  }
  return null;
}

module.exports = { detectProtocol, waitForState, PROTOCOL_CANDIDATES };
