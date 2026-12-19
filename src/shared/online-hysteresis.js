"use strict";

// A Device Sharing broker reconnect takes seconds and happens about once an
// hour. Publishing `online=false` the instant its socket closes greys out the
// camera card and disables every control until the resubscribe finishes. Hold
// the last known-good value briefly; an immediate `true` always cancels the
// hold, so a real outage still reports offline after the grace period.

const DEFAULT_ONLINE_FALSE_GRACE_MS = 45000;

function hasOfflineHold(ctx, key) {
  return !!(ctx && ctx._onlineFalseTimers && ctx._onlineFalseTimers.has(key));
}

function holdOffline(ctx, key, publish, graceMs) {
  if (!ctx || !key || hasOfflineHold(ctx, key)) return true;
  if (!ctx._onlineFalseTimers) ctx._onlineFalseTimers = new Map();
  const grace = Number.isFinite(graceMs) ? graceMs : DEFAULT_ONLINE_FALSE_GRACE_MS;
  const timer = setTimeout(() => {
    ctx._onlineFalseTimers.delete(key);
    publish();
  }, grace);
  timer.unref();
  ctx._onlineFalseTimers.set(key, timer);
  return true;
}

function clearOfflineHold(ctx, key) {
  const timer = ctx && ctx._onlineFalseTimers && ctx._onlineFalseTimers.get(key);
  if (!timer) return false;
  clearTimeout(timer);
  ctx._onlineFalseTimers.delete(key);
  return true;
}

module.exports = {
  hasOfflineHold,
  holdOffline,
  clearOfflineHold,
};
