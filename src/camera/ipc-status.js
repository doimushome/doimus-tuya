"use strict";

// Camera datapoint reports arrive on the Device Sharing broker
// ("System B": `ssl://m1.tuyaeu.com:8883`, explicit clientId and
// credentials), topic `cloud/device/{devId}/in/<per-account>/pen`
// or `/sta`. The trailing segment is a per-account hash, so the
// template must be read from the server rather than assembled.
//
// The app-gateway broker ("System A") is gone: its QR session
// lived 72h with no refresh, and Device Sharing carries the same
// DP reports with a credential that renews itself. Payload frames
// from the old broker are still parsed (see `normalizeDps`) — a
// stored frame or a mixed fleet must not be silently dropped — but
// nothing subscribes to that broker anymore.
//
// The broker hands the payload over already decrypted, so no
// client-side crypto is involved, and the JSON differs from the old
// broker's only in how datapoints are contained. Nothing here is
// documented by Tuya.

const { deviceTopic } = require("../cloud/sharing/signing");
const TuyaDeviceManager = require("../shared/TuyaDeviceManager");

// Numeric datapoint ids a low-power Tuya camera reports, mapped to the Tuya
// codes the rest of the plugin already understands. Source: Tuya "Low Power
// Doorbell Configuration" DP table. The IPC channel keys `dps` by id, not code.
const LOW_POWER_DP_CODES = {
  109: "sd_storge",
  110: "sd_status",
  115: "movement_detect_pic",
  145: "wireless_electricity",
  146: "wireless_powermode",
  147: "wireless_lowpower",
  149: "wireless_awake",
  154: "doorbell_pic",
};

// DP 212 carries an alarm image as base64 JSON
// `{"cmd":"ipc_human","bucket":…,"files":[[path, key]]}` — the same coordinates
// the movement-configs API consumes. These keep the `cmd` as the code so the
// mapper and the image pipeline treat it like any other picture DP.
const ALARM_IMAGE_DP_IDS = ["212"];

// Camera telemetry only the camera itself reports. When the device's schema is
// empty there is no datapoint behind these, so a value the hub still holds is
// stale (e.g. a battery that never changes).
const UNVERIFIABLE_CAMERA_KEYS = [
  "battery",
  "night_vision",
  "recording",
  "sd_status",
];

// ─── Channel liveness ───────────────────────────────────────────────
//
// The sharing broker can silently drop the channel (idle TCP teardown,
// a gateway bounce, or credentials the server has rotated). mqtt.js's
// own auto-reconnect replays the SAME credentials — precisely the case
// that then stays dead forever with nothing in the log, indistinguishable
// from "the camera is asleep". So the client is driven from here instead:
// mqtt's auto-reconnect is turned OFF, every reconnect re-resolves the
// broker (fresh credentials from the renewable token), a subscribe-timeout
// treats "connected but never subscribed" as a failure, and a watchdog
// re-checks the live subscription every 30 s. Any failure is logged at
// ERROR and raised as a user-visible plugin warning.
const RECONNECT_BASE_MS = 5000;
const RECONNECT_MAX_MS = 120000;
const SUBSCRIBE_TIMEOUT_MS = 20000;
const WATCHDOG_INTERVAL_MS = 30000;
// How long a connection must stay up before it counts as stable, and so before
// the backoff is reset. A verified subscription is NOT that signal: it only
// proves the credentials are good, not that the connection survives. Resetting
// on subscribe disarmed the backoff entirely and produced a self-sustaining
// loop — the broker closes an idle connection, the forced teardown fires
// its own close handler, the retry re-subscribes 5s later, and the reset let it
// start over at 5s again. Measured: 176 reconnects in one 15-minute window.
const STABLE_CONN_MS = 10 * 60 * 1000;
// Proactive re-resolve + reconnect, before the broker drops us rather than
// after: keeps the credentials fresh on a schedule instead of waiting for a
// failure.
//
// NOTE: this deliberately runs far less often than the broker credentials
// actually need. A live MQTT connection does not consult the access token at
// all — it is only read to MINT new broker credentials — so reconnecting on a
// timer means walking through the token we are trying to protect many times
// a day for no benefit. Failures are already covered by the watchdog and the
// backoff reconnect, which act on real disconnects, so this is a slow
// backstop rather than the primary renewal path.
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
// How often to consider renewing the sharing token. The token lives ~2h, so
// this only has to be frequent enough to catch it inside the refresh skew;
// every tick re-checks `needsRefresh` and does nothing when there is still
// life in it.
const TOKEN_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

