"use strict";

// A local key that is not 16 bytes cannot encrypt or decrypt anything. tinytuya
// refuses such a device before it opens a socket (XenonDevice.py:380-385); ours
// used to dial it with an empty key, so the failure only surfaced from AES inside
// the connect callback — as a generic cipher error instead of a clear refusal.

const test = require("node:test");
const assert = require("node:assert/strict");

const LocalDeviceManager = require("../src/local/LocalDeviceManager");

function managerWithKey(localKey, logs) {
  const manager = new LocalDeviceManager(
    {
      autoDiscoverDevices: false,
      provisioned: [
        { id: "dev-1", local_key: localKey, ip: "10.0.0.5", name: "Plug", version: "3.3" },
      ],
    },
    false,
    (level, msg) => logs.push({ level, msg }),
  );
  manager.initLocalDevices();
  return manager;
}

test("a device whose key is not 16 bytes is refused before any socket", () => {
  const logs = [];
  const manager = managerWithKey("shortkey", logs);

  // If the guard were missing the manager would build a LocalDevice (and open a
  // socket); the test only has to observe that it never gets that far.
  let built = 0;
  manager._buildLocalDevice = () => {
    built += 1;
    return { connect() {}, disconnect() {}, on() {} };
  };

  manager.connectAllDevices();

  assert.equal(built, 0, "a device with an unusable key must not be dialled");
  assert.equal(manager.localDevices.size, 0, "and no connection is stored for it");

  const warning = logs.find((l) => l.level === "warn" && /key/i.test(l.msg));
  assert.ok(warning, "the refusal must be logged");
  assert.match(warning.msg, /unusable|16/, "the log must say the key is the reason");
});

test("a 16-character key is dialled as usual", () => {
  const logs = [];
  const manager = managerWithKey("abcdef1234567890", logs);

  let built = 0;
  manager._buildLocalDevice = () => {
    built += 1;
    return { connect() {}, disconnect() {}, on() {} };
  };

  manager.connectAllDevices();

  assert.equal(built, 1, "a usable key is still dialled");
  assert.equal(
    logs.some((l) => l.level === "warn" && /key/i.test(l.msg)),
    false,
    "a usable key produces no refusal",
  );
});
