"use strict";

// Tuya Device Sharing client.
//
// Why this exists: the app gateway's QR session died at
// exactly 72h with no refresh token and no refresh
// endpoint — measured twice. Device Sharing is a different
// gateway on a different host, and its QR yields an access token PLUS a refresh
// token, so one scan buys a credential that renews itself. That is the only
// known way out of the 3-day re-link — and it is why the app-gateway session
// is retired: this module is the transport the plugin now runs on.
//
// Status: proven in production — a battery peephole's DP 212
// {bucket, files} arrives on the topics `mqttConfig()` returns,
// and the token renews itself. This module is the transport the
// plugin's camera DP channel runs on: mint, poll, refresh, and
// fetch the MQTT config.

const crypto = require("crypto");
const { encryptGCM, decryptGCM } = require("../../local/protocol/ProtocolUtilities");
const { requestJson } = require("./http");

// HA's registered partner app key, public in homeassistant/components/tuya/const.py.
// The SDK takes client_id as a parameter precisely so a consumer can substitute
// its own; the `home-assistant` path segment below is NOT derived from it, so
// reuse is a naming choice rather than a requirement. A live probe on 2026-10-04
// returned an identical business error for this key, a bogus one, and another
// real app's — the mint endpoint does not validate it. Enforcement, if any, would
// be at poll/approval time and remains untested.
const DEFAULT_CLIENT_ID = "HA_3y9q4ak7g4ephrvke";
const DEFAULT_SCHEMA = "haauthorize";

// The QR handshake is pinned to this host in the SDK (`user.py:9`) and has no
// region variant.
//
// It is NOT the host for signed calls. The SDK sends every signed request to
// `end_point`, which the CALLER supplies (`customerapi.py:53` — `self.endpoint =
// end_point`; `manager.py:34` takes it as a constructor argument). It is not
// returned by the login response, so there is nothing to discover it from. Live
// 2026-10-05: `apigw.iotbing.com` answers the QR endpoints and 404s
// `/v1.0/m/life/ha/access/config` with `{"message":"Not Found"}` — a routing
// miss, not an auth failure, which is why it surfaced as "failed (undefined)".
const QR_HOST = "apigw.iotbing.com";
const DEFAULT_HOST = "openapi-eu.iotbing.com";

// `access_token` is time-limited; the refresh token is what we keep. Tuya's own
// docs: access_token 有时间限制，无次数限制；而 refresh_token 无时间限制
// ("access_token is time-limited but unlimited in uses; refresh_token has no time
// limit"). The 7200 default matches the SDK's own fallback when the response
// omits `expire_time` — seconds, not the 72h of System A.
const DEFAULT_EXPIRE_SECONDS = 7200;

// Refresh this far ahead of expiry, so a call never races the boundary.
const REFRESH_SKEW_MS = 60 * 1000;

// Visually unambiguous alphabet (no I/O/l/1/0) — matches `_random_nonce` in
// `customerapi.py`. The nonce is 12 ASCII characters, not 12 random bytes.
const NONCE_ALPHABET = "ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678";

// Header order is fixed by the server's signature check (`_restful_sign`), not
// cosmetic — reordering breaks every request.
const SIGNED_HEADERS = ["X-appKey", "X-requestId", "X-sid", "X-time", "X-token"];

// A poll that has not been scanned yet answers `success:false` with this code and
// no result. Verified live 2026-10-04. It is the ONLY code treated as "keep
// waiting" — a blanket "no result means pending" rule would also swallow a
// rejected usercode and turn a fixable error into a ten-minute silence.
const PENDING_SCAN_CODE = "E0020003";

function uuid4() {
  return crypto.randomUUID();
}

function randomNonce(length = 12) {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += NONCE_ALPHABET[Math.floor(Math.random() * NONCE_ALPHABET.length)];
  }
  return out;
}

/**
 * `hashKey = md5(rid + refresh_token)` — the SDK concatenates with no separator,
 * rid first (`customerapi.py:66-71`).
 */