const WARNING_CODE = "tuya_camera_ipc_down";
// A watchdog fault is not an outage until it has held for a while. A single
// 30 s tick can land entirely inside a normal reconnect gap (close → backoff →
// fresh credentials → subscribe), so warning there trained users to ignore the
// one warning that matters. Two consecutive ticks (~60 s) or the explicit
// time threshold mean the fault persisted across more than one reconnect.
const UNHEALTHY_WARN_MS = 60 * 1000;
const UNHEALTHY_WARN_TICKS = 2;
// The user-visible copy must not interpolate the connected/subscribed counts:
// the hub suppresses identical warnings, but a new count every tick would make
// each report a distinct warning during a sustained outage. Counts stay in the
// ERROR log instead — they are useful when reading logs, not as warning text.
const IPC_DOWN_WARNING =
  "Tuya camera channel is down. Battery and motion updates from the cameras " +
  "are paused while the plugin reconnects automatically. If it stays down, " +
  "re-link the Tuya account (tuya.sharing.start).";
// A sharing token that will not renew. Usually transient — the plugin
// retries — and the copy has to say so, or a blip trains users to
// ignore the one warning that matters.
const REFRESH_FAILED_WARNING_CODE = "tuya_camera_ipc_refresh_failed";

function statusItemsFromDps(dps, codeMap) {
  const items = [];
  for (const [dpId, value] of Object.entries(dps || {})) {
    const code = (codeMap && codeMap[dpId]) || LOW_POWER_DP_CODES[dpId];
    if (code) {
      items.push({ code, value });
      continue;
    }
    if (ALARM_IMAGE_DP_IDS.includes(dpId)) {
      items.push({ code: alarmCodeFrom(value) || "movement_detect_pic", value });
    }
  }
  return items;
}

/** The `cmd` an alarm-image DP carries (e.g. `ipc_human`), or null. */
function alarmCodeFrom(value) {
  try {
    const msg = JSON.parse(Buffer.from(String(value), "base64").toString("utf8"));
    if (msg && typeof msg.cmd === "string" && msg.cmd.length > 0) return msg.cmd;
  } catch (_) {
    /* not the alarm shape */
  }
  return null;
}

/**
 * Collapse a broker frame's datapoints into one `{dpId, value}` shape.
 *
 * The two brokers the plugin has ever read disagree on exactly this
 * field, and it is the only difference between them:
 *
 *   app gateway (retired)  data.dps    = {"145": 20}         — object map
 *   device sharing         data.status = [{dpId:212,value}] — array
 *
 * Both shapes are accepted so a stored or mixed frame is never
 * silently dropped — `parseIpcMessage` returned null for a sharing
 * frame before this, which meant frames were received, logged at
 * info level, and dropped before any device was touched.
 */
function normalizeDps(data) {
  const out = {};
  let any = false;
  // Both, not either: a frame carrying `dps` AND `status` is merged rather
  // than one winning, so a mixed frame never silently loses a datapoint.
  if (data.dps && typeof data.dps === "object" && !Array.isArray(data.dps)) {
    Object.assign(out, data.dps);
    any = true;
  }
  if (Array.isArray(data.status)) {
    for (const item of data.status) {
      if (item && item.dpId != null) {
        out[String(item.dpId)] = item.value;
        any = true;
      }
    }
  }
  return any ? out : null;
}

/**
 * Parse a broker DP message.
 *
 * Shapes: {"protocol":4,"t":…,"data":{"devId":…,"dps":{"145":20,…}}}
 *         {"protocol":4,"t":…,"data":{"devId":…,"status":[{dpId,value}]}}
 * Returns { protocol, dps, items } or null when the payload carries no DPs.
 */
function parseIpcMessage(payload, codeMap) {
  let msg;
  try {
    msg = JSON.parse(payload.toString());
  } catch (_) {
    return null;
  }
  if (!msg || typeof msg !== "object") return null;
  const data = msg.data && typeof msg.data === "object" ? msg.data : msg;
  const dps = normalizeDps(data);
  if (!dps) return null;
  return { protocol: msg.protocol, dps, items: statusItemsFromDps(dps, codeMap) };
}

