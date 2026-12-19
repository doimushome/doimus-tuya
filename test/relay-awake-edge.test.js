"use strict";

// A relay URL allocated while the peephole is asleep is dead. The allocation
// must re-issue it on the camera's own DP 149 asleep→awake edge — but only
// while a viewer is actually waiting, and it must not spawn ffmpeg before the
// camera is awake (nor after a stop).

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeProc() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = new EventEmitter();
  proc.kill = () => {};
  proc.unref = () => {};
  return proc;
}

// spawnFfmpeg requires child_process at call time; keep the stub installed for
// the whole test so a real ffmpeg is never spawned against a made-up URL.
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

function makeCtx(urls) {
  const posts = [];
  return {
    posts,
    ctx: {
      _streamAllocProcs: new Map(),
      _streamAllocBootDelay: 5,
      deviceManager: {
        api: {
          tokenInfo: { uid: "uid-1" },
          post: async (_path, params) => {
            posts.push(params);
            const url = urls[posts.length - 1] || urls[urls.length - 1];
            return { success: true, result: { url, stream_id: `s${posts.length}` } };
          },
        },
      },
    },
  };
}

const asleepCamera = () => ({
  id: "tuya-cam-1",
  name: "video peephole camera",
  category: "ksdjml",
  // The peephole's model carries DP 149 even though its specs response is empty.
  schema: [{ code: "wireless_awake", mode: "rw" }],
  status: [],
});
const noopLog = () => {};

test("startStreamAllocation re-allocates on the awake edge and spawns ffmpeg once", async (t) => {
  const stub = installSpawnStub();
  t.after(() => stub.restore());

  const { ctx, posts } = makeCtx(["rtsps://relay/asleep", "rtsps://relay/awake"]);
  const pending = stub.mod.startStreamAllocation(
    "d1",
    asleepCamera(),
    ctx,
    noopLog,
    {},
  );

  await delay(20);
  assert.equal(posts.length, 1, "only the initial allocation while asleep");
  assert.equal(
    ctx._awakeWaiters.get("d1").length,
    1,
    "a viewer is registered waiting for the awake edge",
  );
  assert.equal(stub.spawned.length, 0, "no ffmpeg before the camera is awake");

  // The camera reports DP 149 wireless_awake=true.
  assert.equal(
    stub.mod.notifyCameraAwake(ctx, "d1", noopLog),
    true,
    "the awake edge releases the waiting allocation",
  );
  await pending;

  assert.equal(posts.length, 2, "the URL is re-allocated on the awake edge");
  assert.equal(stub.spawned.length, 1, "ffmpeg starts exactly once");
  assert.ok(
    stub.spawned[0][1].includes("rtsps://relay/awake"),
    "ffmpeg is given the fresh awake URL, not the asleep placeholder",
  );
});

test("an awake edge with no waiting viewer does not re-allocate", (t) => {
  const stub = installSpawnStub();
  t.after(() => stub.restore());

  const { ctx } = makeCtx(["rtsps://relay/asleep"]);
  assert.equal(
    stub.mod.notifyCameraAwake(ctx, "d1", noopLog),
    false,
    "no waiter means no re-allocation",
  );
});

test("notifyCameraAwake releases a waiter only once", async (t) => {
  const stub = installSpawnStub();
  t.after(() => stub.restore());

  const { ctx } = makeCtx(["rtsps://relay/asleep"]);
  const waiting = stub.mod.waitForAwake(
    ctx,
    "d1",
    asleepCamera(),
    noopLog,
    "cam",
    5000,
  );
  assert.equal(stub.mod.notifyCameraAwake(ctx, "d1", noopLog), true);
  assert.equal(
    stub.mod.notifyCameraAwake(ctx, "d1", noopLog),
    false,
    "the waiter is gone after the first release",
  );
  assert.equal(await waiting, "awake");
});

test("waitForAwake resolves immediately when the camera is already awake", async (t) => {
  const stub = installSpawnStub();
  t.after(() => stub.restore());

  const { ctx } = makeCtx([]);
  const cam = asleepCamera();
  cam.status = [{ code: "wireless_awake", value: true }];
  assert.equal(
    await stub.mod.waitForAwake(ctx, "d1", cam, noopLog, "cam", 5000),
    "already-awake",
  );
});

test("cancelling the awake wait releases it as cancelled", async (t) => {
  const stub = installSpawnStub();
  t.after(() => stub.restore());

  const { ctx } = makeCtx([]);
  const waiting = stub.mod.waitForAwake(
    ctx,
    "d1",
    asleepCamera(),
    noopLog,
    "cam",
    5000,
  );
  stub.mod.cancelAwakeWaiters(ctx, "d1");
  assert.equal(await waiting, "cancelled");
});

test("a stop during the awake wait leaves no ffmpeg and no waiter", async (t) => {
  const stub = installSpawnStub();
  t.after(() => stub.restore());

  const { ctx } = makeCtx(["rtsps://relay/asleep", "rtsps://relay/awake"]);
  const pending = stub.mod.startStreamAllocation(
    "d1",
    asleepCamera(),
    ctx,
    noopLog,
    {},
  );
  await delay(20);
  stub.mod.stopStreamAllocation("d1", ctx, noopLog);
  await pending;

  assert.equal(stub.spawned.length, 0, "a stopped allocation never spawns ffmpeg");
  assert.equal(
    stub.mod.notifyCameraAwake(ctx, "d1", noopLog),
    false,
    "the stopped allocation left no waiter behind",
  );
});