function hashKeyFor(rid, refreshToken) {
  return crypto.createHash("md5").update(rid + (refreshToken || ""), "utf8").digest("hex");
}

/**
 * `secret = HMAC-SHA256(key=rid, msg=hashKey).hexdigest()[:16]`.
 *
 * The key/message roles are the opposite of what the older IoT-platform scheme
 * does, so this is easy to get backwards; the truncation is what yields an
 * AES-128 key. Verified against the SDK algorithm.
 */
function secretFor(rid, hashKey) {
  return crypto
    .createHmac("sha256", rid)
    .update(hashKey, "utf8")
    .digest("hex")
    .slice(0, 16);
}

/**
 * Encrypt for the wire.
 *
 * The subtle part is the key: it is the ASCII bytes of the 16-char hex string,
 * NOT hex-decoded bytes — so `Buffer.from(secret, "utf8")`, not `"hex"`
 * (`_aes_gcm_encrypt`). The nonce is 12 ASCII characters, not 12 random bytes.
 *
 * Wire shape: `base64(nonce) || base64(ciphertext || tag)`. The SDK writes that
 * as two independently base64'd blobs concatenated, which reads as if it
 * differed from base64ing the whole buffer — it does not. A 12-byte nonce is
 * exactly four whole 3-byte groups, so its base64 carries no padding and the two
 * encodings are byte-identical (asserted in test/signing.test.js, and checked
 * over 500 random cases). One buffer, one encode.
 */
function encryptPayload(raw, secret) {
  const nonce = Buffer.from(randomNonce(12), "utf8");
  const { ciphertext, authTag } = encryptGCM(
    Buffer.from(raw, "utf8"),
    Buffer.from(secret, "utf8"),
    nonce,
  );
  return Buffer.concat([nonce, ciphertext, authTag]).toString("base64");
}

/** Mirror of `encryptPayload`; a 12-byte nonce always base64-encodes to 16 chars. */
function decryptPayload(encoded, secret) {
  const nonceB64 = encoded.slice(0, 16);
  const bodyB64 = encoded.slice(16);
  const nonce = Buffer.from(nonceB64, "base64");
  const body = Buffer.from(bodyB64, "base64");
  const tag = body.slice(body.length - 16);
  const ciphertext = body.slice(0, body.length - 16);
  return decryptGCM(ciphertext, Buffer.from(secret, "utf8"), nonce, tag).toString("utf8");
}

/**
 * `X-sign = HMAC-SHA256(key=hashKey, msg=<headers||encdata>)`, full 64 hex chars.
 *
 * Note two distinct keys in one request: `hashKey` signs, `secret` encrypts.
 * Header values go in raw (no base64, no case folding), empty ones are skipped
 * entirely, and the encdata is appended with no delimiter (`_restful_sign`).
 */
function signatureFor(hashKey, queryEncData, bodyEncData, headers) {
  let signStr = "";
  for (const name of SIGNED_HEADERS) {
    const value = headers[name];
    if (value !== undefined && value !== null && value !== "") {
      signStr += `${name}=${value}||`;
    }
  }
  signStr = signStr.slice(0, -2);
  if (queryEncData) signStr += queryEncData;
  if (bodyEncData) signStr += bodyEncData;
  return crypto.createHmac("sha256", hashKey).update(signStr, "utf8").digest("hex");
}

/**
 * A stored Device Sharing credential.
 *
 * `expireAt` is absolute epoch ms so the refresh decision survives a restart —
 * the whole point is that the credential supervises itself, so "is it expired?"
 * must be answerable from disk without a network round-trip.
 *
 * An explicit `expireAt` is honoured whenever it is a finite number, INCLUDING
 * one in the past. Only a future value may override the relative `expire_time`.
 * The alternative — treating any past timestamp as absent — silently turns an
 * already-expired credential into a fresh 2h one on every load, which is exactly
 * the "never notice it died" failure this module exists to prevent.
 */
