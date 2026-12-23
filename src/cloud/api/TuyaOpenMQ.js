// SPDX-License-Identifier: MIT
//
// Ported from homebridge-tuya-platform (MIT) — https://github.com/0x5e/homebridge-tuya-platform
// Copyright (c) 2014-2021 Tuya Inc.
// Modified for Doimus: The upstream's MQTT client was carried across from TypeScript to JavaScript and adapted to the Doimus plugin lifecycle.
//
// Full attribution and the upstream licence text: see NOTICE.

const crypto = require("crypto");
const dns = require("dns");
const { PrefixLogger } = require("../../shared/Logger");
const { redactUrl } = require("../../shared/plugin-utils");
const { decryptGCM } = require("../../local/protocol/ProtocolUtilities");

const GCM_TAG_LENGTH = 16;
const INITIAL_RETRY_DELAY = 2000; // 2 seconds
const MAX_RETRY_DELAY = 120000; // 2 minutes

class TuyaOpenMQ {
  constructor(api, log = console, debug = false, forceIPv4 = false) {
    this.api = api;
    this.debug = debug;
    this.forceIPv4 = forceIPv4;
    this.version = "1.0";
    this.messageListeners = new Set();
    this.linkId = crypto.randomUUID();
    this.consumedQueue = [];
    this.log = new PrefixLogger(log, "TuyaOpenMQ", debug);
    this.running = false;
    this.retryDelay = INITIAL_RETRY_DELAY;
    this._retryTimer = null; // separate timer for retry backoff
    this._expireTimer = null; // separate timer for MQTT credential expiry
    this._connecting = false; // flag to prevent close-handler race during _connect()
    this.config = null;
    this.client = null;
    // Called after every successful (re)connect. Anything that missed updates
    // while the channel was down uses this to re-read state instead of waiting
    // for the next scheduled reconciliation.
    this.onConnect = null;
  }

  start() {
    this.running = true;
    this.retryDelay = INITIAL_RETRY_DELAY;
    this.log.info("MQTT start requested, initiating connection...");
    this._connect();
  }

  stop() {
    this.running = false;
    this._clearTimers();
    if (this.client) {
      const c = this.client;
      this.client = null;
      c.removeAllListeners();
      const r = c.end(true);
      if (r && typeof r.catch === "function") r.catch(() => {});
    }
    this.config = null;
  }

  _clearTimers() {
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    if (this._expireTimer) {
      clearTimeout(this._expireTimer);
      this._expireTimer = null;
    }
  }

