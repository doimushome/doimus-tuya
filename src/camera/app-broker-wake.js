"use strict";
// SPDX-License-Identifier: MIT
//
// Wake a sleeping battery camera on the Smart Life APP MQTT broker — the
// transport Tuya's own app uses, ported from tuya-ipc-p2p-sdk (MIT).
//
// The OpenAPI open-iot-hub and Device Sharing brokers accept our CRC publish
// but the camera does not wake for it. On the app broker (m1-<region>.lifeaiot.com)
// the same CRC32(local_key) → m/w/{deviceId} packet wakes it within seconds,
// confirmed by a DP 149 wireless_awake edge on the Device Sharing channel.

const crypto = require("crypto");

const APP_VERSION = "7.10.3";
const SDK_VERSION = "5.2.0";
const LANGUAGE = "en_US";
const CLIENT_ID = "ekmnwp9f5pnh3trdtpgy";
const CH_KEY = "ec9709a4";
const PARTNER_IDENTITY = "p1000018";
const CLIENT_ID_SALT = "sdkfasodifca";
const DEVICE_FINGERPRINT = "a".repeat(44);
const CERT_SHA256 =
  "0F:C3:61:99:9C:C0:C3:5B:A8:AC:A5:7D:AA:55:93:A2" +
  ":0C:F5:57:27:70:2E:A8:5A:D7:B3:22:89:49:F8:88:FE";
const COMPOSITE_KEY =
  `com.tuya.smartlife_${CERT_SHA256}_jfg5rs5kkmrj5mxahugvucrsvw43t48x` +
  `_r3me7ghmxjevrvnpemwmhw3fxtacphyg`;
const TTID = `sdk_international@${CLIENT_ID}`;
const SIGN_WHITELIST = new Set([
  "a", "v", "lat", "lon", "lang", "deviceId", "appVersion", "ttid", "isH5",
  "h5Token", "os", "clientId", "postData", "time", "requestId", "et", "n4h5",
  "sid", "chKey", "sp",
]);

const md5 = (v) => crypto.createHash("md5").update(v).digest("hex");
const hmacHex = (key, msg) => crypto.createHmac("sha256", key).update(msg).digest("hex");
const u32 = () => crypto.randomUUID();

function aesGcm(key, mode) {
  const bits = Buffer.byteLength(key, "utf8") * 8;
  return crypto.createCipheriv(`aes-${bits}-gcm`, Buffer.from(key, "utf8"), mode);
}

function encryptBody(key, body) {
  const nonce = crypto.randomBytes(12);
  const cipher = aesGcm(key, nonce);
  const sealed = Buffer.concat([cipher.update(Buffer.from(body, "utf8")), cipher.final()]);
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString("base64");
}

function aesGcmDecipher(key, nonce) {
  const bits = Buffer.byteLength(key, "utf8") * 8;
  return crypto.createDecipheriv(`aes-${bits}-gcm`, Buffer.from(key, "utf8"), nonce);
}

