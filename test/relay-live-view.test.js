"use strict";

// A battery camera never answers WebRTC, so the app asks for the hub relay with
// action:"relay_start". These tests pin the guarantee behind that path: it wakes
// the camera (via the OpenAPI IPC-broker keep-awake) and starts the stream
// allocation without ever constructing a WebRTCSignaling client, and relay_stop
// tears the allocation down again.

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

// Default: P2P dials fail (as on a camera with no known LAN address), so the
// legacy assertions about the cloud-relay fallback keep holding. Tests that
// exercise the LAN-preferred order flip this.
const stubState = { p2pResult: false };

function withStubbedDeps() {
  const calls = {
    allocated: [], stopped: [], wakes: [], brokersEnded: 0,
    p2pStarted: [], p2pStopped: [],
  };
  const stubs = {
    "../camera/camera-streaming": {
      startStreamAllocation: async (doimusID) => {
        calls.allocated.push(doimusID);
      },
      stopStreamAllocation: (doimusID) => {
        calls.stopped.push(doimusID);
      },
      startP2P: async (doimusID) => {
        calls.p2pStarted.push(doimusID);
        return stubState.p2pResult;
      },
      stopP2P: (doimusID) => {
        calls.p2pStopped.push(doimusID);
      },
      // The relay waits for the camera's DP 149 awake edge before it dials.
      // The fixture's camera reports awake, so the wait returns at once.
      waitForAwake: async (ctx, doimusID, tuyaDevice) =>
        (tuyaDevice.status || []).some(
          (s) => s.code === "wireless_awake" && s.value,
        )
          ? "already-awake"
          : "timeout",
    },
    // Constructing a signalling client on the relay path is the bug these tests
    // exist to catch, so make it loud rather than silent.
    "../camera/WebRTCSignaling": class {
      constructor() {
        throw new Error(
          "WebRTCSignaling must not be constructed for a relay camera",
        );
      }
    },
    // The relay must wake over the OpenAPI IPC broker, not the
    // sharing broker. Track what it publishes.
    "../camera/openapi-wake": {
      OpenApiWake: class {
        constructor(api, log) {
          this.api = api;
          this.log = log;
          this.ended = false;
        }
        async connect() {}
        sendWake(deviceId, localKey) {
          calls.wakes.push({ deviceId, localKey });
        }
        end() {
          this.ended = true;
          calls.brokersEnded++;
        }
      },
    },
  };

  const originalLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) {
      return stubs[request];
    }
    return originalLoad.apply(this, arguments);
  };

  const modPath = path.resolve(__dirname, "../src/shared/handlers.js");
  const wakePath = path.resolve(__dirname, "../src/camera/openapi-wake.js");
  delete require.cache[modPath];
  delete require.cache[wakePath];
  try {
    return { handlers: require(modPath), calls };
  } finally {
    Module._load = originalLoad;
    delete require.cache[modPath];
    delete require.cache[wakePath];
  }
}

// The real peephole: category ksdjml, no datapoints exposed at all.
// DP 149 says awake so waitForAwake returns immediately (the original
// fixtures sat through its 30s timeout each time).
const DEVICE = {
  id: "tuya-dev-1",
  name: "video peephole camera",
  category: "ksdjml",
  schema: [],
  status: [{ code: "wireless_awake", value: true }],
  local_key: "test-local-key",
};

function makeCtx() {
  return {
    _webrtcClients: new Map(),
  };
}

// The device manager whose .api is the OpenAPI client — the same
// object WebRTCSignaling is constructed from on the WebRTC path.
function makeDm() {
  return { api: { tokenInfo: { uid: "uid-1" } } };
}

function makeApi() {
  const signals = [];
  return {
    signals,
    sendWebrtcSignaling: (deviceId, payload) => signals.push({ deviceId, payload }),
  };
}

const noopLog = () => {};

test("relay_start allocates without creating a WebRTC client", async () => {
  const { handlers, calls } = withStubbedDeps();
  const ctx = makeCtx();
  const api = makeApi();

  await handlers.handleWebRTCCommand(
    "doimus-dev-1",
    { action: "relay_start" },
    DEVICE,
    ctx,
    makeDm(),
    api,
    noopLog,
  );

  assert.deepEqual(calls.allocated, ["doimus-dev-1"], "the relay must be started");
  assert.equal(ctx._webrtcClients.size, 0, "no WebRTC client may be tracked");
  assert.deepEqual(api.signals, [], "no signalling may be sent to the app");
});

