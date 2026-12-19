const {
  tryDecodeCameraImage,
  parseMotionMetadata,
  extractSnapshotUrlFromStatus,
  downloadImageFromUrl,
  fetchMotionImageFromS3,
  detectImageMime,
  extractAlarmCode,
} = require("../shared/image-utils");
const { isMotionEventDp } = require("../shared/plugin-utils");

// ── Motion Capture Coordinator ──────────────────────────────────────────
// Replaces the old timer-race approach: multiple MQTT packets per physical
// event (motion DP, initiative_message, movement_detect_pic) are coalesced
// into one coordinated capture with a unique timestamp-based key.

/**
 * Start or extend the motion capture coalescing window for a device.
 *
 * Multiple MQTT packets arrive per physical motion event. This debounce
 * collects them over 1.5s so that processCoalescedMotion() sees all
 * available data (inline image, S3 metadata) in a single attempt.
 * Cancels any pending async capture from a previous event.
 */
function startMotionCoalesce(device, status, doimusID, ctx, dm, api, log) {
  if (!ctx._motionCoalesce) ctx._motionCoalesce = new Map();

  let entry = ctx._motionCoalesce.get(device.id);
  if (entry) {
    // Cancel pending timers from a previous coalesce or async fetch
    clearTimeout(entry.timer);
    clearTimeout(entry.asyncTimer);
    // Merge new status items (avoid duplicates by code)
    for (const s of status) {
      if (!entry.statuses.find((e) => e.code === s.code)) {
        entry.statuses.push(s);
      }
    }
  } else {
    // A motion episode gets ONE eventKey, reused by every coalesce cycle it
    // spans. Tuya reports one physical activation as a burst of DPs (the wake
    // sequence, then the alarm-image DP seconds later); each arriving packet
    // restarts this window and re-runs processCoalescedMotion. If every cycle
    // minted a fresh key, the timeline entry created on the first cycle
    // (_capture_id) would point at a key the image is never stored under —
    // the JPEG only lands on the final cycle — so the app's per-event fetch
    // 404s. A stable per-episode key keeps the timeline's image_key equal to
    // the key the image is actually stored under.
    entry = {
      doimusID,
      statuses: [...status],
      timer: null,
      asyncTimer: null,
      eventKey: "motion_" + Date.now(),
      stateSent: false,
    };
    ctx._motionCoalesce.set(device.id, entry);
  }

  log(
    "debug",
    `Motion coalesce ${entry.timer ? "extended" : "started"} for "${device.name}" (${entry.statuses.length} status items)`,
  );

  entry.timer = setTimeout(() => {
    processCoalescedMotion(device.id, ctx, dm, api, log).catch((e) => {
      log(
        "error",
        `processCoalescedMotion failed for "${device.name}": ${e.message}`,
      );
    });
  }, 1500);
}

/**
 * Arm the 5-second auto-reset for a motion event.
 *
 * The motion flag is published as true for as long as the event lasts, and
 * this timer is what clears it — an event whose end never arrives would
 * otherwise stick the hub's motion state on forever. Both the status-update
 * path and the coalescing pipeline arm it; the latter because the coalescing
 * window can outlast the edge-detection timer.
 *
 * `label` only names the source in the log line.
 */
function armMotionReset(ctx, device, tuyaID, doimusID, api, log, label) {
  if (!ctx._motionTimers) ctx._motionTimers = new Map();
  const existing = ctx._motionTimers.get(tuyaID);
  if (existing) clearTimeout(existing);
  ctx._motionTimers.set(
    tuyaID,
    setTimeout(() => {
      const current = ctx.lastKnownState.get(tuyaID);
      if (current && current.motion === true) {
        log("info", `Motion auto-reset for "${device.name}"${label}`);
        const resetState = { motion: false };
        api.updateDeviceState(doimusID, resetState);
        ctx.lastKnownState.set(tuyaID, {
          ...current,
          ...resetState,
        });
        if (Array.isArray(device.status)) {
          for (const dp of device.status) {
            if (isMotionEventDp(dp.code)) {
              dp.value = "";
            }
          }
        }
      }
      ctx._motionTimers.delete(tuyaID);
    }, 5000),
  );
}

/**
 * Process one coordinated motion capture attempt.
 *
 * Called once after the coalescing window closes. Generates a unique
 * eventKey, updates state with _capture_id so the backend creates the
 * timeline entry with the correct image_key from the start, then
 * attempts image capture in priority order: inline -> S3 -> REST.
 */