function decryptBody(key, encoded) {
  const raw = Buffer.from(encoded, "base64");
  const decipher = aesGcmDecipher(key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([
    decipher.update(raw.subarray(12, raw.length - 16)),
    decipher.final(),
  ]).toString("utf8");
}

function swapMd5(value) {
  return value.slice(8, 16) + value.slice(0, 8) + value.slice(24, 32) + value.slice(16, 24);
}

function buildParams(api, version, requestId, encrypted, session, extra) {
  const params = {
    a: api, v: version, clientId: CLIENT_ID, time: String(Math.floor(Date.now() / 1000)),
    requestId, lang: LANGUAGE, deviceId: DEVICE_FINGERPRINT, appVersion: APP_VERSION,
    ttid: TTID, os: "Android", sdkVersion: SDK_VERSION, chKey: CH_KEY, et: "3",
    postData: encrypted,
  };
  if (session) params.sid = session.sid;
  if (extra) Object.assign(params, extra);
  const signed = { ...params, postData: swapMd5(md5(encrypted)) };
  const signString = Object.keys(signed)
    .filter((k) => signed[k] && SIGN_WHITELIST.has(k))
    .sort()
    .map((k) => `${k}=${signed[k]}`)
    .join("||");
  params.sign = hmacHex(COMPOSITE_KEY, signString);
  return params;
}

// A login costs a gateway round-trip and the gateway rate-limits repeated
// logins (we hit a five-minute lockout while debugging). The session belongs
// to the account, not to one viewer, so it is cached for as long as the
// plugin process lives; only the MQTT connection is torn down on stop.
const sessionCache = new Map();

class AppBrokerWake {
  constructor(options, log) {
    this.options = options || {};
    this.log = log || (() => {});
    const cached = sessionCache.get(this.cacheKey());
    this.session = cached ? cached.session : null;
    this.mqtt = null;
    this.region = cached ? cached.region : this.regionFor(this.options.countryCode, this.options.appCountryCode);
  }

  cacheKey() {
    const { username, countryCode } = this.options;
    return `${String(countryCode || "")}:${md5(String(username || ""))}`;
  }

  get url() {
    return `https://a1-${this.region}.lifeaiot.com/api.json`;
  }

  async call(api, version, post, useSession, extra) {
    const requestId = u32();
    const key = useSession
      ? hmacHex(requestId, `${COMPOSITE_KEY}_${this.session.ecode}`).slice(0, 16)
      : hmacHex(requestId, COMPOSITE_KEY).slice(0, 16);
    const encrypted = encryptBody(key, JSON.stringify(post));
    const params = buildParams(api, version, requestId, encrypted, this.session, extra);
    const res = await fetch(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": `TY/${APP_VERSION}` },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(20000),
    });
    const raw = await res.text();
    let envelope;
    try { envelope = JSON.parse(raw); } catch (_) {
      throw new Error(`app gateway ${api}: non-JSON response`);
    }
    if (typeof envelope.result === "string" && envelope.result) {
      envelope = { ...envelope, ...JSON.parse(decryptBody(key, envelope.result)) };
    }
    if (envelope.errorCode || envelope.success === false) {
      throw new Error(`app gateway ${api}: ${envelope.errorCode || "rejected"} ${envelope.errorMsg || ""}`);
    }
    if (envelope.result === undefined || envelope.result === null) {
      throw new Error(`app gateway ${api}: empty result`);
    }
    return envelope.result;
  }

  // Dial-code → gateway region. The account's region is a fixed property;
  // trying other regions makes tokens/sessions from different brokers race.
  regionFor(countryCode, appCountryCode) {
    if (typeof appCountryCode === "string" && /^[a-z]{2}$/i.test(appCountryCode)) {
      return appCountryCode.toLowerCase();
    }
    const code = Number(countryCode);
    if ([1, 1242, 1246, 1264, 1284, 1340, 1441, 1809, 35818].includes(code)) return "us";
    if (code === 86) return "cn";
    if (code === 91) return "in";
    return "eu";
  }

  async login() {
    if (this.session) return this.session;
    if (this._loginPromise) return this._loginPromise;
    this._loginPromise = this._login().finally(() => { this._loginPromise = null; });
    return this._loginPromise;
  }

  async _login() {
    const { username, password, countryCode, appCountryCode } = this.options;
    if (!username || !password) throw new Error("Smart Life app credentials are not configured");
    this.region = this.regionFor(countryCode, appCountryCode);
    let lastError;
    // Retry the SAME region with bounded backoff — rate limits clear quickly,
    // and switching regions changes the broker the wake is published to.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const token = await this.call("smartlife.m.user.username.token.get", "2.0", {
          countryCode: String(countryCode), username, isUid: false,
        }, false);
        const md5pw = md5(password);
        const bigintToB64url = (v) => {
          const hex = BigInt(v).toString(16);
          return Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex").toString("base64url");
        };
        const pub = crypto.createPublicKey({
          key: { kty: "RSA", n: bigintToB64url(token.publicKey), e: bigintToB64url(token.exponent) },
          format: "jwk",
        });
        const passwd = crypto.publicEncrypt(
          { key: pub, padding: crypto.constants.RSA_PKCS1_PADDING },
          Buffer.from(md5pw, "utf8"),
        ).toString("hex");
        const account = await this.call("smartlife.m.user.email.password.login", "3.0", {
          countryCode: String(countryCode), email: username, ifencrypt: 1,
          options: '{"group": 1}', passwd, token: token.token,
        }, false);
        this.session = { sid: account.sid, ecode: account.ecode, uid: account.uid };
        sessionCache.set(this.cacheKey(), { session: this.session, region: this.region });
        this.log("info", `[AppWake] logged in uid=${String(account.uid).slice(0, 8)}… region=${this.region}`);
        return this.session;
      } catch (e) {
        lastError = e;
        this.log("info", `[AppWake] login ${this.region} attempt ${attempt} failed: ${e.message || e}`);
        if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
    throw lastError || new Error("Smart Life app login failed");
  }

  identity() {
    const s = this.session;
    if (!s) throw new Error("not logged in");
    const host = `m1-${this.region}.lifeaiot.com`;
    return {
      host,
      port: 8883,
      clientId: `com.tuya.smartlife_mb_${DEVICE_FINGERPRINT}_${md5(s.uid + CLIENT_ID_SALT)}_DEFAULT`,
      username: `${PARTNER_IDENTITY}_v1_${CLIENT_ID}_${CH_KEY}_mb_${s.sid}${md5(md5(CLIENT_ID) + s.ecode).slice(16, 32)}`,
      password: md5(md5(COMPOSITE_KEY) + s.ecode).slice(8, 24),
    };
  }

  // Connect to the app broker and publish the CRC wake. Keeps the connection
  // open for repeat wakes while a viewer is attached; end() releases it.
  async wake(deviceId, localKey, { repeats = 3, intervalMs = 3000 } = {}) {
    if (this._wakePromise) return this._wakePromise;
    this._wakePromise = this._wake(deviceId, localKey, repeats, intervalMs)
      .finally(() => { this._wakePromise = null; });
    return this._wakePromise;
  }

  async _wake(deviceId, localKey, repeats, intervalMs) {
    if (!this.session) await this.login();
    if (!this.mqtt) {
      const mqtt = require("mqtt");
      let id = this.identity();
      try {
        await this._connectBroker(mqtt, id);
      } catch (e) {
        // A cached session can expire while no viewer is attached — a broker
        // refusal means re-login once, not keep retrying the dead credentials.
        this.session = null;
        sessionCache.delete(this.cacheKey());
        await this.login();
        id = this.identity();
        await this._connectBroker(mqtt, id);
      }
      this.log("info", `[AppWake] app broker connected ${id.host}:${id.port}`);
    }
    const crc = require("zlib").crc32(Buffer.from(localKey || "", "utf8"));
    const payload = Buffer.alloc(4);
    payload.writeUInt32BE(crc, 0);
    for (let i = 0; i < repeats; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, intervalMs));
      await new Promise((resolve, reject) => {
        this.mqtt.publish(`m/w/${deviceId}`, payload, { qos: 1 }, (err) =>
          err ? reject(err) : resolve(),
        );
      });
      this.log("info", `[AppWake] wake to m/w/${deviceId} crc=${crc.toString(16)}`);
    }
  }

  async _connectBroker(mqtt, id) {
    const client = mqtt.connect(`ssl://${id.host}:${id.port}`, {
      clientId: id.clientId,
      username: id.username,
      password: id.password,
      keepalive: 30,
      reconnectPeriod: 5000,
      connectTimeout: 15000,
      rejectUnauthorized: false,
    });
    this.mqtt = client;
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("app broker connect timeout")), 15000);
        client.once("connect", () => { clearTimeout(timer); resolve(); });
        client.once("error", (err) => { clearTimeout(timer); reject(err); });
      });
    } catch (e) {
      try { client.end(true); } catch (_) {}
      this.mqtt = null;
      throw e;
    }
  }

  end() {
    if (this.mqtt) {
      try { this.mqtt.end(true); } catch (_) {}
      this.mqtt = null;
    }
  }
}

module.exports = { AppBrokerWake };