/**
 * Keeps one Device Sharing broker connection and subscribes the DP
 * topic of every battery camera on it. One session for all cameras —
 * a login per device would trip Tuya's multi-instance lock.
 *
 * The connection is self-healing and loud: a dropped broker or a
 * refused subscribe is logged at ERROR and raised through the plugin
 * API (`api.reportWarning`), never left as a silent absence of
 * datapoints.
 *
 * The hub is sharing-only by construction: `start()` refuses to run
 * until a `_sharingBroker` resolver is installed, and the caller
 * (`startIpcCapture`) installs one only when a linked credential
 * exists on disk.
 */
class IpcStatusHub {
  constructor(options, dm, api, log, codeMap, pluginApi) {
    this.options = options || {};
    this.dm = dm;
    this.api = api;
    this.log = log;
    // Authoritative dpId -> code map from the device model, when we have one;
    // the built-in table is the fallback.
    this.codeMap = codeMap || null;
    // The Doimus plugin api (api.reportWarning); the cloud api is only a
    // fallback because init-projects wires its warning handler to the same call.
    this.pluginApi = pluginApi || null;
    this.client = null;
    this.topics = new Map();
    this.devices = [];
    this.stopped = false;

    // Injectable seams for tests.
    this.mqttFactory = null; // () => require("mqtt")
    // Device Sharing. `_sharingClient` is the credential holder (it
    // knows how to renew), `_sharingBroker` resolves credentials +
    // topic templates, and `_onSharingToken` persists a rotated pair
    // back to disk. The hub does not run without a broker: there is
    // no other transport to fall back to.
    this._sharingClient = null;
    this._sharingBroker = null;
    this._onSharingToken = null;

    // Liveness bookkeeping.
    this.status = { state: "idle" };
    this._subscribed = new Set();
    this._backoffAttempt = 0;
    this._connecting = false;
    this._reconnectTimer = null;
    this._subscribeTimer = null;
    this._stabilityTimer = null;
    this._watchdogTimer = null;
    this._refreshTimer = null;
    this._tokenTimer = null;
    // Which warnings are currently raised, so a recovery retracts them and a
    // healthy start never sends a spurious clear. A Set, not a bool: each
    // fault needs its own retraction.
    this._warned = new Set();
    // Watchdog episode latch. A warning is raised only once an unhealthy state
    // has survived the threshold; a recovery (verified subscribe or a healthy
    // tick) ends the episode so the next fault can warn again.
    this._unhealthySince = null;
    this._unhealthyTicks = 0;
    this._unhealthyWarned = false;
    // Timing knobs (overridable so tests need not wait 20 s for a failure).
    this._subscribeTimeoutMs = this.options.ipcSubscribeTimeoutMs || SUBSCRIBE_TIMEOUT_MS;
    this._reconnectBaseMs = this.options.ipcReconnectBaseMs || RECONNECT_BASE_MS;
    this._reconnectMaxMs = this.options.ipcReconnectMaxMs || RECONNECT_MAX_MS;
    this._stableConnMs = this.options.ipcStableConnMs || STABLE_CONN_MS;
  }

  _mqtt() {
    if (this.mqttFactory) return this.mqttFactory();
    return require("mqtt");
  }

  /** ERROR log + user-visible plugin warning — the "never fail silently" path. */
  _loud(reason) {
    this.log("error", `[IPC] ${reason}`);
    const covered = this._subscribed.size >= this.topics.size && this.topics.size > 0;
    this._report(
      WARNING_CODE,
      "Tuya camera channel is down (" +
        reason +
        "). Battery and motion updates from the cameras are paused while " +
        "the plugin reconnects automatically. If it stays down, re-link the " +
        "Tuya account (tuya.sharing.start).",
    );
    return covered;
  }

  _report(code, message) {
    this._warned = this._warned || new Set();
    this._warned.add(code);
    const api = this.pluginApi || (this.dm && this.dm.api);
    if (api && typeof api.reportWarning === "function") {
      try {
        api.reportWarning(code, message);
      } catch (e) {
        this.log("warn", `[IPC] reportWarning threw: ${e.message}`);
      }
    }
  }

