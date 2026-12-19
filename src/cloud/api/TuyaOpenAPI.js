// SPDX-License-Identifier: MIT
//
// Ported from homebridge-tuya-platform (MIT) — https://github.com/0x5e/homebridge-tuya-platform
// Copyright (c) 2014-2021 Tuya Inc.
// Modified for Doimus: The upstream's cloud API client was carried across from TypeScript to JavaScript and adapted to the Doimus plugin lifecycle.
//
// Full attribution and the upstream licence text: see NOTICE.

const crypto = require("crypto");
const { version: PLUGIN_VERSION } = require("../../../package.json");
const { PrefixLogger } = require("../../shared/Logger");
const { redactSecrets, redactUrl, retryWithBackoff } = require("../../shared/plugin-utils");

const Endpoints = {
  AMERICA: "https://openapi.tuyaus.com",
  AMERICA_EAST: "https://openapi-ueaz.tuyaus.com",
  CHINA: "https://openapi.tuyacn.com",
  EUROPE: "https://openapi.tuyaeu.com",
  EUROPE_WEST: "https://openapi-weaz.tuyaeu.com",
  INDIA: "https://openapi.tuyain.com",
};

const DEFAULT_ENDPOINTS = {
  [Endpoints.AMERICA]: [
    1, 51, 52, 54, 55, 56, 57, 58, 60, 62, 63, 64, 66, 81, 82, 84, 95, 239, 245,
    246, 500, 502, 591, 593, 594, 595, 597, 598, 670, 672, 674, 675, 677, 678,
    682, 683, 686, 690, 852, 853, 886, 970, 1721, 1787, 1809, 1829, 1849, 4779,
    5999, 35818,
  ],
  [Endpoints.CHINA]: [86],
  [Endpoints.EUROPE]: [
    7, 20, 27, 30, 31, 32, 33, 34, 36, 39, 40, 41, 43, 44, 45, 46, 47, 48, 49,
    61, 65, 90, 92, 93, 94, 212, 213, 216, 218, 220, 221, 222, 223, 224, 225,
    226, 227, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 240, 241,
    242, 243, 244, 248, 250, 251, 252, 253, 254, 255, 256, 257, 258, 260, 261,
    262, 263, 264, 265, 266, 267, 268, 269, 291, 297, 298, 299, 350, 351, 352,
    353, 354, 355, 356, 357, 358, 359, 370, 371, 372, 373, 374, 375, 376, 377,
    378, 379, 380, 381, 382, 385, 386, 387, 389, 420, 421, 423, 501, 503, 504,
    505, 506, 507, 508, 509, 590, 592, 596, 673, 676, 679, 680, 681, 685, 687,
    688, 689, 691, 692, 855, 856, 880, 960, 961, 962, 964, 965, 966, 967, 968,
    971, 972, 973, 974, 975, 976, 977, 992, 993, 994, 995, 996, 998, 1242, 1246,
    1264, 1268, 1284, 1340, 1345, 1441, 1473, 1649, 1664, 1670, 1671, 1684,
    1758, 1767, 1784, 1868, 1869, 1876,
  ],
  [Endpoints.INDIA]: [91],
};

const LOGIN_ERROR_MESSAGES = {
  1004: "Please make sure your endpoint, accessId, accessKey is right.",
  1106: "Please make sure your countryCode, username, password, appSchema is correct, and app account is linked with cloud project.",
  1114: "Please make sure your endpoint, accessId, accessKey is right.",
  2401: "Username or password is wrong.",
  2406: "Please make sure you selected the right data center where your app account located, and the app account is linked with cloud project.",
};

// Tuya Cloud allows a single active token per app account. Every full
// re-login mints a new token that invalidates any other session on the same
// account — including the official Tuya/Smart Life app. When the app and this
// plugin both hold sessions, they can ping-pong: plugin re-logs-in (kills the
// app's token), the app re-authenticates (kills the plugin's), and so on.
// Cooldown between full re-logins breaks that loop.
const RELOGIN_COOLDOWN_MS = 5 * 60 * 1000;