function normalizeTokenInfo(raw) {
  const info = raw || {};
  const now = Date.now();
  const seconds = Number(info.expire_time ?? info.expireTime);
  const explicit = Number(info.expireAt);
  const relative = Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_EXPIRE_SECONDS;
  return {
    access_token: info.access_token || info.accessToken || "",
    refresh_token: info.refresh_token || info.refreshToken || "",
    uid: info.uid || "",
    expireAt:
      Number.isFinite(explicit) && explicit > 0
        ? explicit
        : now + relative * 1000,
  };
}

class SharingClient {
  constructor(options = {}) {
    this.host = options.host || DEFAULT_HOST;
    this.clientId = options.clientId || DEFAULT_CLIENT_ID;
    this.schema = options.schema || DEFAULT_SCHEMA;
    this.userCode = options.userCode || "";
    this.tokenInfo = normalizeTokenInfo(options.tokenInfo);
    this.log = options.log || (() => {});
    // Re-entrancy guard. SDK PR #74: the reference implementation's boolean flag
    // does not stop *concurrent* callers, and sending the expired token as
    // `X-token` on the refresh call itself makes the gateway answer `sign
    // invalid`. Both turn into a re-auth loop, so both are closed here: one
    // in-flight refresh, and the refresh call omits `X-token`.
    this._refreshing = null;
  }

  get loggedIn() {
    return this.tokenInfo.access_token.length > 0;
  }

  /** True once the access token is inside the refresh skew window. */
  get needsRefresh() {
    if (!this.loggedIn) return false;
    return this.tokenInfo.expireAt - REFRESH_SKEW_MS <= Date.now();
  }

  _base(path, params, host) {
    const url = new URL(`https://${host || this.host}${path}`);
    for (const [k, v] of Object.entries(params || {})) {
      url.searchParams.set(k, v);
    }
    return url.toString();
  }

  /**
   * Mint a QR token. Unauthenticated — this is one of only two calls in the
   * whole SDK that carry no signature, which is what lets us probe it safely.
   *
   * `result` is an OBJECT carrying `qrcode`, not a bare string. Verified live
   * 2026-10-04: `{success, tid, t, result:{qrcode:"EU17…"}}`. Returning
   * `result` wholesale is what produced a literal "[object Object]" in the QR.
   */
  async createQrToken() {
    const url = this._base("/v1.0/m/life/home-assistant/qrcode/tokens", {
      clientid: this.clientId,
      usercode: this.userCode,
      schema: this.schema,
    }, QR_HOST);
    const res = await requestJson({
      url,
      method: "POST",
      headers: { Accept: "application/json", "X-Requested-With": "XMLHttpRequest" },
    });
    if (!res.ok || !res.body || !res.body.success || !res.body.result) {
      const code = res.body && (res.body.code || res.body.message);
      const err = new Error(`sharing qr token failed (${res.status}${code ? ` ${code}` : ""})`);
      err.code = code;
      err.status = res.status;
      throw err;
    }
    // Tolerate a bare string as well, so a future shape change cannot silently
    // produce a QR that reads "[object Object]".
    const qrcode = typeof res.body.result === "string" ? res.body.result : res.body.result.qrcode;
    if (!qrcode || typeof qrcode !== "string") {
      const err = new Error("sharing qr token response carried no qrcode string");
      err.code = "NO_QRCODE";
      throw err;
    }
    return qrcode;
  }