  /**
   * Clear the channel warning once the subscription is verified again, so
   * the app stops showing a fault the plugin has already healed by itself.
   *
   * Deliberately unconditional. A verified subscription is positive proof the
   * channel works, so it retracts whatever this hub previously reported — and
   * that includes warnings raised by an EARLIER process. The host persists a
   * warning to its database and does not tie it to the plugin instance, so a
   * restart leaves the old one standing while this hub's in-memory record of
   * it starts empty. Guarding the retraction on "did I raise one?" therefore
   * meant a channel that was faulted at shutdown, re-linked, and then came up
   * healthy kept showing a fault for the rest of the run — which is exactly
   * what a stale `tuya_camera_ipc_down` on a working peephole is.
   */
  _clearWarning() {
    if (this.stopped) return;
    this._warned = new Set();
    const api = this.pluginApi || (this.dm && this.dm.api);
    if (api && typeof api.reportWarning === "function") {
      try {
        api.reportWarning("", "");
      } catch (e) {
        this.log("warn", `[IPC] reportWarning (clear) threw: ${e.message}`);
      }
    }
  }

  /** End the current watchdog fault episode; the next fault warns afresh. */
  _resetUnhealthyLatch() {
    this._unhealthySince = null;
    this._unhealthyTicks = 0;
    this._unhealthyWarned = false;
  }

  async start(devices) {
    this.stopped = false;
    if (Array.isArray(devices)) this.devices = devices;
    this.topics.clear();
    if (!this._sharingBroker) {
      // No credential, no transport: nothing to subscribe and
      // nothing to retry — the user has to add the User Code
      // and link the account. Pretending to start would read
      // as "healthy" while delivering nothing.
      this.status = { state: "idle", reason: "no sharing credential" };
      this._loud(
        "the Device Sharing link is not set up — add the Smart Life " +
          "User Code in the plugin settings and run Link renewable account",
      );
      return;
    }
    const broker = await this._sharingBroker().catch(() => null);
    if (!broker) {
      this._loud(
        "the Device Sharing transport could not be resolved; motion, " +
          "doorbell and battery updates are paused until it recovers",
      );
      this._scheduleReconnect();
      return;
    }
    // The sharing broker's topics are server-supplied templates, not a fixed
    // prefix, so they have to come from the broker resolver rather than from a
    // derived name. Both suffixes are subscribed: the SDK picks one from
    // per-device `supportLocal` flags that `mqttConfig()` does not return, and
    // a live run confirmed this device reports on `/pen` while `/sta` carried
    // the same lifecycle frames — so accepting either is cheaper than guessing.
    const topics = this._sharingTopics(broker, this.devices);
    for (const { deviceId, topics: subs } of topics) {
      for (const topic of subs) this.topics.set(topic, deviceId);
    }
    this.log(
      "info",
      `[IPC] Device Sharing transport: ${this.topics.size} topic(s) for ${topics.length} camera(s)`,
    );

    this._scheduleTokenRefresh();
    this._scheduleWatchdog();
    this._scheduleRefresh();
    await this._connect();
  }

  /**
   * Build the per-device topic pairs to subscribe, from the server's template.
   *
   * Mirrors the SDK's `subscribe_topic` (`mq.py:106-112`), which appends `/pen`
   * when a device's datapoints are all `supportLocal` and `/sta` otherwise.
   */
  _sharingTopics(broker, devices) {
    const devTopic = broker.devTopic;
    if (!devTopic) throw new Error("the sharing broker returned no device topic template");
    return devices.map((d) => ({
      deviceId: d.id,
      topics: [deviceTopic(devTopic, d.id, true), deviceTopic(devTopic, d.id, false)],
    }));
  }