const API_NOT_SUBSCRIBED_ERROR = `
API not subscribed. Please go to "Tuya IoT Platform -> Cloud -> Development -> Project -> Service API",
and Authorize the following APIs before using:
- Authorization Token Management
- Device Status Notification
- IoT Core
- Industry Project Client Service (for "Custom" project)
`;

const API_ERROR_MESSAGES = {
  1010: "Token expired. Tuya Cloud doesn't support running multiple instances with same tuya account.",
  28841002:
    "API subscription expired. Please renew the API subscription at Tuya IoT Platform.",
  28841101: API_NOT_SUBSCRIBED_ERROR,
  28841105: API_NOT_SUBSCRIBED_ERROR,
};

class TuyaOpenAPI {
  constructor(
    endpoint,
    accessId,
    accessKey,
    log = console,
    lang = "en",
    debug = false,
  ) {
    this.endpoint = endpoint;
    this.accessId = accessId;
    this.accessKey = accessKey;
    this.lang = lang;
    this.debug = debug;
    this.tokenInfo = {
      access_token: "",
      refresh_token: "",
      uid: "",
      expire: 0,
    };
    this.log = new PrefixLogger(log, "TuyaOpenAPI", debug);
    // Optional handler for full re-login when token refresh fails.
    // Set via setReloginHandler(). Called with no arguments, must return
    // { success: true/false }.
    this._reloginHandler = null;
    // Optional handler for structured health/config warnings (e.g. missing
    // Service API subscriptions). Set via setWarningHandler(). Called with
    // (code, message). The plugin forwards this to the Doimus host so the
    // mobile app can surface an actionable banner.
    this._warningHandler = null;
    // Dedupe set so the same warning is reported at most once per session.
    this._reportedWarnings = new Set();
    // Per-device cache of the snapshot endpoint that last succeeded.
    // Avoids probing all 8 endpoint patterns on every 30s poll cycle.
    this._snapshotEndpointCache = new Map();
    this._snapshotEndpointCache.maxSize = 50;
    // Auth circuit breaker: once the server rejects our token (code 1010) AND
    // re-auth + re-login fail, the token is effectively dead (e.g. the same
    // Tuya account is logged in elsewhere). Flag it so callers stop hammering
    // the API until a fresh login succeeds.
    this._authHealthy = true;
    this._authBrokenReported = false;
    // Timestamp of the last full re-login attempt, used to rate-limit
    // re-logins during an account conflict (see RELOGIN_COOLDOWN_MS).
    this._lastReloginAt = 0;
  }

  setReloginHandler(handler) {
    this._reloginHandler = handler;
  }

  // Report a structured warning to the Doimus host, deduped per code so we
  // don't spam the host every time an unsubscribed API call is retried.
  reportWarning(code, message) {
    if (!this._warningHandler) return;
    if (this._reportedWarnings.has(code)) return;
    this._reportedWarnings.add(code);
    try {
      this._warningHandler(code, message);
    } catch (e) {
      this.log.warn(`Warning handler threw: ${e.message}`);
    }
  }

  // Set the callback invoked by reportWarning. Wire it to the Doimus api
  // (api.reportWarning) so warnings surface in the mobile app.
  setWarningHandler(handler) {
    this._warningHandler = handler;
  }

  static getDefaultEndpoint(countryCode) {
    for (const endpoint of Object.keys(DEFAULT_ENDPOINTS)) {
      if (DEFAULT_ENDPOINTS[endpoint].includes(countryCode)) {
        return endpoint;
      }
    }
    return Endpoints.AMERICA;
  }

  isLogin() {
    return this.tokenInfo.access_token.length > 0;
  }

  isTokenExpired() {
    return this.tokenInfo.expire - 60 * 1000 <= new Date().getTime();
  }

  // Whether the token is known-good. When the server has rejected the token and
  // re-auth/re-login failed (e.g. account used by another instance), this is
  // false and callers should avoid issuing more requests until a fresh login.
  isAuthHealthy() {
    return this._authHealthy;
  }

  _setAuthHealthy() {
    if (!this._authHealthy) {
      this.log.info("Auth restored after re-login.");
    }
    this._authHealthy = true;
    this._authBrokenReported = false;
  }