  /**
   * One poll of a pending QR. Returns a normalized token on approval, or null
   * while the user has not scanned yet.
   *
   * "Not yet" is `success:false` with code `E0020003` and no `result` — verified
   * live 2026-10-04 — so a pending scan is a normal return, not an error. Any
   * other failure code does throw, because a rejected usercode should not look
   * like "keep waiting for ten minutes".
   */
  async pollQrToken(token) {
    const url = this._base(`/v1.0/m/life/home-assistant/qrcode/tokens/${encodeURIComponent(token)}`, {
      clientid: this.clientId,
      usercode: this.userCode,
    }, QR_HOST);
    const res = await requestJson({
      url,
      method: "GET",
      headers: { Accept: "application/json", "X-Requested-With": "XMLHttpRequest" },
    });
    if (!res.ok || !res.body) {
      throw new Error(`sharing qr poll failed (${res.status})`);
    }
    if (!res.body.success) {
      // Only this code means "not scanned yet". Anything else — a rejected
      // usercode, a revoked authorization — must surface now rather than as ten
      // silent minutes of waiting, so the matching is exact rather than a
      // catch-all on a missing `result`.
      if (res.body.code === PENDING_SCAN_CODE) return null;
      const err = new Error(`sharing qr poll rejected (${res.body.code}: ${res.body.msg || ""})`);
      err.code = res.body.code;
      throw err;
    }
    const result = res.body.result || {};
    const access = result.accessToken || result.access_token;
    if (!access) return null;
    this.tokenInfo = normalizeTokenInfo({
      access_token: access,
      refresh_token: result.refreshToken || result.refresh_token,
      uid: result.uid,
      expire_time: result.expireTime || result.expire_time,
      expireAt: res.body.t ? Number(res.body.t) + Number(result.expireTime || 7200) * 1000 : 0,
    });
    return this.tokenInfo;
  }

  /** One signed call. `skipAuth` omits `X-token`, which refresh requires. */
  async request(method, path, { params = null, body = null, skipRefresh = false, skipAuth = false, skipSignRetry = false } = {}) {
    if (!this.loggedIn) throw new Error("sharing client is not linked");

    if (!skipRefresh && this.needsRefresh) {
      await this.refreshAccessToken();
    }

    const rid = uuid4();
    const hashKey = hashKeyFor(rid, this.tokenInfo.refresh_token);
    const secret = secretFor(rid, hashKey);

    const queryEncData = params ? encryptPayload(JSON.stringify(params), secret) : "";
    const bodyEncData = body ? encryptPayload(JSON.stringify(body), secret) : "";

    const headers = {
      "X-appKey": this.clientId,
      "X-requestId": rid,
      "X-sid": "",
      "X-time": String(Date.now()),
    };
    if (!skipAuth && this.tokenInfo.access_token) {
      headers["X-token"] = this.tokenInfo.access_token;
    }
    headers["X-sign"] = signatureFor(hashKey, queryEncData, bodyEncData, headers);

    let url = this._base(path);
    if (params) url += `?encdata=${encodeURIComponent(queryEncData)}`;

    const res = await requestJson({
      url,
      method,
      headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
      // The payload travels ENCRYPTED inside an `encdata` envelope — the same
      // shape as the query string. Sending the plaintext body produced
      // `code=-9999999 "sign invalid"` on every signed call: the signature
      // covered the ciphertext the server never received, so it could not match
      // (`customerapi.py:81-84`).
      body: body ? { encdata: bodyEncData } : null,
    });

    const parsed = res.body ? { ...res.body } : {};
    // `result` arrives encrypted with this request's secret; an empty result is
    // left alone (SDK 0.2.13 added the same guard).
    if (parsed && parsed.result && typeof parsed.result === "string") {
      try {
        parsed.result = JSON.parse(decryptPayload(parsed.result, secret));
      } catch (_) {
        parsed.result = decryptPayload(parsed.result, secret);
      }
    }

    // A rejected signature means the credential drifted, not that the request was
    // malformed. One forced refresh + retry; anything further is the user's cue
    // to re-link, and looping here is how the SDK ends up re-authing hourly.
    if (!skipSignRetry && parsed && parsed.success === false && this._isSignInvalid(parsed)) {
      this.log("warn", "sharing gateway rejected the signature — refreshing the token once");
      const refreshed = await this.refreshAccessToken(true);
      if (refreshed) {
        return this.request(method, path, { params, body, skipRefresh: true, skipSignRetry: true });
      }
    }
    return parsed;
  }

  _isSignInvalid(res) {
    return String(res.code) === "-9999999" || /sign\s*invalid/i.test(String(res.msg || ""));
  }

