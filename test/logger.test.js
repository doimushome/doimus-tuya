"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { PrefixLogger } = require("../src/shared/Logger");

function capture(debug = false) {
  const lines = [];
  const log = PrefixLogger(
    (level, msg) => lines.push({ level, msg }),
    "TuyaOpenMQ",
    debug,
  );
  return { lines, log };
}

test("PrefixLogger — interpolates printf-style arguments", () => {
  const { lines, log } = capture();
  log.info("Scheduling MQTT reconnect in %dms (backoff)", 2000);
  assert.equal(
    lines[0].msg,
    "[TuyaOpenMQ] Scheduling MQTT reconnect in 2000ms (backoff)",
  );
});

// Regression: this warning is how you identify the device, yet the id was
// logged as a literal "%s".
test("PrefixLogger — %s placeholder carries the value", () => {
  const { lines, log } = capture();
  log.warn(
    "MQTT status update for unknown device: devId=%s (not yet fetched?)",
    "bf8c1d4e",
  );
  assert.equal(
    lines[0].msg,
    "[TuyaOpenMQ] MQTT status update for unknown device: devId=bf8c1d4e (not yet fetched?)",
  );
});

test("PrefixLogger — no extra arguments leaves the message unchanged", () => {
  const { lines, log } = capture();
  log.info("MQTT Connected");
  assert.equal(lines[0].msg, "[TuyaOpenMQ] MQTT Connected");
});

test("PrefixLogger — debug is dropped unless enabled", () => {
  const off = capture(false);
  off.log.debug("hidden %s", "x");
  assert.equal(off.lines.length, 0);

  const on = capture(true);
  on.log.debug("shown %s", "x");
  assert.equal(on.lines[0].msg, "[TuyaOpenMQ] shown x");
});

test("PrefixLogger — routes each level to an object logger", () => {
  const seen = [];
  const logger = {
    info: (m) => seen.push(["info", m]),
    warn: (m) => seen.push(["warn", m]),
    error: (m) => seen.push(["error", m]),
    debug: (m) => seen.push(["debug", m]),
  };
  const log = PrefixLogger(logger, "TuyaOpenAPI", true);

  log.info("a=%s", 1);
  log.warn("b=%d", 2);
  log.error("c");
  log.debug("d");

  assert.deepEqual(seen, [
    ["info", "[TuyaOpenAPI] a=1"],
    ["warn", "[TuyaOpenAPI] b=2"],
    ["error", "[TuyaOpenAPI] c"],
    ["debug", "[TuyaOpenAPI] d"],
  ]);
});