  _setAuthBroken() {
    this._authHealthy = false;
    if (!this._authBrokenReported) {
      this._authBrokenReported = true;
      this.reportWarning(
        "tuya_account_conflict",
        "Your Tuya account is signed in on another device or app, which " +
          "invalidates this connection. Sign out of Tuya/Smart Life on other " +
          "devices so the Doimus hub can keep control.",
      );
    }
  }

  isTokenManagementAPI(path) {
    return path != null && path.startsWith("/v1.0/token");
  }

  // Refresh the access_token if it is expired (or about to be).
  // Returns true when a working token is in place after the call (still valid,
  // refreshed, or recovered via full re-login), false when the token is dead
  // and no re-login recovered it. Callers use this to decide whether retrying
  // the original request is safe.
  async _refreshAccessTokenIfNeed(path) {
    if (!this.isLogin()) return false;
    if (!this.isTokenExpired()) return true;
    if (this.isTokenManagementAPI(path)) return true;
    this.log.debug("Refreshing access_token");
    const res = await this.get(`/v1.0/token/${this.tokenInfo.refresh_token}`);
    if (res.success === false) {
      this.log.error(
        "Refresh access_token failed. code = %s, msg = %s",
        res.code,
        res.msg,
      );
      return this._tryRelogin();
    }
    const { access_token, refresh_token, uid, expire_time } = res.result;
    this.tokenInfo = {
      access_token,
      refresh_token,
      uid,
      expire: expire_time * 1000 + new Date().getTime(),
    };
    this._setAuthHealthy();
    return true;
  }

  // Attempt a full re-login (username/password) after a failed token refresh.
  // Rate-limited so a competing session (e.g. the official Tuya app) can't
  // make the plugin mint a new token every few seconds — each re-login
  // invalidates the other session's token, causing an infinite ping-pong.
  async _tryRelogin() {
    if (!this._reloginHandler) {
      this._setAuthBroken();
      return false;
    }
    const now = Date.now();
    const sinceLast = now - this._lastReloginAt;
    if (this._lastReloginAt > 0 && sinceLast < RELOGIN_COOLDOWN_MS) {
      if (!this._authHealthy) {
        this.log.debug(
          `Skipping full re-login — last attempt ${Math.round(sinceLast / 1000)}s ago (cooldown ${Math.round(RELOGIN_COOLDOWN_MS / 1000)}s)`,
        );
      } else {
        this.log.warn(
          `Skipping full re-login — last attempt ${Math.round(sinceLast / 1000)}s ago (cooldown ${Math.round(RELOGIN_COOLDOWN_MS / 1000)}s); marking auth broken`,
        );
      }
      this._setAuthBroken();
      return false;
    }
    this.log.info("Attempting full re-login...");
    this._lastReloginAt = Date.now();
    try {
      const loginRes = await this._reloginHandler();
      if (loginRes && loginRes.success) {
        this.log.info("Re-login successful");
        this._setAuthHealthy();
        return true;
      }
      this.log.error("Re-login failed");
    } catch (loginErr) {
      this.log.error(`Re-login error: ${loginErr.message}`);
    }
    this._setAuthBroken();
    return false;
  }

  async getToken() {
    const res = await this.get("/v1.0/token", { grant_type: 1 });
    if (res.success) {
      const { access_token, refresh_token, uid, expire_time } = res.result;
      this.tokenInfo = {
        access_token,
        refresh_token,
        uid,
        expire: expire_time * 1000 + new Date().getTime(),
      };
    }
    return res;
  }

  async homeLogin(countryCode, username, password, appSchema) {
    if (this._isSaltedPassword(password)) {
      this.log.info("Login with md5 salted password.");
    } else {
      password = crypto.createHash("md5").update(password).digest("hex");
    }
    this.log.info(`Login to: ${this.endpoint}`);
    const previousTokenInfo = this.tokenInfo;
    this.tokenInfo = {
      access_token: "",
      refresh_token: "",
      uid: "",
      expire: 0,
    };
    const res = await this.post(
      "/v1.0/iot-01/associated-users/actions/authorized-login",
      {
        country_code: countryCode,
        username,
        password,
        schema: appSchema,
      },
    );
    if (res.success) {
      const { access_token, refresh_token, uid, expire_time, platform_url } =
        res.result;
      this.endpoint = platform_url || this.endpoint;
      this.tokenInfo = {
        access_token,
        refresh_token,
        uid,
        expire: expire_time * 1000 + new Date().getTime(),
      };
      this._setAuthHealthy();
    } else {
      // Restore the previous token on failure. A failed login must not leave
      // tokenInfo.access_token empty: isLogin() checks its length, and
      // _refreshAccessTokenIfNeed() returns false immediately when isLogin() is
      // false, which would permanently block future re-auth/re-login attempts.
      this.tokenInfo = previousTokenInfo;
    }
    return res;
  }

