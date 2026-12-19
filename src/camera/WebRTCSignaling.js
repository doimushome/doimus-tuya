"use strict";
// SPDX-License-Identifier: MIT
//
// Ported from go2rtc (MIT) — https://github.com/AlexxIT/go2rtc
// Copyright (c) 2022 Alexey Khit
// Modified for Doimus: A port of go2rtc's pkg/tuya/mqtt.go, re-expressed in JavaScript for the Doimus camera plugin.
//
// Full attribution and the upstream licence text: see NOTICE.


const crypto = require("crypto");
const zlib = require("zlib");
const { redactUrl } = require("../shared/plugin-utils");

const WEBRTC_PROTOCOL = 302;
const RESOLUTION_PROTOCOL = 312;

// Battery cameras boot 30-90s after the wake and connect to the IPC broker
// long after the first offer was published. Re-publish the offer until the
// camera answers (go2rtc sends once; we retry because the camera wakes late).
const OFFER_RETRY_MS = 5000;
const OFFER_RETRY_TRIES = 20;

/**
 * Tuya WebRTC signaling client — KISS port of go2rtc's pkg/tuya/mqtt.go.
 *
 * Flow (per Smart Life app + go2rtc):
 *  1. start(deviceId, localKey):
 *     - GET  /v1.0/users/{uid}/devices/{id}/webrtc-configs  → auth, moto_id,
 *       ICE servers, skill, optional local_key
 *     - POST /v2.0/open-iot-hub/access/config               → IPC MQTT broker
 *     - connect MQTT, subscribe to source_topic.ipc, send CRC32 wake
 *  2. mobile app sends `offer` → publish offer (QoS 1) to sink_topic.ipc
 *  3. camera answers on source topic → emit "answer" to the mobile app
 *
 * Events emitted: "config", "answer", "candidate", "disconnect", "error".
 */

// go2rtc uses a 6-character session id for protocol 2.2 and gets answers from
// Tuya cameras; the camera echoes this value back, so match it exactly.
function newSessionId() {
  return crypto.randomBytes(4).toString("base64url").slice(0, 6);
}

/**
 * Reduce a browser offer to the single video codec these cameras accept.
 *
 * Apple's WebRTC offers two H264 payloads plus RTX; go2rtc (whose offers the
 * cameras answer) offers one codec and no retransmission stream. Keep the first
 * video payload of the m-line and drop every line describing the others,
 * including the RTX ssrc-group.
 */
function normalizeOfferSdp(sdp) {
  const lines = sdp.split(/\r\n/);
  const videoIdx = lines.findIndex((l) => l.startsWith("m=video "));
  if (videoIdx === -1) return sdp;

  const parts = lines[videoIdx].split(" ");
  const pts = parts.slice(3);
  // Prefer Constrained Baseline (profile-level-id 42xxxx): a small camera is far
  // likelier to decode that than the High-profile payload the app lists first.
  const baseline = pts.find((pt) =>
    new RegExp(`^a=fmtp:${pt} .*profile-level-id=42`, "m").test(sdp),
  );
  const keep = baseline || pts[0];
  const dropped = new Set(pts.filter((p) => p !== keep));

  const out = [];
  lines.forEach((line, i) => {
    if (i === videoIdx) {
      out.push([...parts.slice(0, 3), keep].join(" "));
      return;
    }
    if (dropped.size > 0) {
      const pt = (line.match(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)/) || [])[1];
      if (pt && dropped.has(pt)) return;
      if (line.startsWith("a=rtcp-fb:*")) return;
      if (line.startsWith("a=ssrc-group:FID")) return;
    }
    out.push(line);
  });
  return out.join("\r\n");
}

class WebRTCSignaling {
  constructor(api, log) {
    this.api = api;
    this.log = log;
    this._listeners = {};
    this.deviceId = "";
    this.localKey = "";
    this.uid = "";
    this.motoId = "";
    this.auth = "";
    this.iceServers = [];
    this.sinkTopic = "";
    this.sourceTopic = "";
    this.from = "";
    this.sessionId = "";
    this.mqtt = null;
    this._answered = false;
    this._offerTimer = null;
    this._pendingOffer = null;
    this._lastOffer = null;
  }

