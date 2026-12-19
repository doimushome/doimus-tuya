"use strict";
// SPDX-License-Identifier: MIT
//
// Follows the protocol documented in go2rtc (MIT) — https://github.com/AlexxIT/go2rtc
// Copyright (c) 2022 Alexey Khit
// Modified for Doimus: The wake path follows go2rtc's approach to the renewable OpenAPI IPC broker.
//
// Full attribution and the upstream licence text: see NOTICE.


// Battery-camera wake over the OpenAPI IPC broker.
//
// The wake that actually reaches a sleeping battery camera is a
// CRC32(local_key) payload published QoS 1 to m/w/{deviceId} on the
// open-iot-hub IPC broker — go2rtc's approach, and the same publish
// WebRTCSignaling makes for the WebRTC flow. Its credential comes from
// POST /v2.0/open-iot-hub/access/config and rides the renewable OpenAPI
// project token, so it refreshes on its own and never needs a re-scan.
//
// The sharing broker (System B) carries the camera's datapoint feed but
// is not a wake path: its credentials authorize the cloud/device/...
// topics, and a wake published there is silently dropped. The 72h
// app-gateway session the relay used to wake with is likewise gone —
// this module replaces both.

const crypto = require("crypto");
const zlib = require("zlib");
const { redactUrl } = require("../shared/plugin-utils");

class OpenApiWake {
  constructor(api, log) {
    this.api = api;
    this.log = log;
    this.mqtt = null;
    this._connected = false;
    this._pending = [];
    this.localKey = "";
    this.motoId = "";
    this.auth = "";
    this.iceServers = [];
    this.sinkTopic = "";
    this.sourceTopic = "";
    this.sessionId = "";
  }

  // go2rtc-aligned warmup: webrtc-configs FIRST (canonical localKey, moto_id,
  // auth, ICE), then open-iot-hub IPC config, then connect + subscribe the
  // source topic like go2rtc's onConnect, then the CRC32 wake. The local key
  // the home list carries can go stale while webrtc-configs carries the
  // canonical one — go2rtc prefers it, so this path does too.
  async warmup(deviceId, fallbackKey) {
    this.deviceId = deviceId;
    // A fresh signaling session means a fresh SDP/session id.
    this.sessionId = "";
    this._probeSdp = "";
    const uid = this.api.tokenInfo && this.api.tokenInfo.uid;
    if (!uid) {
      throw new Error("No UID — Tuya token expired or account in use elsewhere");
    }
    const wr = await this.api.get(
      `/v1.0/users/${uid}/devices/${deviceId}/webrtc-configs`,
    );
    if (wr.success && wr.result) {
      const cfgKey = wr.result.local_key || "";
      this.localKey = cfgKey || fallbackKey || "";
      this.motoId = wr.result.moto_id || "";
      this.auth = wr.result.auth || "";
      const ices = (wr.result.p2p_config && wr.result.p2p_config.ices) || [];
      this.iceServers = ices.map((ice) => ({
        urls: Array.isArray(ice.urls) ? ice.urls : [ice.urls],
        ...(ice.username ? { username: ice.username } : {}),
        ...(ice.credential ? { credential: ice.credential } : {}),
      }));
      this.log(
        "info",
        `[Wake] webrtc-configs supports=${!!wr.result.supports_webrtc} hasKey=${!!cfgKey} moto=${this.motoId || "<empty>"} ice=${ices.length}`,
      );
    } else {
      this.localKey = fallbackKey || "";
    }
    if (!this.localKey) {
      throw new Error(`No local key for warmup of ${deviceId}`);
    }

    await this.connect(uid);

    // Subscribe the source topic like go2rtc's onConnect, so answers and
    // low-power edges on this same session are visible — not only the
    // Device Sharing channel.
    if (this.sourceTopic && this.mqtt) {
      await new Promise((resolve) => {
        this.mqtt.subscribe(this.sourceTopic, { qos: 1 }, (err) => {
          if (err) this.log("warn", `[Wake] subscribe ${this.sourceTopic}: ${err.message || err}`);
          else this.log("info", `[Wake] subscribed ${this.sourceTopic}`);
          resolve();
        });
      });
      // Answers and low-power edges arrive here. Log every rx plainly: an
      // answer proves the camera engaged the session, which is the whole
      // question the warmup probe exists to settle.
      this.mqtt.on("message", (topic, payload) => {
        if (topic !== this.sourceTopic) return;
        let summary = payload.toString().slice(0, 300);
        try {
          const m = JSON.parse(payload.toString());
          const data = (m.data && m.data.data) || m.data || m;
          const h = data.header || {};
          summary = `type=${h.type || "?"} session=${h.sessionid || ""} proto=${m.protocol || "?"}`;
        } catch (_) {
          /* raw slice stands */
        }
        this.log("info", `[Wake] rx on source topic: ${summary}`);
      });
    }
    this.sendWake(deviceId, this.localKey);
    return { motoId: this.motoId, ice: this.iceServers.length };
  }