  /** Resolve a (fresh) broker and open a client, verifying the subscription. */
  async _connect() {
    if (this.stopped) return;
    this._connecting = true;
    this.status = { state: "connecting" };

    let broker = null;
    let reason = "the sharing broker could not be resolved";
    try {
      broker = await this._sharingBroker();
    } catch (e) {
      // A resolution failure is usually transient — the refresh token is
      // renewed, not re-scanned — so it must not borrow the "re-link
      // required" copy a dead QR session once needed.
      reason = `Device Sharing broker resolution failed: ${e.message}`;
    }
    if (this.stopped) {
      this._connecting = false;
      return;
    }
    if (!broker) {
      this._connecting = false;
      // A resolution failure is usually transient — the refresh
      // token is renewed, not re-scanned — so it must not borrow
      // the "re-link required" copy a dead QR session once needed.
      this._loud(
        "the Device Sharing transport could not be resolved" +
          (reason ? ` (${reason})` : "") +
          "; motion, doorbell and battery updates are paused until it recovers",
      );
      this._scheduleReconnect();
      return;
    }

    this._teardownClient();

    // The sharing broker hands over explicit clientId/username/password.
    const clientId = broker.clientId;
    const username = broker.username;
    const wanted = Array.from(this.topics.keys());
    this._subscribed = new Set();

    let client;
    try {
      const mqtt = this._mqtt();
      client = mqtt.connect(broker.url, {
        clientId,
        username,
        password: broker.password,
        keepalive: 30,
        // We own reconnection: off so every retry re-resolves the broker with
        // fresh credentials instead of replaying a possibly-rotated pair.
        reconnectPeriod: 0,
        connectTimeout: 10000,
      });
    } catch (e) {
      this._connecting = false;
      this._loud(`mqtt client could not be created: ${e.message}`);
      this._scheduleReconnect();
      return;
    }
    this.client = client;

    this._subscribeTimer = setTimeout(() => {
      if (this.stopped) return;
      if (this._subscribed.size < wanted.length) {
        this._loud(
          `broker connected but only ${this._subscribed.size}/${wanted.length} subscription(s) succeeded within ${this._subscribeTimeoutMs}ms`,
        );
        this._rebuild("subscribe timeout");
      }
    }, this._subscribeTimeoutMs);
    this._subscribeTimer.unref();

    client.on("connect", () => {
      // A rebuild may have replaced this client while its connect event was in
      // flight. Only the client we still own may claim `_connecting` or run the
      // subscribe callbacks below.
      if (client !== this.client || this.stopped) return;
      this._connecting = false;
      this.log(
        "info",
        `[IPC] sharing broker connected (clientId=${clientId}) — subscribing ${wanted.length} camera DP topic(s)`,
      );
      for (const topic of wanted) {
        client.subscribe(topic, { qos: 1 }, (err) => {
          // The subscribe reply can arrive after a rebuild or stop(). Without
          // this guard a dead client's ack would add topics to the new
          // client's bookkeeping — and could clear a warning that is still
          // real for the replacement socket.
          if (client !== this.client || this.stopped) return;
          if (err) {
            // A refused subscribe is a hard failure: report it and rebuild.
            this._loud(`subscribe ${topic} failed: ${err.message}`);
            this._rebuild(`subscribe failed (${topic})`);
            return;
          }
          this._subscribed.add(topic);
          this.log("info", `[IPC] subscribed ${topic}`);
          const verified =
            this._subscribed.size >= wanted.length && wanted.length > 0;
          if (verified) {
            if (this._subscribeTimer) {
              clearTimeout(this._subscribeTimer);
              this._subscribeTimer = null;
            }
            this.status = { state: "subscribed", topics: wanted.length };
            this.log(
              "info",
              `[IPC] subscription verified — ${wanted.length} camera DP topic(s) live`,
            );
            // The channel healed itself; retract any warning it raised, and any
            // left by a previous process. The watchdog episode ends here too,
            // so a later drop is judged on its own merits rather than against
            // a warning we already retracted.
            this._clearWarning();
            this._resetUnhealthyLatch();
            // The backoff is deliberately NOT reset here. A verified
            // subscription says the credentials work, not that this connection
            // survives; resetting on it is what turned a broker idle-teardown
            // into an endless 5s reconnect loop. _scheduleStabilityCheck does
            // the reset, once the connection has actually held.
            this._scheduleStabilityCheck();
            this._notifyReachabilityChanged();
          }
        });
      }
      // No wake publish: `m/w/{devId}` was the app-gateway's topic, and the
      // Device Sharing broker is a subscriber-only surface for this device —
      // no equivalent wake topic is documented for it, and none is needed: a
      // live run showed the peephole volunteering its full DP map (battery,
      // awake, SD, status) unprompted the moment it connected.
    });

    client.on("message", (topic, payload) => this._onMessage(topic, payload));

    client.on("error", (err) => {
      if (this.stopped) return;
      this._connecting = false;
      this.log("error", `[IPC] broker error: ${err.message}`);
      this.status = { state: "error", error: err.message };
      // An error is followed by "close"; the close handler schedules the retry.
    });

    client.on("offline", () => {
      if (this.stopped) return;
      this._subscribed.clear();
      this.status = { state: "offline" };
      this._notifyReachabilityChanged();
    });

    client.on("close", () => {
      if (this.stopped) return;
      // A close is a failure only when it is the client we are still using.
      // A rebuild tears the old client down on purpose, and that close must
      // not schedule a reconnect: the rebuild is already opening a fresh
      // client, so the stray timer it would leave behind rebuilds again, and
      // again — the channel churned every two minutes for as long as the
      // plugin ran. It must not clear the subscription bookkeeping either:
      // by the time the old client closes, those entries are the new client's.
      if (this.client !== client) return;
      this.log(
        "warn",
        "[IPC] sharing broker connection closed — the channel is down, reconnecting with fresh credentials",
      );
      this._subscribed.clear();
      this.status = { state: "closed" };
      this._notifyReachabilityChanged();
      this._scheduleReconnect();
    });
  }

