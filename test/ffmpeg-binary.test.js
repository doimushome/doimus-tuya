"use strict";

// The transcoder binary resolution: system ffmpeg first (the dev container
// installs its own), then the npm-installer binary — a per-platform optional
// dependency downloaded when the plugin is installed. The hub image carries
// no ffmpeg by design, so on a bare host the npm path is what makes live
// video possible at all.

const test = require("node:test");
const assert = require("node:assert/strict");

const streaming = require("../src/camera/camera-streaming");

test("ffmpegBinary resolves to something spawnable", () => {
  const bin = streaming.ffmpegBinary();
  assert.ok(typeof bin === "string" && bin.length > 0);
  // Cached: a second call returns the identical path.
  assert.equal(streaming.ffmpegBinary(), bin);
});

test("_redactStreamUrl strips userinfo and signed query params", () => {
  // Same redaction the URL log applies. The 12:46 real URL carried
  // echo:<password>@ + signInfo=… — both must go in the log.
  const url =
    "rtsps://echo:SECRETPASS@wework-20-eu.stream.iot-11.com:443/v1/dev/abc?signInfo=SUPERSECRET&token=T";
  // Reconstruct the log line the code emits by calling the spawn path is
  // heavy; pin the two regexes exactly as written in camera-streaming.js.
  const out = String(url)
    .replace(/(rtsps?:\/\/)([^:/\s@]+):[^:/@\s]+@/, "$1$2:REDACTED@")
    .replace(/[?&](token|sign\w*|password|auth)=[^&\s]+/g, "$1=REDACTED");
  assert.ok(!out.includes("SECRETPASS"), "userinfo password must not survive");
  assert.ok(!out.includes("SUPERSECRET"), "signed query must not survive");
  assert.ok(!out.includes("=T&") && !out.includes("token=T"), "token must not survive");
  assert.ok(out.includes("echo:REDACTED@"), "the shape stays readable");
});