  async customGetUserInfo(username) {
    return this.get(`/v1.2/iot-02/users/${username}`);
  }

  async customCreateUser(username, password, country_code = 1) {
    return this.post("/v1.0/iot-02/users", {
      username,
      password: crypto.createHash("sha256").update(password).digest("hex"),
      country_code,
    });
  }

  async customLogin(username, password) {
    const previousTokenInfo = this.tokenInfo;
    this.tokenInfo = {
      access_token: "",
      refresh_token: "",
      uid: "",
      expire: 0,
    };
    const res = await this.post("/v1.0/iot-03/users/login", {
      username,
      password: crypto.createHash("sha256").update(password).digest("hex"),
    });
    if (res.success) {
      const { access_token, refresh_token, uid, expire } = res.result;
      this.tokenInfo = {
        access_token,
        refresh_token,
        uid,
        expire: expire * 1000 + new Date().getTime(),
      };
    } else {
      // See homeLogin(): a failed login must not wipe the token, otherwise
      // isLogin() turns false and _refreshAccessTokenIfNeed() can never retry.
      this.tokenInfo = previousTokenInfo;
    }
    return res;
  }

  // opts.suppressErrorLog: when true, API errors are logged at debug instead of
  // warn. Use for speculative calls where failure is expected (e.g. probing
  // multiple snapshot endpoint patterns in getCameraSnapshot).
  async request(method, path, params, body, opts) {
    const suppressErrorLog = !!(opts && opts.suppressErrorLog);
    await this._refreshAccessTokenIfNeed(path);

    const res = await this._doRequest(method, path, params, body, opts);

    // Auto-recover from token expired/invalid (Tuya error code 1010).
    // This typically happens when the server-side token expires before our
    // local expiry timestamp — the old token is rejected but _refreshAccessTokenIfNeed
    // skipped because isTokenExpired() returned false.
    if (
      res &&
      res.success === false &&
      res.code === 1010 &&
      !this.isTokenManagementAPI(path)
    ) {
      this.log.warn(
        "Token rejected by server (code=1010), forcing re-auth and retrying once...",
      );
      // Force-expire the local token so _refreshAccessTokenIfNeed picks it up
      // and triggers the full refresh → re-login flow. Keep access_token set:
      // isLogin() checks access_token.length, so nulling it makes the refresh
      // short-circuit before it can re-auth.
      this.tokenInfo.expire = 0;
      const refreshed = await this._refreshAccessTokenIfNeed(path);
      if (refreshed) {
        this.log.info("Re-auth successful, retrying original request");
        this._setAuthHealthy();
        return this._doRequest(method, path, params, body, opts);
      }
      // Refresh and/or re-login failed (or is in cooldown). Do NOT retry the
      // original request — the token is still dead and would just 1010 again.
      if (this._authHealthy) {
        this.log.error("Re-auth failed after server token rejection");
      } else {
        this.log.debug("Re-auth still broken — skipping retry");
      }
      this._setAuthBroken();
    }

    if (this.debug) {
      this.log.debug(
        "Response:\npath = %s\ndata = %s",
        path,
        JSON.stringify(redactSecrets(res), null, 2),
      );
    }

    if (res) {
      if (res.success !== true && API_ERROR_MESSAGES[res.code]) {
        // Respect suppressErrorLog: speculative calls (e.g. snapshot endpoint
        // probing) are expected to fail — don't spam the ERROR log.
        if (suppressErrorLog) {
          this.log.debug(`API error detail: path=${path} code=${res.code}`);
        } else if (res.code === 1010) {
          // Account conflict / token invalidated elsewhere — a known condition
          // the plugin already reports as a deduped warning. Keep it at warn
          // instead of error; a restart cannot fix it.
          this.log.warn(API_ERROR_MESSAGES[res.code]);
        } else {
          this.log.error(API_ERROR_MESSAGES[res.code]);
        }
      }
      if (res.success !== true) {
        if (suppressErrorLog) {
          this.log.debug(
            "API error: path=%s code=%s msg=%s",
            path,
            res.code,
            res.msg,
          );
        } else {
          this.log.warn(
            "API error: path=%s code=%s msg=%s",
            path,
            res.code,
            res.msg,
          );
        }
        // Surface missing Service API subscriptions and an expired plan as a
        // structured warning so the user gets an actionable banner instead of
        // only log lines. Without this the plugin retries forever and the app
        // just shows an empty hub with no explanation.
        // Only for real calls — speculative probes (suppressErrorLog, e.g. the
        // camera snapshot endpoint probing) are expected to fail and must not
        // raise a banner: the plugin does not depend on the REST snapshot API
        // (it uses inline/S3 motion images instead), and the probe is harmless.
        if (
          !suppressErrorLog &&
          (res.code === 28841002 ||
            res.code === 28841101 ||
            res.code === 28841105)
        ) {
          if (res.code === 28841002) {
            // The whole Cloud Development plan lapsed: every REST call is
            // denied, so no home/device list can be fetched at all.
            this.reportWarning(
              "tuya_api_subscription_expired",
              `Your Tuya Cloud Development plan has expired, so the account's ` +
                `devices cannot be listed. Renew it (or start a new free trial) at ` +
                `"Tuya IoT Platform -> Cloud -> Development" to restore devices.`,
            );
          } else {
            // Name the API that actually matters for the failing call.
            const isCamera =
              /\/cameras\/|\/snapshot|\/stream\/actions\/|\/webrtc|\/movement-configs/.test(
                path,
              );
            this.reportWarning(
              "tuya_api_not_subscribed",
              `Tuya project is missing required Service API permissions. ` +
                (isCamera
                  ? `Camera / live-view calls need the "Camera Service" and ` +
                    `"IoT Video Live Stream" APIs. `
                  : `Authorize: Authorization Token Management, Device Status ` +
                    `Notification, IoT Core, and Industry Project Client Service. `) +
                `At "Tuya IoT Platform -> Cloud -> Development -> Project -> Service API".`,
            );
          }
        }
      }
    }
    return res;
  }