  // go2rtc's second half: publish a WebRTC offer to the sink topic on the
  // same session, right after the wake. A lone m/w publish the camera never
  // answers may be a session the camera never engages — the offer is what
  // turns "someone pinged me" into "someone wants video". Minimal static
  // H264 SDP (single codec, sendonly); the camera's answer — not a completed
  // handshake — is the proof of life. Returns the session id used.
  sendProbeOffer(streamType = 1) {
    if (!this.mqtt || !this.mqtt.connected || !this.sinkTopic) {
      throw new Error("no connected wake session to offer on");
    }
    this.sessionId =
      this.sessionId ||
      crypto.randomBytes(4).toString("base64url").slice(0, 6);
    // One SDP per signaling session — a re-offer must be byte-identical to
    // the first (fresh ice credentials would restart the negotiation on
    // every 5s tick and the camera would never settle).
    if (!this._probeSdp) {
      const ufrag = crypto.randomBytes(4).toString("hex");
      const pwd = crypto.randomBytes(12).toString("hex");
      const fp = crypto
        .createHash("sha256")
        .update(ufrag)
        .digest("hex")
        .replace(/(..)/g, "$1:")
        .slice(0, -1)
        .toUpperCase();
      this._probeSdp = [
      "v=0",
      "o=- 0 0 IN IP4 127.0.0.1",
      "s=-",
      "t=0 0",
      "m=video 9 UDP/TLS/RTP/SAVPF 96",
      "c=IN IP4 0.0.0.0",
      "a=rtcp:9 IN IP4 0.0.0.0",
      `a=ice-ufrag:${ufrag}`,
      `a=ice-pwd:${pwd}`,
      `a=fingerprint:sha-256 ${fp}`,
      "a=setup:actpass",
      "a=mid:0",
      "a=sendonly",
      "a=rtpmap:96 H264/90000",
      "a=fmtp:96 profile-level-id=42e01f;packetization-mode=1",
      "",
    ].join("\r\n");
    }
    const sdp = this._probeSdp;
    const payload = JSON.stringify({
      protocol: 302,
      pv: "2.2",
      t: Math.floor(Date.now() / 1000),
      data: {
        header: {
          type: "offer",
          from: this.from,
          to: this.deviceId,
          sessionid: this.sessionId,
          moto_id: this.motoId,
          tid: "",
        },
        msg: {
          mode: "webrtc",
          sdp,
          stream_type: streamType,
          auth: this.auth,
          token: this.iceServers,
          datachannel_enable: false,
        },
      },
    });
    this.mqtt.publish(this.sinkTopic, payload, { qos: 1 }, (err) => {
      if (err) this.log("warn", `[Wake] offer publish failed: ${err.message || err}`);
    });
    this.log("info", `[Wake] probe offer published session=${this.sessionId} topic=${this.sinkTopic}`);
    return this.sessionId;
  }