  on(event, handler) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(handler);
  }

  _emit(event, data) {
    (this._listeners[event] || []).forEach((h) => {
      try {
        h(data);
      } catch (e) {
        this.log("error", `[WebRTC] handler error (${event}): ${e.message || e}`);
      }
    });
  }

  /**
   * Fetch configs, connect the IPC MQTT broker, send the CRC32 wake, and
   * emit "config" so the mobile app can create its offer.
   *
   * The OpenAPI flow (webrtc-configs → open-iot-hub IPC broker). The
   * old Smart Life app flow — app login → /api/jarvis broker — is
   * gone with the 72h app session it rode on: battery cameras never
   * answered WebRTC anyway (live view is relay_start over the hub
   * relay), so no caller is left that needed it.
   */
  async start(deviceId, localKey, options) {
    // Loaded on first use rather than at module load: the plugin is loaded in
    // every mode, and a deployment that never opens a WebRTC session should not
    // pull the mqtt client and its transitive tree into the process just for
    // being loaded. Resolved at the head of the connect path, before any await.
    const mqtt = require("mqtt");
    this.deviceId = deviceId;
    this.localKey = localKey || "";
    this.uid = this.api.tokenInfo && this.api.tokenInfo.uid;
    this.options = options || {};
    if (!this.uid && !this.options.username) {
      throw new Error("No UID available");
    }

    if (!this.uid) {
      throw new Error("No UID — Tuya token expired or account in use elsewhere");
    }

    // 1. WebRTC config (auth token, moto_id, ICE servers, skill).
    const wr = await this.api.get(
      `/v1.0/users/${this.uid}/devices/${deviceId}/webrtc-configs`,
    );
    if (!wr.success || !wr.result || !wr.result.supports_webrtc) {
      throw new Error("WebRTC not supported by this device");
    }
    const r = wr.result;
    this.motoId = r.moto_id || "";
    this.auth = r.auth || "";
    // The device's canonical local_key is preferred for the CRC32 wake; the
    // WebRTC config may also carry one (often absent on battery cameras).
    this.localKey = r.local_key || this.localKey;
    this.iceServers = this._normalizeIces(r.p2p_config && r.p2p_config.ices);

    // 2. IPC MQTT config (fresh link_id per connection).
    const mq = await this.api.post("/v2.0/open-iot-hub/access/config", {
      uid: this.uid,
      unique_id: crypto.randomUUID(),
      link_type: "mqtt",
      topics: "ipc",
    });
    if (!mq.success || !mq.result) {
      throw new Error(`IPC MQTT config failed (code=${mq.code} msg=${mq.msg})`);
    }
    const c = mq.result;
    this.sinkTopic = this._resolve(c.sink_topic && c.sink_topic.ipc);
    this.sourceTopic = this._resolve(c.source_topic && c.source_topic.ipc);
    // `from` = the string after /av/u/ (parts[3]) — Tuya docs + go2rtc.
    this.from =
      this.sourceTopic.split("/")[3] || this.sourceTopic.split("/").pop();

    // 3. Connect IPC MQTT.
    this.mqtt = mqtt.connect(c.url, {
      clientId: c.client_id,
      username: c.username,
      password: c.password,
      keepalive: 30,
      reconnectPeriod: 5000,
      connectTimeout: 10000,
    });
    this.mqtt.on("connect", () => this._onMqttConnect());
    this.mqtt.on("message", (topic, payload) => this._onMessage(payload));
    this.mqtt.on("error", (err) => this._emit("error", err));

    this.log(
      "info",
      `[WebRTC] OpenAPI IPC MQTT ${redactUrl(c.url)} moto=${this.motoId || "<empty>"} authLen=${(this.auth || "").length} localKey=${this.localKey ? "yes" : "no"} ice=${this.iceServers.length}`,
    );
    this._emit("config", {
      iceServers: this.iceServers,
      auth: this.auth,
      motoId: this.motoId,
      deviceId,
    });
  }

  _normalizeIces(ices) {
    // Normalise urls to arrays — the camera JSON.parses msg.token.
    const out = (ices || []).map((ice) => ({
      urls: Array.isArray(ice.urls) ? ice.urls : [ice.urls],
      ...(ice.username ? { username: ice.username } : {}),
      ...(ice.credential ? { credential: ice.credential } : {}),
    }));
    if (out.length === 0) out.push({ urls: ["stun:stun.l.google.com:19302"] });
    return out;
  }

  _resolve(topic) {
    if (!topic) return "";
    return topic
      .replace("{device_id}", this.deviceId)
      .replace("{dev_id}", this.deviceId)
      .replace("{moto_id}", this.motoId)
      .replace("{uid}", this.uid || "")
      .replace("moto_id", this.motoId);
  }

  _onMqttConnect() {
    this.log("info", "[WebRTC] IPC MQTT connected");
    if (this.sourceTopic) {
      this.mqtt.subscribe(this.sourceTopic, (err) => {
        if (err) this.log("warn", `[WebRTC] subscribe ${this.sourceTopic}: ${err.message}`);
        else this.log("info", `[WebRTC] Subscribed to: ${this.sourceTopic}`);
      });
    }
    // Also watch our own publish topic: some cameras answer there rather than on
    // the account's source topic, and a missed answer is indistinguishable from
    // a camera that ignored the offer.
    if (this.sinkTopic) {
      this.mqtt.subscribe(this.sinkTopic, (err) => {
        if (err) this.log("warn", `[WebRTC] subscribe ${this.sinkTopic}: ${err.message}`);
      });
    }
    // Battery camera wake — CRC32(local_key) → m/w/{devId} (QoS 1, go2rtc).
    this._sendWake();
    // Offer that arrived while we were still connecting.
    if (this._pendingOffer) {
      const o = this._pendingOffer;
      this._pendingOffer = null;
      this.sendOffer(o.sdp, o.streamType);
    }
  }

  _sendWake() {
    if (!this.localKey || !this.mqtt || !this.mqtt.connected) return;
    const crc = zlib.crc32(Buffer.from(this.localKey, "utf8"));
    const p = Buffer.alloc(4);
    p.writeUInt32BE(crc, 0);
    const topic = `m/w/${this.deviceId}`;
    this.mqtt.publish(topic, p, { qos: 1 }, (err) => {
      if (err) this.log("warn", `[WebRTC] wake publish to ${topic}: ${err.message || err}`);
    });
    this.log("info", `[WebRTC] Wake sent to ${topic} crc=${crc.toString(16)}`);
  }

  sendOffer(sdp, streamType = 1) {
    // Strip a=extmap lines to stay under Tuya's ~8KB MQTT payload limit, then
    // reduce video to the single codec the camera accepts.
    sdp = sdp.replace(/\r\na=extmap[^\r\n]*/g, "");
    sdp = normalizeOfferSdp(sdp);
    if (!this.mqtt || !this.mqtt.connected || !this.sinkTopic) {
      this._pendingOffer = { sdp, streamType };
      return;
    }
    this.sessionId = this.sessionId || newSessionId();
    this._answered = false;
    this._lastOffer = { sdp, streamType };
    this._publishOffer(sdp, streamType);
    this.log(
      "info",
      `[WebRTC] Offer published session=${this.sessionId} topic=${this.sinkTopic}`,
    );

    // Battery cameras boot 30-90s after waking, so keep re-offering until the
    // camera answers. Only the offer is retried: the wake went out once on
    // connect (go2rtc's order), and re-waking per tick appears to restart the
    // camera's stream session so it never settles to answer.
    clearInterval(this._offerTimer);
    let tries = 0;
    this._offerTimer = setInterval(() => {
      if (this._answered || ++tries >= OFFER_RETRY_TRIES) {
        clearInterval(this._offerTimer);
        return;
      }
      this.log("info", "[WebRTC] Re-sending offer (camera still booting)...");
      this._publishOffer(sdp, streamType);
    }, OFFER_RETRY_MS);
    // A best-effort retry loop must not hold the process open on its own.
    this._offerTimer.unref();
  }

  _publishOffer(sdp, streamType) {
    this._publish(
      "offer",
      {
        mode: "webrtc",
        sdp,
        stream_type: streamType,
        auth: this.auth,
        token: this.iceServers,
        // go2rtc always sends this: true only for the HEVC stream, which the
        // camera then carries over a data channel instead of RTP.
        datachannel_enable: /H265|HEVC/i.test(sdp),
      },
      WEBRTC_PROTOCOL,
    );
  }

  sendCandidate(candidate) {
    if (!this.sessionId) return;
    this._publish("candidate", { mode: "webrtc", candidate }, WEBRTC_PROTOCOL);
  }

  // Protocol 312 resolution command — sent after the answer when the camera
  // supports clarity switching (go2rtc does the same).
  sendResolution(resolution = 0) {
    if (!this.sessionId) return;
    // tuya-ipc-terminal: protocol 312 with {mode, cmdValue}.
    this._publish(
      "resolution",
      { mode: "webrtc", cmdValue: resolution },
      RESOLUTION_PROTOCOL,
    );
  }

  sendDisconnect() {
    if (this.sessionId) {
      this._publish("disconnect", { mode: "webrtc" }, WEBRTC_PROTOCOL);
    }
  }

  _publish(type, msg, protocol) {
    if (!this.mqtt || !this.mqtt.connected || !this.sinkTopic) return;
    const payload = JSON.stringify({
      protocol,
      pv: "2.2",
      // go2rtc sends Unix seconds here (tuya-ipc-terminal used milliseconds).
      t: Math.floor(Date.now() / 1000),
      data: {
        header: {
          type,
          from: this.from,
          to: this.deviceId,
          sessionid: this.sessionId,
          moto_id: this.motoId,
          tid: "",
        },
        msg,
      },
    });
    this.mqtt.publish(this.sinkTopic, payload, { qos: 1 }, (err) => {
      if (err) this.log("error", `[WebRTC] publish ${type} failed: ${err.message || err}`);
    });
  }

  _onMessage(payload) {
    let m;
    try {
      m = JSON.parse(payload.toString());
    } catch (_) {
      return;
    }
    // Accept both flat (go2rtc) and nested (protocol-as-string) envelopes.
    const data = (m.data && m.data.data) || m.data || m;
    const h = data.header;
    if (!h || !h.type) return;
    this.log("info", `[WebRTC] MQTT rx type=${h.type} session=${h.sessionid || ""}`);
    switch (h.type) {
      case "answer":
        this._answered = true;
        clearInterval(this._offerTimer);
        this._emit("answer", { sdp: data.msg && data.msg.sdp, sessionId: h.sessionid });
        break;
      case "candidate":
        // tuya-ipc-terminal: camera candidates start with "a=" and end with
        // "\r" — trim them so the browser WebRTC accepts them.
        this._emit("candidate", {
          candidate: (data.msg && data.msg.candidate || "")
            .replace(/^a=/, "")
            .replace(/\r$/, ""),
          sessionId: h.sessionid,
        });
        break;
      case "disconnect":
        this._emit("disconnect", { sessionId: h.sessionid });
        break;
    }
  }

  disconnect() {
    try {
      this.sendDisconnect();
    } catch (_) {}
    clearInterval(this._offerTimer);
    if (this.mqtt) {
      try {
        this.mqtt.end(true);
      } catch (_) {}
      this.mqtt = null;
    }
    this.sessionId = null;
  }
}

module.exports = WebRTCSignaling;
module.exports.normalizeOfferSdp = normalizeOfferSdp;