  _scheduleReconnect() {
    if (!this.running) return;
    if (this._retryTimer) return; // already scheduled

    this.log.info(
      "Scheduling MQTT reconnect in %dms (backoff)",
      this.retryDelay,
    );
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      // Exponential backoff with cap
      this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_DELAY);
      this._connect();
    }, this.retryDelay);
  }

  async _connect() {
    if (!this.running) return;

    // Prevent re-entrancy: if a connection attempt is already in progress
    // (e.g. _expireTimer fired while _scheduleReconnect is pending), bail out.
    if (this._connecting) {
      this.log.debug("MQTT _connect skipped: already connecting");
      return;
    }

    // Prevent close-handler race: signal we're in the connect loop
    // so the old client's async close event doesn't trigger _scheduleReconnect.
    this._connecting = true;

    // Clean up previous connection completely (like reference's this.stop())
    this._clearTimers();
    if (this.client) {
      const c = this.client;
      this.client = null;
      c.removeAllListeners();
      const r = c.end(true);
      if (r && typeof r.catch === "function") r.catch(() => {});
    }
    this.config = null;

    let res;
    try {
      res = await this._getMQConfig("mqtt");
    } catch (err) {
      this.log.error(`Get MQTT config error: ${err.message}`);
      this._connecting = false;
      this._scheduleReconnect();
      return;
    }

    // stop() may have been called while we were awaiting — bail if so
    if (!this.running) {
      this._connecting = false;
      return;
    }

    if (res.success === false) {
      this.log.warn(
        "Get MQTT config failed. code = %s, msg = %s. Will retry.",
        res.code,
        res.msg,
      );
      this._connecting = false;
      this._scheduleReconnect();
      return;
    }

    // Config fetched successfully — reset retry delay
    this.retryDelay = INITIAL_RETRY_DELAY;

    if (!res.result) {
      this.log.error(
        "MQTT config response missing 'result' field: code=%s msg=%s",
        res.code,
        res.msg,
      );
      this._connecting = false;
      this._scheduleReconnect();
      return;
    }

    const { url, client_id, username, password, expire_time, source_topic } =
      res.result;

    if (!url || !client_id || !username || !password) {
      this.log.error(
        "MQTT config missing required fields: url=%s client_id=%s",
        !!url,
        !!client_id,
      );
      this._connecting = false;
      this._scheduleReconnect();
      return;
    }

    if (!source_topic || !source_topic.device) {
      this.log.error("MQTT config missing source_topic.device");
      this._connecting = false;
      this._scheduleReconnect();
      return;
    }

    this.log.info(`Connecting to MQTT: ${redactUrl(url)}`);

    // Store config BEFORE connecting so _onMessage can use it immediately
    this.config = res.result;

    // Disable mqtt.js built-in reconnect — we manage reconnection ourselves
    // via _scheduleReconnect() which fetches fresh credentials before retrying.
    // mqtt.js auto-reconnect with stale credentials causes auth errors that
    // trigger destructive plugin restarts in the Go backend.
    const opts = {
      clientId: client_id,
      username,
      password,
      reconnectPeriod: 0,
    };

    if (this.forceIPv4) {
      opts.lookup = (hostname, options, callback) => {
        dns.lookup(hostname, { family: 4 }, callback);
      };
    }

    // Required here rather than at module load: the local-only deployment never
    // opens an MQTT session, so pulling the mqtt client (and its transitive
    // tree) into the process just by loading the plugin is pure footprint.
    const mqtt = require("mqtt");
    const client = mqtt.connect(url, opts);

    client.on("connect", () => {
      this.log.info("MQTT Connected");
      if (typeof this.onConnect === "function") {
        try {
          this.onConnect();
        } catch (e) {
          this.log.debug(`onConnect handler failed: ${e.message}`);
        }
      }
    });

    client.on("error", (error) => {
      this.log.error(`MQTT Error: ${error.message}`);
      // mqtt.js auto-reconnect is disabled (reconnectPeriod=0). We handle
      // all reconnection via _scheduleReconnect() which fetches fresh
      // MQTT credentials before retrying.
      if (this.running && !this._retryTimer) {
        this.log.info("MQTT error triggered reconnect schedule");
        this._scheduleReconnect();
      }
    });

    client.on("close", () => {
      this.log.info("MQTT Connection closed");
      // Only schedule external reconnect if we're NOT in the middle of
      // _connect()'s own cleanup. When _connecting is true, the close
      // event is from the old client being ended during cleanup — ignore it.
      // Also skip if a retry timer is already armed (prevents duplicates).
      if (this.running && !this._connecting && !this._retryTimer) {
        // Clear the expire timer — we're reconnecting now, so the old
        // credential-expiry schedule is stale.
        if (this._expireTimer) {
          clearTimeout(this._expireTimer);
          this._expireTimer = null;
        }
        this._scheduleReconnect();
      }
    });

    // Capture the config password in the closure so each client instance
    // uses its own credentials for decryption (avoids stale-password issues
    // if the shared this.config changes before a delayed message arrives).
    const _mqPassword = password;
    client.on("message", (topic, payload) => {
      this._onMessage(topic, payload, _mqPassword);
    });

    client.subscribe(source_topic.device, (err) => {
      if (err) {
        this.log.error(`MQTT Subscribe error: ${err.message}`);
        this.log.warn("Subscription failed — will reconnect to retry");
        // Trigger reconnect so we get fresh credentials and retry subscribe
        if (this.running && !this._retryTimer) {
          this._scheduleReconnect();
        }
      } else {
        this.log.info(`MQTT Subscribed to: ${source_topic.device}`);
      }
    });

    this.client = client;

    // Reconnecting is complete — release the guard so close events
    // from this point on can trigger reconnect if needed.
    this._connecting = false;

    // Schedule periodic reconnection before MQTT token expires
    // Stored in _expireTimer (separate from _retryTimer to avoid conflicts)
    const expireDelay = Math.max(5000, (Number(expire_time) || 0) - 60) * 1000;
    this._expireTimer = setTimeout(
      () => {
        this._expireTimer = null;
        this.log.debug("MQTT expire_time reached, reconnecting...");
        this._connect();
      },
      expireDelay,
    );
  }

  async _getMQConfig(linkType) {
    return this.api.post("/v1.0/iot-03/open-hub/access-config", {
      uid: this.api.tokenInfo.uid,
      link_id: this.linkId,
      link_type: linkType,
      topics: "device",
      msg_encrypted_version: this.version,
    });
  }

  async _onMessage(topic, payload, mqPassword) {
    try {
      const parsed = JSON.parse(payload.toString());
      const { protocol, data, t } = parsed;

      if (!data) {
        this.log.warn(`MQTT message has no data field: ${payload.toString()}`);
        return;
      }

      // Use the closure-captured password (per-client-instance) first,
      // fall back to this.config.password for backward compatibility.
      const password = mqPassword || (this.config ? this.config.password : "");

      const messageData = this._decodeMQMessage(data, password, t);
      if (!messageData) {
        this.log.warn(
          "Message decode returned empty payload for protocol=%s",
          protocol,
        );
        return;
      }

      const message = JSON.parse(messageData);
      const statusCodes = (message.status || []).map((s) => s.code).join(",");
      // Per-message dump: devices report every few seconds, so this belongs at
      // debug — at info level it dominated the hub log.
      this.log.debug(
        `MQTT: devId=${message.devId} proto=${protocol} codes=[${statusCodes}] ` +
          JSON.stringify({ topic, t, status: message.status }),
      );

      this._fixWrongOrderMessage(protocol, message, t);

      for (const listener of this.messageListeners) {
        try {
          listener(topic, protocol, message);
        } catch (listenerErr) {
          this.log.error(`MQTT listener error: ${listenerErr.message}`);
        }
      }
    } catch (err) {
      this.log.warn(
        `MQTT message processing error: ${err.message}\npayload: ${payload.toString().substring(0, 500)}`,
      );
    }
  }

  _fixWrongOrderMessage(protocol, message, t) {
    if (protocol !== 4) return;
    if (!message || !message.status) return;

    const currentPayload = { protocol, message, t };
    const lastPayload = this.consumedQueue[this.consumedQueue.length - 1];

    if (lastPayload && currentPayload.t < lastPayload.t) {
      this.log.debug("Message received with wrong order.");
      this.log.debug(
        `LastMessage: dataId = ${lastPayload.message.dataId}, t = ${lastPayload.t}`,
      );
      this.log.debug(`CurrentMessage: dataId = ${message.dataId}, t = ${t}`);

      for (const _status of message.status) {
        for (const payload of [...this.consumedQueue].reverse()) {
          if (message.devId !== payload.message.devId) continue;
          const latestStatus = payload.message.status.find(
            (item) => item.code === _status.code,
          );
          if (latestStatus && latestStatus.value !== _status.value) {
            this.log.debug(`Override status ${JSON.stringify(latestStatus)} => ${JSON.stringify(_status)}`);
            _status.value = latestStatus.value;
            _status.t = latestStatus.t;
          }
          break;
        }
      }
      return;
    }

    this.consumedQueue.push(currentPayload);
    while (this.consumedQueue.length > 100) {
      this.consumedQueue.shift();
    }
    while (this.consumedQueue.length > 0) {
      let entryT = this.consumedQueue[0].t;
      if (entryT > Math.pow(10, 12)) entryT = entryT / 1000;
      if (Date.now() / 1000 > entryT + 30) {
        this.consumedQueue.shift();
      } else {
        break;
      }
    }
  }

  _decodeMQMessage_1_0(b64msg, password) {
    const key = password.substring(8, 24);
    const buf = Buffer.from(b64msg, "base64");
    const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
    decipher.setAutoPadding(true);
    return Buffer.concat([decipher.update(buf), decipher.final()]).toString(
      "utf8",
    );
  }

  _decodeMQMessage_2_0(data, password, t) {
    const tmpbuffer = Buffer.from(data, "base64");
    const key = password.substring(8, 24);
    const iv_length = tmpbuffer.readUIntBE(0, 4);
    const iv_buffer = tmpbuffer.slice(4, iv_length + 4);
    const data_buffer = tmpbuffer.slice(
      iv_length + 4,
      tmpbuffer.length - GCM_TAG_LENGTH,
    );
    const tag = tmpbuffer.slice(tmpbuffer.length - GCM_TAG_LENGTH, tmpbuffer.length);
    // Tuya Cloud now authenticates v2.0 messages with the decimal timestamp as
    // ASCII; older messages carried the same value as a 6-byte big-endian
    // buffer. Try both, so neither generation of message is dropped.
    const aads = [];
    if (t !== undefined && t !== null) aads.push(Buffer.from(String(t), "utf8"));
    const legacy = Buffer.allocUnsafe(6);
    legacy.writeUIntBE(Number(t) || 0, 0, 6);
    aads.push(legacy);
    for (const aad of aads) {
      try {
        const decoded = decryptGCM(data_buffer, key, iv_buffer, tag, aad).toString("utf8");
        if (this._isValidJson(decoded)) return decoded;
      } catch (_) {
        /* try the next AAD form */
      }
    }
    return "";
  }

  _decodeMQMessage(data, password, t) {
    // The server does not reliably honor the msg_encrypted_version we request:
    // it may interleave v1.0 (AES-ECB) and v2.0 (AES-GCM) messages on the same
    // topic. Try the configured version first, then fall back to the other,
    // accepting whichever produces valid JSON.
    const attempts =
      this.version === "2.0"
        ? [
            () => this._decodeMQMessage_2_0(data, password, t),
            () => this._decodeMQMessage_1_0(data, password),
          ]
        : [
            () => this._decodeMQMessage_1_0(data, password),
            () => this._decodeMQMessage_2_0(data, password, t),
          ];

    for (const attempt of attempts) {
      try {
        const decoded = attempt();
        if (decoded && this._isValidJson(decoded)) {
          return decoded;
        }
      } catch (err) {
        this.log.debug(`MQTT decode attempt failed: ${err.message}`);
      }
    }
    return null;
  }

  _isValidJson(str) {
    try {
      JSON.parse(str);
      return true;
    } catch (err) {
      return false;
    }
  }

  addMessageListener(listener) {
    this.messageListeners.add(listener);
  }
}

module.exports = TuyaOpenMQ;
