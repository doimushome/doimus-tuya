const TuyaOpenAPI = require("../cloud/api/TuyaOpenAPI");
const TuyaCustomDeviceManager = require("../cloud/device/TuyaCustomDeviceManager");
const TuyaHomeDeviceManager = require("../cloud/device/TuyaHomeDeviceManager");
const { retryWithBackoff } = require("../shared/plugin-utils");

/**
 * Install the re-login handler the API calls when the server rejects its token.
 *
 * `login` performs the login itself. The handler serialises the attempts — a
 * second one while the first is still in flight is skipped — and restarts the
 * MQTT client with the fresh credentials.
 */
function installReloginHandler(openAPI, dm, log, message, login) {
  let inFlight = false;
  openAPI.setReloginHandler(async () => {
    if (inFlight) {
      log("warn", "Re-login already in progress — skipping duplicate");
      return { success: true };
    }
    inFlight = true;
    log("info", message);
    try {
      const result = await login();
      if (result && result.success) {
        log(
          "info",
          "Re-login successful, restarting MQTT with fresh credentials...",
        );
        try {
          dm.mq.start();
        } catch (mqErr) {
          log("warn", `MQTT restart after re-login failed: ${mqErr.message}`);
        }
      }
      return result;
    } finally {
      inFlight = false;
    }
  });
}

async function initCustomProject(api, options, log) {
  const { endpoint, accessId, accessKey, debug } = options;
  const debugMode = debug;

  const openAPI = new TuyaOpenAPI(
    endpoint,
    accessId,
    accessKey,
    log,
    "en",
    debugMode,
  );
  // Forward structured warnings (e.g. missing Service API subscriptions) to
  // the Doimus host so they surface in the mobile app.
  openAPI.setWarningHandler((code, message) => {
    if (api && typeof api.reportWarning === "function") {
      api.reportWarning(code, message);
    }
  });
  const dm = new TuyaCustomDeviceManager(openAPI, debugMode);

  log("info", "Get token.");
  let res = await retryWithBackoff(() => openAPI.getToken(), 4, 2000, log);
  if (res.success === false) {
    log("error", `Get token failed. code=${res.code}, msg=${res.msg}`);
    return null;
  }

  const DEFAULT_USER = "doimus";
  log("info", `Search default user "${DEFAULT_USER}"`);
  res = await openAPI.customGetUserInfo(DEFAULT_USER);
  if (res.success === false) {
    log("error", `Search user failed. code=${res.code}, msg=${res.msg}`);
    return null;
  }

  if (!res.result || !res.result.user_name) {
    log("info", `Creating default user "${DEFAULT_USER}".`);
    res = await openAPI.customCreateUser(DEFAULT_USER, DEFAULT_USER);
    if (res.success === false) {
      log(
        "error",
        `Create default user failed. code=${res.code}, msg=${res.msg}`,
      );
      return null;
    }
  }

  const uid = res.result.user_id;
  log("info", "Fetching asset list.");
  res = await dm.getAssetList();
  if (res.success === false) {
    log(
      "error",
      `Fetching asset list failed. code=${res.code}, msg=${res.msg}`,
    );
    return null;
  }

  const assetIDList = (res.result.list || []).map((a) => a.asset_id);
  if (assetIDList.length === 0) {
    log("warn", "Asset list is empty.");
    return null;
  }

  log("info", "Authorize asset list.");
  res = await dm.authorizeAssetList(uid, assetIDList, true);
  if (res.success === false) {
    log(
      "error",
      `Authorize asset list failed. code=${res.code}, msg=${res.msg}`,
    );
    return null;
  }

  log("info", "Logging in with user.");
  res = await openAPI.customLogin(DEFAULT_USER, DEFAULT_USER);
  if (res.success === false) {
    log("error", `Login failed. code=${res.code}, msg=${res.msg}`);
    if (TuyaOpenAPI.LOGIN_ERROR_MESSAGES[res.code]) {
      log("error", TuyaOpenAPI.LOGIN_ERROR_MESSAGES[res.code]);
    }
    return null;
  }

  installReloginHandler(
    openAPI,
    dm,
    log,
    "Re-logging in default user due to token expiry...",
    () => openAPI.customLogin(DEFAULT_USER, DEFAULT_USER),
  );

  log("info", "Starting MQTT connection.");
  dm.mq.start();
  log("info", "Fetching device list.");
  dm.ownerIDs = assetIDList;
  await dm.updateDevices(assetIDList);
  return { dm, uid, debugMode };
}

function homeIsWhitelisted(homeId, whitelist) {
  return !whitelist || whitelist.length === 0 || whitelist.map(String).includes(String(homeId));
}