  async _doRequest(method, path, params, body, opts) {
    const suppressErrorLog = !!(opts && opts.suppressErrorLog);
    const now = new Date().getTime();
    const nonce = crypto.randomUUID();
    const accessToken = this.tokenInfo.access_token || "";
    const stringToSign = this._getStringToSign(method, path, params, body);

    const headers = {
      t: `${now}`,
      client_id: this.accessId,
      nonce,
      "Signature-Headers": "client_id",
      sign: this._getSign(
        this.accessId,
        this.accessKey,
        this.isTokenManagementAPI(path) ? "" : this.tokenInfo.access_token,
        now,
        nonce,
        stringToSign,
      ),
      sign_method: "HMAC-SHA256",
      access_token: accessToken,
      lang: this.lang,
      dev_lang: "javascript",
      dev_channel: "doimus",
      devVersion: PLUGIN_VERSION,
    };

    // Build the redacted payload only when debug logging is on. Argument
    // evaluation happens regardless of level, so without this guard every
    // request deep-copies headers/params/body just to discard the result.
    if (this.debug) {
      this.log.debug(
        "Request:\nmethod = %s\nendpoint = %s\npath = %s\nquery = %s\nheaders = %s\nbody = %s",
        method,
        redactUrl(this.endpoint),
        path,
        JSON.stringify(redactSecrets(params), null, 2),
        JSON.stringify(redactSecrets(headers), null, 2),
        JSON.stringify(redactSecrets(body), null, 2),
      );
    }

    if (params) {
      path += "?" + new URLSearchParams(params).toString();
    }

    // The endpoint's host plus the path — the same URL the hand-rolled
    // request built. Redirects are not followed: the call carries a signature
    // and an access token, and a redirect to another host would replay both.
    const url = new URL(path, this.endpoint).toString();

    const attempt = async () => {
      let res;
      try {
        res = await fetch(url, {
          method,
          headers,
          // A Buffer body keeps the request free of the Content-Type a
          // string body would add.
          body: body ? Buffer.from(JSON.stringify(body), "utf8") : undefined,
          redirect: "manual",
          signal: AbortSignal.timeout(30000),
        });
      } catch (e) {
        this.log.error(
          "Network error for %s: %s. Retrying...",
          path,
          e.message,
        );
        throw e;
      }
      const rawData = await res.text();
      if (res.status !== 200) {
        if (suppressErrorLog) {
          this.log.debug(
            "Status: %d %s for %s",
            res.status,
            res.statusText,
            path,
          );
        } else {
          this.log.warn(
            "Status: %d %s for %s",
            res.status,
            res.statusText,
            path,
          );
        }
        // Try to parse the response body even for errors
        try {
          return JSON.parse(rawData);
        } catch (_) {
          return {
            success: false,
            code: res.status,
            msg: res.statusText,
          };
        }
      }
      try {
        return JSON.parse(rawData);
      } catch (parseErr) {
        throw new Error(`Invalid JSON response: ${parseErr.message}`);
      }
    };

    // Four attempts, 100ms apart, doubling — the same cadence the inline
    // loop this replaced had.
    return retryWithBackoff(attempt, 3, 100);
  }

