"use strict";

// The mapping engine has to run in both directions. Translating values on the
// way in but not on the way out means a command goes to the device in a
// vocabulary it does not speak, and the failure is silent — the device is simply
// not what was asked. This drives a command through the manager and reads what
// would have gone onto the wire.

const test = require("node:test");
const assert = require("node:assert/strict");

const LocalDeviceManager = require("../src/local/LocalDeviceManager");

const KEY = "abcdef1234567890";

function blind() {
  return [
    {
      id: "blind-1",
      name: "Blind",
      category: "clkg",
      local_key: KEY,
      ip: "127.0.0.1",
      port: 6668,
      version: "3.3",
      dpModel: {
        dps: [
          {
            code: "control",
            dpId: 1,
            type: "Enum",
            values: '{"range":["open","stop","close"]}',
          },
        ],
      },
    },
  ];
}

function managerFor(deviceOverrides) {
  return new LocalDeviceManager(
    {
      provisioned: blind(),
      devices: [],
      autoDiscoverDevices: false,
      discoverTimeout: 0.01,
      rediscoverInterval: 0,
      deviceOverrides,
    },
    false,
    () => {},
  );
}

async function sentFor(deviceOverrides, commands) {
  const manager = managerFor(deviceOverrides);
  try {
    await manager.pullDevices();
    // `pullDevices` dials every device it can reach, so the real connection is
    // put down before it is swapped for a recorder — otherwise it keeps
    // reconnecting underneath the test and holds the run open.
    const real = manager.localDevices.get("blind-1");
    if (real) real.disconnect();

    const sent = [];
    manager.localDevices.set("blind-1", {
      connected: true,
      update: (dps) => sent.push(dps),
      disconnect: () => {},
    });
    await manager.sendCommands("blind-1", commands);
    return sent;
  } finally {
    manager.stopLocalDevices();
  }
}

test("a mapped value reaches the device in its own vocabulary", async () => {
  const sent = await sentFor(
    [
      {
        id: "blind-1",
        schema: [{ code: "control", mapping: [{ value: "close", dps_val: "zz" }] }],
      },
    ],
    [{ code: "control", value: "close" }],
  );

  assert.deepEqual(sent, [{ 1: "zz" }], "the command must be sent as the device expects it");
});

test("with no mapping configured the value is unchanged", async () => {
  const sent = await sentFor([], [{ code: "control", value: "close" }]);

  assert.deepEqual(sent, [{ 1: "close" }], "an unmapped code must pass through untouched");
});