  // Connect the IPC broker. Resolves once connected; the connection is
  // kept for repeated wakes and released by end(). mqtt is required
  // here rather than at module load (same lazy-load discipline as
  // WebRTCSignaling) so the plugin never pulls the client tree in
  // just by being loaded.
  async connect(uid) {
    // A shared instance may already hold a client that is still connecting.
    // Wait for it rather than minting a second session — two moto ids make
    // the older session's wakes silent.
    if (this.mqtt) {
      if (this._connected) return;
      await new Promise((resolve, reject) => {
        const onConnect = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          this.mqtt.removeListener("connect", onConnect);
          reject(new Error("IPC MQTT connect timeout"));
        }, 12000);
        this.mqtt.once("connect", onConnect);
      });
      return;
    }
    const mqtt = require("mqtt");
    const c = await this.api.post("/v2.0/open-iot-hub/access/config", {
      uid: uid || (this.api.tokenInfo && this.api.tokenInfo.uid),
      unique_id: crypto.randomUUID(),
      link_type: "mqtt",
      topics: "ipc",
    });
    if (!c.success || !c.result) {
      throw new Error(`IPC MQTT config failed (code=${c.code} msg=${c.msg})`);
    }
    const r = c.result;
    // Resolve sink/source IPC topics like go2rtc/WebRTCSignaling: the
    // templates carry {device_id}/{moto_id}/{uid} placeholders.
    const resolveTopic = (t) =>
      String(t || "")
        .replace("{device_id}", this.deviceId || "")
        .replace("{dev_id}", this.deviceId || "")
        .replace("{moto_id}", this.motoId || "")
        .replace("{uid}", uid || "")
        .replace("moto_id", this.motoId || "");
    this.sinkTopic = resolveTopic(r.sink_topic && r.sink_topic.ipc);
    this.sourceTopic = resolveTopic(r.source_topic && r.source_topic.ipc);
    // `from` = the string after /av/u/ (parts[3]) — Tuya docs + go2rtc.
    this.from =
      this.sourceTopic.split("/")[3] || this.sourceTopic.split("/").pop();
    // Verbose bind proof: the broker URL host and the credential's client id
    // are what tie this session to the account. The uid actually sent is
    // logged too (redacted to a prefix) — a wake that connects but never
    // wakes is indistinguishable from a wrong-uid bind without it.
    try {
      const usedUid = uid || (this.api.tokenInfo && this.api.tokenInfo.uid) || "";
      this.log(
        "info",
        `[Wake] IPC config uid=${usedUid} clientId=${r.client_id || "?"} url=${redactUrl(r.url)}`,
      );
    } catch (_) {
      /* logging must never break the wake */
    }
    this.mqtt = mqtt.connect(r.url, {
      clientId: r.client_id,
      username: r.username,
      password: r.password,
      keepalive: 30,
      reconnectPeriod: 5000,
      connectTimeout: 10000,
    });
    this.mqtt.on("connect", () => {
      this._connected = true;
      this.log("info", `[Wake] IPC MQTT connected ${redactUrl(r.url)}`);
      const queued = this._pending;
      this._pending = [];
      queued.forEach((fn) => fn());
    });
    this.mqtt.on("close", () => {
      this._connected = false;
    });
    this.mqtt.on("error", (err) => {
      this.log("warn", `[Wake] IPC MQTT: ${err.message || err}`);
    });
  }

  // CRC32(local_key) → m/w/{deviceId}, QoS 1 — the same wake
  // WebRTCSignaling sends. Queued while the broker is still connecting
  // so a keep-awake tick that fires mid-connect is not lost. Capped so
  // a broker that never connects cannot grow the queue forever —
  // bind failure is logged loudly in connect(), and only the most
  // recent batch would matter anyway.
  sendWake(deviceId, localKey) {
    const publish = () => {
      if (!this.mqtt || !this.mqtt.connected) {
        if (this._pending.length < 20) this._pending.push(publish);
        return;
      }
    const crc = zlib.crc32(Buffer.from(localKey || "", "utf8"));
      const payload = Buffer.alloc(4);
      payload.writeUInt32BE(crc, 0);
      const topic = `m/w/${deviceId}`;
      this.mqtt.publish(topic, payload, { qos: 1 }, (err) => {
        if (err) this.log("warn", `[Wake] publish ${topic}: ${err.message || err}`);
      });
      this.log("info", `[Wake] sent to ${topic} crc=${crc.toString(16)}`);
    };
    publish();
  }

  end() {
    if (!this.mqtt) return;
    try {
      this.mqtt.end(true);
    } catch (_) {
      /* already closed */
    }
    this.mqtt = null;
    this._connected = false;
    this._pending = [];
  }
}

module.exports = { OpenApiWake };