  async get(path, params, opts) {
    return this.request("get", path, params, null, opts);
  }

  async post(path, params, opts) {
    return this.request("post", path, null, params, opts);
  }

  _getSign(
    accessId,
    accessKey,
    accessToken = "",
    timestamp = 0,
    nonce,
    stringToSign,
  ) {
    const message = [
      accessId,
      accessToken,
      timestamp,
      nonce,
      stringToSign,
    ].join("");
    return crypto
      .createHmac("SHA256", accessKey)
      .update(message)
      .digest("hex")
      .toUpperCase();
  }

  _getStringToSign(method, path, params, body) {
    const httpMethod = method.toUpperCase();
    const bodyStream = body ? JSON.stringify(body) : "";
    const contentSHA256 = crypto
      .createHash("sha256")
      .update(bodyStream)
      .digest("hex");
    const headers = `client_id:${this.accessId}\n`;
    const url = this._getSignUrl(path, params);
    return [httpMethod, contentSHA256, headers, url].join("\n");
  }

  _getSignUrl(path, params) {
    if (!params) return path;
    const sortedKeys = Object.keys(params).sort();
    const kv = [];
    for (const key of sortedKeys) {
      if (params[key] !== null && params[key] !== undefined) {
        kv.push(`${key}=${params[key]}`);
      }
    }
    return `${path}?${kv.join("&")}`;
  }

  _isSaltedPassword(password) {
    return Buffer.from(password, "hex").length === 16;
  }

