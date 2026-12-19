"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

/**
 * Persistence for the Device Sharing ("System B") credential.
 *
 * The point of System B is that the credential renews itself, so this file has
 * to survive a restart: `refresh_token` is kept for exactly that reason, and
 * `tokenInfo.expireAt` is stored as an ABSOLUTE timestamp so a fresh process
 * knows whether the access token still has life in it without a network call
 * (see `normalizeTokenInfo` in ./signing.js, which is built around that).
 *
 * Two deliberate differences from the app device list the plugin used to
 * persist:
 *
 *  - The data directory defaults to `~/.doimus`, never `/tmp`. The hub sweeps
 *    `/tmp/doimus-*` on boot, so a credential written there is wiped between
 *    runs; `SKILL.md` states the rule and the existing session file breaks it.
 *  - The write is tmp+rename and the directory is created, so a credential
 *    can never be lost to a partial write or silently fail on a fresh host.
 */
function sharingPath() {
  const dir = process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
  return path.join(dir, "doimus-tuya-sharing.json");
}

function loadSharing() {
  try {
    const raw = JSON.parse(fs.readFileSync(sharingPath(), "utf8"));
    if (!raw || !raw.tokenInfo || !raw.tokenInfo.refresh_token) return null;
    return raw;
  } catch (_) {
    return null;
  }
}

function saveSharing(state) {
  const file = sharingPath();
  const tmp = `${file}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {
      /* nothing to clean up */
    }
    return false;
  }
}

function clearSharing() {
  try {
    fs.unlinkSync(sharingPath());
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { sharingPath, loadSharing, saveSharing, clearSharing };