  /** Backoff retry: tear the dead client down and reconnect from scratch. */
  _scheduleReconnect() {
    if (this.stopped || this._reconnectTimer) return;
    const delay = Math.min(
      this._reconnectBaseMs * Math.pow(2, this._backoffAttempt),
      this._reconnectMaxMs,
    );
    this._backoffAttempt += 1;
    this.log(
      "warn",
      `[IPC] channel down — retrying in ${delay}ms (attempt ${this._backoffAttempt})`,
    );
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._rebuild("scheduled retry");
    }, delay);
    this._reconnectTimer.unref();
  }

  _rebuild(reason) {
    if (this.stopped) return;
    if (reason) this.log("info", `[IPC] rebuilding the channel (${reason})`);
    this._teardownClient();
    this._connect().catch((e) =>
      this.log("error", `[IPC] reconnect failed: ${e.message}`),
    );
  }

  /**
   * Reset the reconnect backoff, but only once a connection has proven it is
   * not going to drop straight back out.
   *
   * This is the signal the subscribe path used to send, and it was the wrong
   * one. The broker closes an idle connection on its own; the plugin's
   * forced teardown (`client.end(true)`) fires the same close handler; the
   * retry re-subscribes within 5s; and because subscribing reset the counter,
   * every attempt looked like attempt 1 forever. The channel then reconnected
   * roughly every 5s in a self-sustaining loop — observed at 176 reconnects in
   * a 15-minute window.
   *
   * Requiring the connection to survive STABLE_CONN_MS keeps the fast recovery
   * a real outage needs (the first retry is still 5s) while making a flapping
   * broker escalate 5s → 15s → 30s → 60s → 120s.
   */
  _scheduleStabilityCheck() {
    if (this._stabilityTimer) clearTimeout(this._stabilityTimer);
    this._stabilityTimer = setTimeout(() => {
      this._stabilityTimer = null;
      if (this.stopped) return;
      // Only the connection that is still live may vouch for the backoff.
      if (!this.client || !this.client.connected) return;
      if (this._backoffAttempt !== 0) {
        this.log(
          "info",
          `[IPC] connection stable for ${Math.round(this._stableConnMs / 1000)}s — reconnect backoff reset`,
        );
      }
      this._backoffAttempt = 0;
    }, this._stableConnMs);
    this._stabilityTimer.unref();
  }

  _teardownClient() {
    if (this._subscribeTimer) {
      clearTimeout(this._subscribeTimer);
      this._subscribeTimer = null;
    }
    // A pending stability check belongs to the connection being discarded: it
    // must never vouch for a backoff on behalf of a socket that no longer
    // exists.
    if (this._stabilityTimer) {
      clearTimeout(this._stabilityTimer);
      this._stabilityTimer = null;
    }
    if (this.client) {
      try {
        this.client.end(true);
      } catch (_) {
        /* already closed */
      }
      this.client = null;
    }
  }

  /**
   * The watchdog backstop. mqtt keepalive detects an idle drop within ~45 s, but
   * a half-open socket or a subscribe that silently stopped delivering would
   * otherwise go unnoticed — so every 30 s the live client must still be
   * connected AND still hold the full set of confirmed subscriptions.
   *
   * Reconnection starts on the first unhealthy tick; only the user-visible
   * warning waits for the fault to persist. Normal reconnects regularly straddle
   * one tick, and warning on each one produced a stream of false outages.
   */
  _scheduleWatchdog() {
    if (this._watchdogTimer) return;
    const every = this.options.ipcWatchdogMs || WATCHDOG_INTERVAL_MS;
    this._watchdogTimer = setInterval(() => {
      if (this.stopped || this._connecting) return;
      const connected = !!(this.client && this.client.connected);
      const verified =
        this.topics.size > 0 && this._subscribed.size >= this.topics.size;
      if (connected && verified) {
        this._resetUnhealthyLatch();
        return;
      }
      // Never delay recovery to wait for the warning threshold.
      this._scheduleReconnect();

      // The detailed reason stays in the ERROR log on every unhealthy tick —
      // it is what makes a sustained fault diagnosable after the fact.
      this.log(
        "error",
        `[IPC] channel unhealthy (connected=${connected}, subscribed=${this._subscribed.size}/${this.topics.size})`,
      );

      const now = Date.now();
      if (this._unhealthySince === null) this._unhealthySince = now;
      this._unhealthyTicks += 1;
      const persisted =
        now - this._unhealthySince >= UNHEALTHY_WARN_MS ||
        this._unhealthyTicks >= UNHEALTHY_WARN_TICKS;
      if (persisted && !this._unhealthyWarned) {
        // One report per episode, with text that never changes: the hub dedups
        // identical warnings, and this is the only copy the user should see.
        this._unhealthyWarned = true;
        this._report(WARNING_CODE, IPC_DOWN_WARNING);
      }
    }, every);
    this._watchdogTimer.unref();
  }

  /**
   * Proactive refresh: re-resolve the broker and reconnect on a slow schedule,
   * as a backstop for a silently-rotated broker credential. Real disconnects
   * are already covered by the watchdog and the backoff reconnect, so this
   * deliberately runs far less often than the broker credentials go stale —
   * see REFRESH_INTERVAL_MS for why churning this every 45 min was a liability.
   */
  _scheduleRefresh() {
    if (this._refreshTimer) return;
    const every = this.options.ipcRefreshMs || REFRESH_INTERVAL_MS;
    this._refreshTimer = setInterval(() => {
      if (this.stopped || this._connecting) return;
      this.log("info", "[IPC] proactive broker re-resolve (keeping the credential fresh)");
      this._backoffAttempt = 0;
      this._rebuild("scheduled refresh");
    }, every);
    this._refreshTimer.unref();
  }

  /**
   * Renew the Device Sharing access token before it lapses.
   *
   * This is the load-bearing renewal path: the token is only good for ~2h,
   * and unlike the retired app-gateway session a failure here is RECOVERABLE —
   * the refresh token renews it. That is exactly why a failure must be loud
   * (see `_reportRefreshFailure`) instead of leaving the channel quietly
   * degrading.
   *
   * Same timer idiom as the rest of this class: idempotent guard, `stopped`
   * re-checked inside the callback, unref'd, cleared in stop().
   */
  _scheduleTokenRefresh() {
    if (this._tokenTimer) return;
    const every = this.options.tokenRefreshMs || TOKEN_REFRESH_INTERVAL_MS;
    this._tokenTimer = setInterval(() => {
      if (this.stopped || this._connecting) return;
      this._refreshSharingToken().catch((e) => {
        this.log("warn", `[IPC] token refresh threw: ${e.message}`);
      });
    }, every);
    this._tokenTimer.unref();
  }

  /**
   * Refresh the sharing token if it is close to expiry, and persist whatever
   * the server hands back.
   *
   * `refreshAccessToken` returns false both for "nothing to do" and for "the
   * refresh token is dead", so the state is re-derived from `needsRefresh`
   * afterwards rather than trusting the boolean. A dead refresh token is the
   * one failure that genuinely needs a human, and it must not read as the
   * benign case.
   */
  async _refreshSharingToken() {
    const client = this._sharingClient;
    if (!client || !this._sharingBroker) return;

    if (!client.needsRefresh) {
      // Healthy: report freshness, and retract a previous failure if the
      // renewal started working again.
      if (this._warned && this._warned.has(REFRESH_FAILED_WARNING_CODE)) {
        this._clearWarning();
      }
      return;
    }

    this.log("info", "[IPC] sharing access token is expiring — renewing");
    const ok = await client.refreshAccessToken(true);

    // Persist unconditionally: a successful refresh rotates the pair, and a
    // failed one must not lose the refresh token we still hold.
    if (this._onSharingToken) this._onSharingToken(client);

    if (ok) {
      this.log(
        "info",
        `[IPC] sharing token renewed; next expiry ${new Date(client.tokenInfo.expireAt).toISOString()}`,
      );
      // The broker credentials were minted from the old token, so they have to
      // be re-resolved against the new one.
      this._backoffAttempt = 0;
      this._rebuild("sharing token renewed");
      return;
    }
    this._reportRefreshFailure();
  }

  /**
   * Renewal failed (or the broker could not be resolved). Unlike the retired
   * app-gateway expiry, this is usually recoverable on the next tick — so the
   * copy says what is actually true: motion updates stop when the token
   * lapses, and renewal is being retried, rather than promising a self-heal
   * or sending the user to a QR scan that may not help.
   */
  _reportRefreshFailure(reason) {
    this.log(
      "error",
      reason ||
        "[IPC] the sharing access token could not be renewed — motion updates will stop when it lapses",
    );
    this._report(
      REFRESH_FAILED_WARNING_CODE,
      "The Tuya account credential could not be renewed automatically, so battery " +
        "camera motion and snapshots will stop when it expires. This is normally " +
        "temporary and the plugin keeps retrying; no action is needed. If it does " +
        "not recover on its own, re-link the Tuya account (tuya.sharing.start).",
    );
  }

  /**
   * Whether the Device Sharing broker is currently connected and fully
   * subscribed for this device's DP topics. A verified IPC subscription means
   * we have a live channel to the camera even when the cloud/OpenAPI reports
   * it offline (battery/low-power cameras sleep as far as the OpenAPI is
   * concerned but still report DPs over Device Sharing).
   */
  isDeviceReachableViaIpc(deviceId) {
    if (this.stopped || !deviceId) return false;
    if (!this.client || !this.client.connected) return false;
    let has = false;
    for (const [topic, devId] of this.topics.entries()) {
      if (devId === deviceId) {
        has = true;
        if (!this._subscribed.has(topic)) return false;
      }
    }
    return has;
  }

  _notifyReachabilityChanged() {
    if (typeof this.onReachabilityChanged === "function") {
      try {
        this.onReachabilityChanged();
      } catch (e) {
        this.log("warn", `[IPC] reachability callback threw: ${e.message}`);
      }
    }
  }

  _onMessage(topic, payload) {
    const deviceId = this.topics.get(topic);
    if (!deviceId) return;

    const parsed = parseIpcMessage(payload, this.codeMap);
    if (!parsed) {
      this.log("info", `[IPC] rx on ${topic}: ${payload.toString().slice(0, 200)}`);
      return;
    }

    const device = this.dm.getDevice(deviceId);
    if (!device) return;

    const items = parsed.items;
    this.log("info", `[IPC] ${device.name} dps: ${JSON.stringify(parsed.dps)}`);
    if (items.length === 0) return;

    // Merge into device.status so the mapper and the motion pipeline see the
    // same datapoints they would have received from the cloud push.
    for (const item of items) {
      const existing = (device.status || []).find((s) => s.code === item.code);
      if (existing) existing.value = item.value;
      else (device.status || (device.status = [])).push({ code: item.code, value: item.value });
    }

    this.dm.emit(TuyaDeviceManager.Events.DEVICE_STATUS_UPDATE, device, items);
  }

  stop() {
    this.stopped = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._watchdogTimer) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
    if (this._tokenTimer) {
      clearInterval(this._tokenTimer);
      this._tokenTimer = null;
    }
    // A new run must judge its own watchdog episode, not inherit this one.
    this._resetUnhealthyLatch();
    this._teardownClient();
    this._notifyReachabilityChanged();
  }
}

module.exports = {
  IpcStatusHub,
  UNVERIFIABLE_CAMERA_KEYS,
  statusItemsFromDps,
  parseIpcMessage,
  normalizeDps,
  REFRESH_FAILED_WARNING_CODE,
};