test("relay_start wakes the camera over the OpenAPI IPC broker", async () => {
  const { handlers, calls } = withStubbedDeps();
  const ctx = makeCtx();
  const api = makeApi();

  await handlers.handleWebRTCCommand(
    "doimus-dev-1",
    { action: "relay_start" },
    DEVICE,
    ctx,
    makeDm(),
    api,
    noopLog,
  );

  // The first tick fires immediately: the wake is out before the
  // 5s interval, with the camera's own id and local key. Later
  // interval ticks may add more; the first one is what matters.
  assert.deepEqual(
    calls.wakes.shift(),
    { deviceId: "tuya-dev-1", localKey: "test-local-key" },
  );
});

test("a LAN-reachable camera streams over P2P, never through the relay", async () => {
  stubState.p2pResult = true;
  try {
    const { handlers, calls } = withStubbedDeps();
    const ctx = makeCtx();
    const api = makeApi();

    await handlers.handleWebRTCCommand(
      "doimus-dev-1",
      { action: "relay_start" },
      DEVICE,
      ctx,
      makeDm(),
      api,
      noopLog,
    );

    assert.deepEqual(calls.p2pStarted, ["doimus-dev-1"], "the LAN dial must run");
    assert.deepEqual(
      calls.allocated,
      [],
      "no cloud relay may be allocated when the P2P tunnel connects",
    );
  } finally {
    stubState.p2pResult = false;
  }
});

test("the P2P dial failing falls back to the cloud relay", async () => {
  stubState.p2pResult = false;
  const { handlers, calls } = withStubbedDeps();
  const ctx = makeCtx();
  const api = makeApi();

  await handlers.handleWebRTCCommand(
    "doimus-dev-1",
    { action: "relay_start" },
    DEVICE,
    ctx,
    makeDm(),
    api,
    noopLog,
  );

  assert.deepEqual(calls.p2pStarted, ["doimus-dev-1"]);
  assert.deepEqual(calls.allocated, ["doimus-dev-1"], "the relay must take over");
});

test("relay_stop stops the allocation and releases the wake broker", async () => {
  const { handlers, calls } = withStubbedDeps();
  const ctx = makeCtx();
  const api = makeApi();

  await handlers.handleWebRTCCommand(
    "doimus-dev-1",
    { action: "relay_start" },
    DEVICE,
    ctx,
    makeDm(),
    api,
    noopLog,
  );
  await handlers.handleWebRTCCommand(
    "doimus-dev-1",
    { action: "relay_stop" },
    DEVICE,
    ctx,
    makeDm(),
    api,
    noopLog,
  );

  assert.deepEqual(calls.stopped, ["doimus-dev-1"], "the relay must be stopped");
  assert.deepEqual(calls.p2pStopped, ["doimus-dev-1"], "the P2P tunnel must be stopped too");
  assert.equal(ctx._webrtcClients.size, 0);
  // Last viewer gone: the IPC wake link must not linger.
  assert.equal(calls.brokersEnded, 1, "the wake broker must be released");
});

test("a relay camera still stops on the disconnect event", async () => {
  // The app sends event:"disconnect" when a session ends; the relay must not be
  // left running, streaming frames at a battery camera that should be asleep.
  const { handlers, calls } = withStubbedDeps();
  const ctx = makeCtx();
  const api = makeApi();

  await handlers.handleWebRTCCommand(
    "doimus-dev-1",
    { event: "relay_start" },
    DEVICE,
    ctx,
    makeDm(),
    api,
    noopLog,
  );
  await handlers.handleWebRTCCommand(
    "doimus-dev-1",
    { ...{ event: "stream_idle" } },
    DEVICE,
    ctx,
    makeDm(),
    api,
    noopLog,
  );

  assert.deepEqual(calls.allocated, ["doimus-dev-1"]);
  assert.deepEqual(calls.stopped, ["doimus-dev-1"], "idle must stop the relay");
  assert.equal(calls.brokersEnded, 1, "idle must release the wake broker");
});
