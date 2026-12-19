# TODO — doimus-tuya

Open work on the battery camera path (`sp` / peephole / doorbell).

This file holds **only what is still outstanding**. Solved problems live where they belong:
the code and its comments, and git history for the rest.

---

## Battery consumption — measure it

**Incident, 2026-09-26.** The peephole fell to ~15% in a day. Cause found: a
feed-on-activity feature started the relay whenever the camera reported motion or
a DP-149 awake edge, and it fed back on itself — starting a stream woke the
camera, the wake fired another awake edge, which started another stream. It ran
from 12:27 to 15:58 at a ~100s cadence: **120 streams with no viewer attached**,
holding the camera awake and streaming for 3.5 hours. Removed in `9f8db5c`; live
video is viewer-initiated only now.

Still to do:

- **Measure idle consumption** with the IPC channel up and nothing else running.
  The channel is a passive MQTT subscription plus a 30s local watchdog and a
  45-min credential refresh — none of it publishes to the camera, so in theory it
  is free. Compare the battery over 24h against the day of the incident. If a
  passive subscription really does cost battery, this is where it will show.
- **Add a rate-limit safety net** so a future loop cannot repeat this: cap the
  relay starts per camera per hour, and raise a warning when exceeded. A cadence
  check ("more than N starts in M minutes") would have caught the loop above on
  its second iteration instead of its hundredth. *(No such cap exists in the
  plugin today.)*
- **Review the cost of a fruitless wake**: the wake loop publishes for up to 120s
  and the allocation waits up to 120s for the DP-149 edge (`_wakeBudgetMs`,
  `src/index.js`). When the camera never wakes — as observed — that is minutes of
  work per attempt for nothing. Shorten once we know whether the wake works at all.
- **Confirm the camera sleeps after teardown.** The relay stop is verified
  (ffmpeg exits, 0 processes); what is not verified is that the camera returns to
  sleep afterwards rather than staying awake on its own.

## Unmapped camera DPs

`LOW_POWER_DP_CODES` (`src/camera/ipc-status.js`) maps 109, 110, 115, 145, 146, 147,
149 and 154; DP 212 carries the alarm image.

Still unmapped to a state code: **116, 117, 121, 160, 170**. (150 and 151 are not
state codes — they are the streaming enable/quality DPs sent over `UPDATEDPS` in
`src/camera/TuyaP2P.js`.)

---

## Reference

- `src/camera/openapi-wake.js` — how a battery peephole is woken: a CRC32 publish to
  `m/w/{deviceId}` on the open-iot-hub IPC broker, using the device's canonical local key
- `src/local/` — the local (LAN) device path
- `docs/setup.md` — the setup flow
- `src/shared/image-utils.js` — the motion-image decryption (IV = bytes 4–20,
  ciphertext from byte 64, AES-CBC/PKCS7, key = `files[0][1]` as UTF-8)

## Resources to investigate

- [go2rtc Tuya source](https://github.com/AlexxIT/go2rtc) (`pkg/tuya/mqtt.go`, `pkg/tuya/cloud_api.go`)
- [tuya-ipc-terminal](https://github.com/seydx/tuya-ipc-terminal) — Go CLI for Tuya camera streaming
- [Tuya battery camera docs](https://developer.tuya.com/en/docs/iot-device-dev/battery_camera)
- [Tuya RTC SDK](https://github.com/tuya/tuya-rtc-camera-sdk-android)