async function addHomeScenes(dm, homeIDList, options, log) {
  if (options.exposeScenes !== true) {
    log("info", "Home scenes are hidden. Enable 'Expose home scenes' in the plugin settings to add them.");
    return;
  }

  log("info", "Fetching scenes.");
  for (const homeID of homeIDList) {
    const scenes = await dm.getSceneList(homeID);
    if (scenes.length > 0) {
      dm.devices.push(...scenes);
      log("info", `Got ${scenes.length} scene(s) from a linked home.`);
    }
  }
}

async function initHomeProject(api, options, log) {
  const {
    accessId,
    accessKey,
    countryCode,
    username,
    password,
    appSchema,
    endpoint,
    debug,
  } = options;
  const debugMode = debug;

  const resolvedEndpoint =
    endpoint && endpoint.length > 0
      ? endpoint
      : TuyaOpenAPI.getDefaultEndpoint(countryCode);

  const openAPI = new TuyaOpenAPI(
    resolvedEndpoint,
    accessId,
    accessKey,
    log,
    "en",
    debugMode,
  );
  // Forward structured warnings (e.g. missing Service API subscriptions) to
  // the Doimus host so they surface in the mobile app.
  openAPI.setWarningHandler((code, message) => {
    if (api && typeof api.reportWarning === "function") {
      api.reportWarning(code, message);
    }
  });
  const dm = new TuyaHomeDeviceManager(openAPI, debugMode);

  log("info", "Logging in to Tuya Cloud.");
  let res = await retryWithBackoff(
    () => openAPI.homeLogin(countryCode, username, password, appSchema),
    4,
    2000,
    log,
  );
  if (res.success === false) {
    log("error", `Login failed. code=${res.code}, msg=${res.msg}`);
    if (TuyaOpenAPI.LOGIN_ERROR_MESSAGES[res.code]) {
      log("error", TuyaOpenAPI.LOGIN_ERROR_MESSAGES[res.code]);
    }
    return null;
  }

  installReloginHandler(
    openAPI,
    dm,
    log,
    "Re-logging in to Tuya Cloud due to token expiry...",
    () => openAPI.homeLogin(countryCode, username, password, appSchema),
  );

  log("info", "Starting MQTT connection.");
  dm.mq.start();

  // Retract any warning a previous run raised (the host keeps one
  // warning slot per plugin); conditions that still hold are
  // re-raised by the calls below and by later startup phases.
  if (api && typeof api.reportWarning === "function") {
    try {
      api.reportWarning("", "");
    } catch (e) {
      log("warn", `reportWarning (clear) threw: ${e.message}`);
    }
  }

  log("info", "Fetching home list.");
  res = await dm.getHomeList();
  if (res.success === false) {
    log("error", `Fetching home list failed. code=${res.code}, msg=${res.msg}`);
    return null;
  }

  const homeWhitelist = options.homeWhitelist;
  const homeIDList = [];
  for (const { home_id } of res.result || []) {
    // The home id is an account identifier and its name is the user's own
    // label for their home — neither belongs in a log, so only the count is.
    if (homeIsWhitelisted(home_id, homeWhitelist)) {
      homeIDList.push(home_id);
    }
  }
  log("info", `Found ${res.result?.length || 0} linked home(s), ${homeIDList.length} in use.`);

  if (homeIDList.length === 0) {
    // An empty list is almost always one setup mistake rather than
    // a bug: the Smart Life account was never linked to the IoT
    // project, the project was created with the wrong development
    // method, or the credentials belong to a different account.
    // Name the cause and where to fix it, in the app, instead of
    // leaving an empty device list to explain itself.
    const noHomesAtAll = !res.result || res.result.length === 0;
    const message = noHomesAtAll
      ? 'No homes found for this account. The Smart Life account is probably not linked to the IoT project: at iot.tuya.com open the project whose Access ID and Access Secret are in the plugin settings, and choose "Link devices by app account". Also check the project\'s Development Method is "Smart Home" and the email, password and country code belong to that same account.'
      : "No homes match the Home IDs to include setting — compare it with the home IDs logged above.";
    log("error", message);
    if (api && typeof api.reportWarning === "function") {
      try {
        api.reportWarning("tuya_no_homes", message);
      } catch (e) {
        log("warn", `reportWarning threw: ${e.message}`);
      }
    }
    return { dm, uid: openAPI.tokenInfo.uid, debugMode };
  }

  log("info", "Fetching device list.");
  dm.ownerIDs = homeIDList.map((id) => id.toString());
  await dm.updateDevices(homeIDList);

  await addHomeScenes(dm, homeIDList, options, log);

  return { dm, uid: openAPI.tokenInfo.uid, debugMode };
}

module.exports = {
  initCustomProject,
  initHomeProject,
  homeIsWhitelisted,
  addHomeScenes,
};