  async getCameraSnapshot(deviceId) {
    // Don't probe the API while auth is broken (e.g. account conflict 1010);
    // the request would just fail and add to the token churn.
    if (!this.isAuthHealthy()) {
      this.log.debug(
        "Skipping snapshot probe for %s — auth unhealthy",
        deviceId,
      );
      return null;
    }
    // Try cached endpoint first (avoids probing all 8 patterns every 30s).
    const cached = this._snapshotEndpointCache.get(deviceId);
    if (cached) {
      const { method, path, body } = cached;
      const res =
        method === "get"
          ? await this.get(path, null, { suppressErrorLog: true })
          : await this.request("post", path, null, body, {
              suppressErrorLog: true,
            });
      const cachedUrl =
        typeof res.result === "string" ? res.result : res.result?.url;
      if (res.success && cachedUrl) {
        return this._fetchSnapshotImage(cachedUrl);
      }
      // Cached endpoint stopped working — evict and fall through to full probe.
      this.log.debug(
        "Cached snapshot endpoint failed (method=%s path=%s): code=%s msg=%s — re-probing",
        method,
        path,
        res.code,
        res.msg,
      );
      this._snapshotEndpointCache.delete(deviceId);
    }

    // Full probe: try multiple snapshot API endpoint patterns — different
    // device models and API versions use different paths, HTTP methods, and
    // body formats.
    const endpoints = [
      // Camera-specific capture endpoint (used by IPC/doorbell/peephole, e.g.
      // sp-category devices). Confirmed working via Node-RED reference.
      {
        method: "post",
        path: `/v1.0/cameras/${deviceId}/actions/capture`,
        body: {},
      },
      // Standard IoT Core — some devices need a body parameter
      {
        method: "post",
        path: `/v1.0/devices/${deviceId}/snapshot`,
        body: null,
      },
      {
        method: "post",
        path: `/v1.0/devices/${deviceId}/snapshot`,
        body: { snapshot_channel: 0 },
      },
      {
        method: "post",
        path: `/v1.0/devices/${deviceId}/snapshot`,
        body: { type: 0 },
      },
      { method: "get", path: `/v1.0/devices/${deviceId}/snapshot`, body: null },
      // Industry project (iot-03)
      {
        method: "post",
        path: `/v1.0/iot-03/devices/${deviceId}/snapshot`,
        body: null,
      },
      {
        method: "post",
        path: `/v1.0/iot-03/devices/${deviceId}/snapshot`,
        body: { snapshot_channel: 0 },
      },
      {
        method: "get",
        path: `/v1.0/iot-03/devices/${deviceId}/snapshot`,
        body: null,
      },
      // Alternative API versions
      {
        method: "post",
        path: `/v1.1/devices/${deviceId}/snapshot`,
        body: null,
      },
    ];

    // Suppress error logging in request() — failures are expected when probing
    // multiple endpoint patterns. getCameraSnapshot() handles all logging
    // itself at the appropriate level.
    for (const { method, path, body } of endpoints) {
      let res;
      if (method === "get") {
        res = await this.get(path, null, { suppressErrorLog: true });
      } else {
        res = await this.request("post", path, null, body, {
          suppressErrorLog: true,
        });
      }
      // result may be a plain URL string (cameras/actions/capture) or {url: "..."}
      const snapshotUrl =
        typeof res.result === "string" ? res.result : res.result?.url;
      if (res.success && snapshotUrl) {
        // Cache the winning endpoint so subsequent polls skip the probe.
        if (this._snapshotEndpointCache.size >= this._snapshotEndpointCache.maxSize) {
          const firstKey = this._snapshotEndpointCache.keys().next().value;
          this._snapshotEndpointCache.delete(firstKey);
        }
        this._snapshotEndpointCache.set(deviceId, { method, path, body });
        this.log.info(
          "Snapshot URL obtained (method=%s path=%s, cached): %s",
          method,
          path,
          snapshotUrl,
        );
        return this._fetchSnapshotImage(snapshotUrl);
      }
      if (!res.success) {
        this.log.debug(
          "Snapshot attempt failed (method=%s path=%s): code=%s msg=%s",
          method,
          path,
          res.code,
          res.msg,
        );
      } else {
        this.log.debug(
          "Snapshot success but no URL (method=%s path=%s): result=%s",
          method,
          path,
          JSON.stringify(res.result),
        );
      }
    }

    this.log.warn(`All snapshot endpoints exhausted for device ${deviceId}`);
    return null;
  }

  // Downloads the image from a snapshot URL. Extracted as a helper so both
  // the cached and full-probe paths can reuse the same download logic.
  async _fetchSnapshotImage(url, timeoutMs = 15000) {
    const MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        redirect: "manual",
      });
      if (res.status !== 200) {
        try { await res.body?.cancel(); } catch (_) {}
        throw new Error(`Snapshot fetch status ${res.status}`);
      }
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > MAX_SNAPSHOT_BYTES) {
          try { await reader.cancel(); } catch (_) {}
          throw new Error(`Snapshot exceeds ${MAX_SNAPSHOT_BYTES} bytes`);
        }
        chunks.push(chunk);
      }
      clearTimeout(timer);
      return Buffer.concat(chunks);
    } catch (e) {
      clearTimeout(timer);
      throw e;
    }
  }
}

TuyaOpenAPI.Endpoints = Endpoints;
TuyaOpenAPI.LOGIN_ERROR_MESSAGES = LOGIN_ERROR_MESSAGES;

module.exports = TuyaOpenAPI;