async function processCoalescedMotion(tuyaID, ctx, dm, api, log) {
  const device = dm.getDevice(tuyaID);
  if (!device) {
    log("warn", `processCoalescedMotion: device ${tuyaID} not found`);
    return;
  }

  const entry = ctx._motionCoalesce && ctx._motionCoalesce.get(tuyaID);
  if (!entry) return; // cancelled or already processed

  const { doimusID, statuses } = entry;
  // The episode's key, minted once in startMotionCoalesce and reused by every
  // cycle — so the timeline's _capture_id and the stored image key cannot
  // diverge (the bug this replaces).
  const eventKey = entry.eventKey || "motion_" + Date.now();
  const alarmCode = extractAlarmCode(statuses);

  log(
    "info",
    `Processing coalesced motion for "${device.name}" — eventKey=${eventKey} alarm=${alarmCode || "?"} (${statuses.length} coalesced status items)`,
  );

  // ── Helper: send the state update that creates the timeline entry ──
  // Pulled into a function so both the inline path (after image store)
  // and the async path (S3/REST) can call it at the right time.
  const sendMotionStateUpdate = () => {
    // Send the state change — and its _capture_id — exactly ONCE per episode.
    // The backend turns the false→true motion change into the timeline entry
    // and adopts _capture_id as its image_key. Re-sending the same id on later
    // cycles would trigger the backend's "most recent motion entry without an
    // image_key" fallback and could link this image to an unrelated older
    // event, so subsequent cycles only re-arm the auto-reset timer below.
    if (!entry.stateSent) {
      api.updateDeviceState(doimusID, {
        motion: true,
        _capture_id: eventKey,
      });
      entry.stateSent = true;
      // Sync lastKnownState so the auto-reset timer detects motion is true.
      ctx.lastKnownState.set(tuyaID, {
        ...(ctx.lastKnownState.get(tuyaID) || {}),
        motion: true,
      });
    }

    // ── Motion auto-reset timer ──────────────────────────────────────
    // processCoalescedMotion is the sole sender of motion:true.
    // Ensure the auto-reset timer is active so motion:false is sent
    // even if the coalesce window extended past the original edge-
    // detection timer (which is only set on the false→true transition
    // and is NOT extended by subsequent MQTT packets).
    // Without this, motion gets stuck as true when:
    //   t=0: motion edge → timer set for t=5, coalesce for t=1.5
    //   t=3: another MQTT → coalesce extended to t=4.5 (timer not extended)
    //   t=4: another MQTT → coalesce extended to t=5.5
    //   t=5: auto-reset fires → motion:false + timer entry deleted
    //   t=5.5: processCoalescedMotion → motion:true → STUCK (no timer)
    armMotionReset(ctx, device, tuyaID, doimusID, api, log, " (from coalesce, 5s timeout)");
  };

  // ── Step 1: Try to capture the image BEFORE creating the timeline entry ──
  // This eliminates the race where the mobile fetches the timeline entry
  // before the image is stored, causing a stale404 to be cached.
  // For inline decode (synchronous), the image is available immediately.
  // For DP URL download (async but fast), the image is available soon after.

  // 1a. Try inline image decode (movement_detect_pic / doorbell_pic DPs).
  let imageData = tryDecodeCameraImage(device, statuses, log);
  let imageMime = imageData ? detectImageMime(imageData) : null;

  // 1b. Try DP URL (some doorbells embed a URL in a DP value).
  if (!imageData) {
    const directUrl = extractSnapshotUrlFromStatus(statuses);
    if (directUrl) {
      const downloaded = await downloadImageFromUrl(
        directUrl,
        log,
        device.name,
      );
      if (downloaded && downloaded.data) {
        imageData = downloaded.data;
        imageMime = downloaded.mime || detectImageMime(imageData);
        log(
          "info",
          `Motion image fetched from DP URL for "${device.name}": mime=${imageMime} size=${imageData.length}B`,
        );
      }
    }
  }

  // ── Inline/DP image captured — store FIRST, then create timeline entry ──
  if (imageData) {
    storeMotionImage(
      doimusID,
      eventKey,
      imageData,
      imageMime || "image/jpeg",
      api,
      log,
      device,
      alarmCode,
    );
    // Now that the image is in ImageStore, create the timeline entry.
    // The mobile will find the image immediately — no 404 gap.
    sendMotionStateUpdate();
    ctx._motionCoalesce.delete(tuyaID);
    return;
  }

  // ── No inline image — create timeline entry first, then async fetch ──
  // For S3/REST, the image won't be available for 8-10 seconds.
  // Create the timeline entry now so the event appears in the timeline,
  // and the mobile falls back to snapshot_latest until the image arrives.
  // The FrameUpdated WS event (from storeMotionImage) will trigger a
  // re-fetch once the image is stored.
  sendMotionStateUpdate();

  // 2. No inline image — check for S3 metadata (initiative_message).
  const metadata = parseMotionMetadata(
    statuses,
    log,
    device.name,
    device.local_key,
  );
  if (metadata) {
    log(
      "info",
      `Scheduling S3 fetch for "${device.name}" in 10s (eventKey=${eventKey})`,
    );
    entry.asyncTimer = setTimeout(async () => {
      entry.asyncTimer = null;
      try {
        const jpeg = await fetchMotionImageFromS3(
          device,
          metadata,
          dm,
          ctx,
          log,
        );
        if (jpeg) {
          storeMotionImage(
            doimusID,
            eventKey,
            jpeg,
            "image/jpeg",
            api,
            log,
            device,
            alarmCode,
          );
        } else {
          reportMissingMotionImage(
            api,
            log,
            device,
            eventKey,
            "the movement-configs/S3 fetch returned nothing",
          );
        }
      } catch (e) {
        reportMissingMotionImage(
          api,
          log,
          device,
          eventKey,
          `the S3 fetch failed (${e.message})`,
        );
      }
      ctx._motionCoalesce && ctx._motionCoalesce.delete(tuyaID);
    }, 10000);
    return;
  }

  // 5. No image available from the payload (inline or S3 metadata).
  // Skip rather than falling back to the REST snapshot API: the REST
  // endpoint is unreliable for many camera models (returns no image), and
  // a timeline entry that silently reuses another event's frame is worse
  // than one with no image at all. The mobile shows a "no image captured"
  // placeholder for such events — so report the miss instead of skipping
  // silently, which is indistinguishable from a broken feature.
  reportMissingMotionImage(
    api,
    log,
    device,
    eventKey,
    "the payload carried neither an inline image nor S3 coordinates",
  );
  ctx._motionCoalesce && ctx._motionCoalesce.delete(tuyaID);
}

