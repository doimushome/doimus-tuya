"use strict";

// A stop can arrive while a start is still waiting out the camera's boot delay.
// stopStreamAllocation can only kill a process that already exists, so the epoch
// check is what stops that pending start from spawning ffmpeg afterwards and
// leaving a relay running — and a battery camera awake — for nobody.

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const { EventEmitter } = require("node:events");

function fakeProc() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = new EventEmitter();
  proc.kill = () => {};
  proc.unref = () => {};
  return proc;
}

// The stub stays installed for the whole test body: spawnFfmpeg may require
// child_process at call time rather than at load time, and letting a real spawn
// through would start an actual ffmpeg against a made-up URL.
function installSpawnStub() {
  const spawned = [];
  const originalLoad = Module._load;
  Module._load = function patched(request, ...rest) {
    if (request === "child_process") {
      return {
        spawn: (...args) => {
          spawned.push(args);
          return fakeProc();
        },
      };
    }
    return originalLoad.call(this, request, ...rest);
  };

  const modPath = path.resolve(__dirname, "../src/camera/camera-streaming.js");
  delete require.cache[modPath];
  const mod = require(modPath);

  return {
    mod,
    spawned,
    restore() {
      Module._load = originalLoad;
      delete require.cache[modPath];
    },
  };
}

function makeCtx() {
  return {
    _streamAllocProcs: new Map(),
    // Keep the test quick: the real delay is 30s.
    _streamAllocBootDelay: 5,
    deviceManager: {
      api: {
        post: async () => ({
          success: true,
          result: { url: "rtsps://relay.example/v1/cam/stream" },
        }),
      },
    },
  };
}

const CAMERA = {
  id: "tuya-cam-1",
  name: "video peephole camera",
  category: "ksdjml",
  schema: [{ code: "wireless_awake", mode: "rw" }],
  status: {},
};

const noopLog = () => {};

test("a stop during the wake wait cancels the pending allocation", async () => {
  const stub = installSpawnStub();
  try {
    const ctx = makeCtx();
    const pending = stub.mod.startStreamAllocation(
      "doimus-cam",
      CAMERA,
      ctx,
      noopLog,
      {},
    );

    // Let it get past the first allocation and into the boot delay, then stop.
    await new Promise((r) => setTimeout(r, 2));
    stub.mod.stopStreamAllocation("doimus-cam", ctx, noopLog);

    await pending;

    assert.equal(
      stub.spawned.length,
      0,
      "ffmpeg must not be spawned once the allocation was stopped",
    );
  } finally {
    stub.restore();
  }
});

test("a camera with no DP 149 skips the awake wait entirely", async () => {
  const stub = installSpawnStub();
  try {
    const ctx = makeCtx();
    const magicS1 = {
      id: "tuya-magic-s1",
      name: "Magic S1",
      category: "mobilecam",
      schema: [{ code: "basic_private", mode: "rw" }, { code: "laser_pointer", mode: "ro" }],
      status: [],
    };
    const logs = [];
    const how = await stub.mod.waitForAwake(
      ctx, "doimus-cam", magicS1, (level, msg) => logs.push(msg), "Magic S1", 120000,
    );
    assert.equal(how, "unsupported");
    assert.equal(ctx._awakeWaiters, undefined, "no waiter was registered");
    assert.match(logs.join("\n"), /no DP 149 awake flag/);
  } finally {
    stub.restore();
  }
});