  /**
   * Exchange the refresh token for a new pair. Concurrent callers share one
   * in-flight attempt; `force` bypasses the not-yet-expired check.
   *
   * Returns true when a new access token was obtained. A `success:false` body is
   * a real answer (the refresh token is dead) and must NOT be swallowed the way
   * SDK issue #75's handler does — a caller that cannot tell "refresh failed"
   * from "refreshed fine" cannot raise the warning that would save the user a
   * silent outage.
   */
  async refreshAccessToken(force = false) {
    if (!this.loggedIn) return false;
    if (!force && !this.needsRefresh) return false;
    if (this._refreshing) return this._refreshing;

    this._refreshing = (async () => {
      try {
        const res = await this.request("GET", `/v1.0/m/token/${this.tokenInfo.refresh_token}`, {
          skipRefresh: true,
          skipAuth: true,
          skipSignRetry: true,
        });
        if (!res || !res.success) {
          this.log("warn", `sharing token refresh rejected (${res && (res.code || res.msg)}) — a re-link is needed`);
          return false;
        }
        const result = res.result || {};
        this.tokenInfo = normalizeTokenInfo({
          access_token: result.accessToken || result.access_token,
          refresh_token: result.refreshToken || result.refresh_token || this.tokenInfo.refresh_token,
          uid: result.uid || this.tokenInfo.uid,
          expire_time: result.expireTime || result.expire_time,
          expireAt: res.t ? Number(res.t) + Number(result.expireTime || DEFAULT_EXPIRE_SECONDS) * 1000 : 0,
        });
        this.log("info", "sharing access token refreshed");
        return true;
      } catch (e) {
        this.log("warn", `sharing token refresh failed: ${e.message}`);
        return false;
      } finally {
        this._refreshing = null;
      }
    })();

    return this._refreshing;
  }

  /**
   * MQTT broker credentials and topic templates.
   *
   * `topic.devId.sub` / `topic.ownerId.sub` come from the server; the `/pen` vs
   * `/sta` suffix is appended client-side by the SDK depending on whether a
   * device's datapoints are all `supportLocal`. Neither has been observed on a
   * live `ksdjml` device — see the note at the top of this file.
   */
  async mqttConfig(linkId) {
    const res = await this.request("POST", "/v1.0/m/life/ha/access/config", {
      body: { linkId: linkId || `doimus-tuya-sharing.${uuid4()}` },
    });
    if (!res || !res.success || !res.result) {
      // The gateway's failure body does not always carry `code`/`msg` — a
      // rejected payload answers with something else entirely, and reporting
      // "(undefined)" hid the actual reason. Surface the whole body so a live
      // run can tell a bad linkId from a missing subscription.
      const detail =
        (res && (res.code || res.msg)) ||
        (res && res.message) ||
        JSON.stringify(res).slice(0, 300);
      throw new Error(`sharing mqtt config failed (${detail})`);
    }
    const result = res.result;
    const topic = result.topic || {};
    return {
      url: result.url,
      clientId: result.clientId,
      username: result.username,
      password: result.password,
      expireTime: result.expireTime || DEFAULT_EXPIRE_SECONDS,
      ownerTopic: topic.ownerId && topic.ownerId.sub,
      devTopic: topic.devId && topic.devId.sub,
      raw: result,
    };
  }
}

/** The topic a device's reports arrive on, matching `mq.py:subscribe_topic`. */
function deviceTopic(devTopic, deviceId, supportLocal = false) {
  if (!devTopic) return "";
  return devTopic.replace("{devId}", deviceId) + (supportLocal ? "/pen" : "/sta");
}

// Only what another module actually consumes. The primitives below are exported
// for their own unit tests, not for callers: `test/signing.test.js` pins the
// crypto details through them, and each has exactly one in-module caller, so
// adding a production importer later is a one-line change rather than a reason
// to widen the surface now.
module.exports = {
  SharingClient,
  deviceTopic,
  // Test-only surface — see above.
  normalizeTokenInfo,
  hashKeyFor,
  secretFor,
  signatureFor,
  encryptPayload,
  decryptPayload,
};