/**
 * A motion episode ended with no image. The timeline entry has already been
 * created — with `_capture_id` adopted as its image_key — so the app will fetch
  * a key that has no stored JPEG and render its "no image captured" placeholder.
  * A silent skip here is indistinguishable from a broken feature, so log it and
  * raise a user-visible warning. The usual cause is an unlinked Device
  * Sharing credential (the alarm-image DP arrives on the sharing
  * transport) or a missing movement-configs / Camera Service subscription
  * on the Tuya IoT project.
 */
function reportMissingMotionImage(api, log, device, eventKey, reason) {
  log(
    "warn",
    `No motion image for "${device.name}" (eventKey=${eventKey}) — ${reason}`,
  );
  if (api && typeof api.reportWarning === "function") {
    try {
      api.reportWarning(
        "tuya_motion_image_missing",
        `No image was captured for a recent motion event on "${device.name}" (${reason}). ` +
          "Camera snapshots need the Smart Life account linked (tuya.sharing.start) and the " +
          "movement-configs / Camera Service enabled on the Tuya IoT project.",
      );
    } catch (e) {
      log("warn", `reportWarning threw: ${e.message}`);
    }
  }
}

/**
 * Store a captured motion image under both the unique eventKey and
 * snapshot_latest. Also pushes to MJPEG stream if JPEG.
 */
function storeMotionImage(
  doimusID,
  eventKey,
  imageData,
  mime,
  api,
  log,
  device,
  alarmCode,
) {
  if (mime === "image/jpeg") {
    api.sendMjpegFrame(doimusID, doimusID, imageData);
  }
  api.updateDeviceImage(doimusID, eventKey, imageData, mime);
  api.updateDeviceImage(doimusID, "snapshot_latest", imageData, mime);
  log(
    "info",
    `Motion image stored for "${device.name}": key=${eventKey} alarm=${alarmCode || "?"} size=${imageData.length}B`,
  );
}

module.exports = {
  startMotionCoalesce,
  armMotionReset,
};
