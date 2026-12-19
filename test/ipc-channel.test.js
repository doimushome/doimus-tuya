"use strict";

// The IPC channel must never go silently dead. A broker/session failure, a
// refused subscribe or a channel that stops delivering must be logged at ERROR
// and raised as a user-visible plugin warning, and the hub must retry with
// backoff and re-subscribe — not sit there looking exactly like a sleeping
// camera.

const test = require("node:test");
const assert = require("node:assert/strict");

const { IpcStatusHub } = require("../src/camera/ipc-status");

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for condition");
    await delay(2);
  }
}

/**
 * Run the watchdog for an exact number of unhealthy ticks, then stop it. The
 * tick count comes from the ERROR log, so the assertion cannot race a later
 * interval firing after the test has taken its snapshot.
 */
function stopWatchdogAfterTicks(h, count) {
  const realLog = h.hub.log;
  let seen = 0;
  h.hub.log = (lvl, msg) => {
    realLog(lvl, msg);
    if (lvl !== "error" || !/channel unhealthy/.test(msg)) return;
    seen += 1;
    if (seen >= count && h.hub._watchdogTimer) {
      clearInterval(h.hub._watchdogTimer);
      h.hub._watchdogTimer = null;
    }
  };
  return () => seen;
}

/** A healthy, subscribed hub whose reconnect timer is a counting stub. */
async function healthyHubWithWatchdog(options) {
  const h = makeHarness({
    resolve: okBroker,
    options: { ipcWatchdogMs: 12, ...(options || {}) },
  });
  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(5);
  assert.equal(h.hub.status.state, "subscribed");

  let reconnects = 0;
  h.hub._scheduleReconnect = () => {
    reconnects += 1;
  };
  return { ...h, reconnects: () => reconnects };
}

class FakeMqttClient {
  constructor(url, opts) {
    this.url = url;
    this.opts = opts;
    this.handlers = {};
    this.published = [];
    this.subs = [];
    this.ended = false;
    this.connected = false;
    this.failSubscribe = false;
  }
  on(ev, fn) {
    this.handlers[ev] = fn;
  }
  subscribe(topic, opts, cb) {
    this.subs.push(topic);
    if (this.failSubscribe) {
      cb(new Error("not authorized"));
      return;
    }
    cb(null, [{ topic, qos: 1 }]);
  }
  publish(topic) {
    this.published.push(topic);
  }
  end() {
    this.ended = true;
    this.connected = false;
  }
  emit(ev, ...args) {
    if (this.handlers[ev]) this.handlers[ev](...args);
  }
  fireConnect() {
    this.connected = true;
    this.emit("connect");
  }
}

function makeHarness({ resolve, devices, options }) {
  const clients = [];
  const logs = [];
  const warnings = [];
  const devs = devices || [
    { id: "cam1", name: "peephole", local_key: "00112233" },
  ];
  const hub = new IpcStatusHub(
    {
      ipcSubscribeTimeoutMs: 200,
      ipcReconnectBaseMs: 5,
      ipcReconnectMaxMs: 20,
      ipcWatchdogMs: 60000,
      ipcRefreshMs: 60000,
      ...(options || {}),
    },
    { getDevice: (id) => devs.find((d) => d.id === id), emit: () => {} },
    { endpoint: "https://openapi.tuyaeu.com" },
    (lvl, msg) => logs.push({ lvl, msg }),
    null,
    { reportWarning: (c, m) => warnings.push({ c, m }) },
  );
  hub.mqttFactory = () => ({
    connect: (url, opts) => {
      const c = new FakeMqttClient(url, opts);
      clients.push(c);
      return c;
    },
  });
  hub._sharingBroker = resolve;
  return { hub, clients, logs, warnings, devices: devs };
}

const okBroker = async () => ({
  url: "mqtts://m1.tuyaeu.com:8883",
  clientId: "c1",
  username: "user",
  password: "p",
  devTopic: "cloud/device/{devId}/in/00000000000000000000000000000000",
  ownerTopic: "cloud/group/{ownerId}/in",
});

test("healthy start verifies the subscription (not assumed)", async () => {
  const h = makeHarness({ resolve: okBroker });
  await h.hub.start(h.devices);
  assert.equal(h.clients.length, 1, "one broker client opened");
  h.clients[0].fireConnect();
  await delay(10);

  assert.equal(h.hub.status.state, "subscribed");
  assert.ok(
    h.hub._subscribed.size >= 2,
    "the camera's topic pair is confirmed subscribed",
  );
  assert.ok(
    h.logs.some((l) => l.lvl === "info" && /subscription verified/.test(l.msg)),
    "a successful subscribe callback is logged",
  );
  // A healthy channel raises no fault of its own. It does send a retraction:
  // the host's warning state outlives the process, so a channel that was faulted
  // before a restart needs an explicit clear to stop showing it.
  assert.equal(
    h.warnings.filter((w) => w.c !== "").length,
    0,
    "a healthy channel raises no warning of its own",
  );
  h.hub.stop();
});

test("a broker/session failure is loud (ERROR + warning) and retries", async () => {
  let calls = 0;
  const h = makeHarness({
    resolve: async () => {
      calls += 1;
      return null;
    },
  });
  await h.hub.start(h.devices);

  assert.ok(
    h.logs.some((l) => l.lvl === "error" && /could not be resolved/.test(l.msg)),
    "the failure is logged at ERROR, not debug",
  );
  assert.ok(
    h.warnings.some((w) => w.c === "tuya_camera_ipc_down"),
    "a user-visible warning is raised",
  );
  assert.ok(h.hub._reconnectTimer, "a retry is scheduled");

  const before = calls;
  await delay(40);
  assert.ok(calls > before, "the hub keeps retrying the session/broker");
  h.hub.stop();
});

test("a refused subscribe is loud and rebuilds the client", async () => {
  const h = makeHarness({ resolve: okBroker });
  await h.hub.start(h.devices);
  h.clients[0].failSubscribe = true;
  h.clients[0].fireConnect();
  await delay(10);

  assert.ok(
    h.logs.some((l) => l.lvl === "error" && /subscribe .*failed/.test(l.msg)),
    "the rejected subscribe is logged at ERROR",
  );
  assert.ok(h.warnings.some((w) => w.c === "tuya_camera_ipc_down"));

  await delay(40);
  assert.ok(h.clients.length >= 2, "a fresh client is opened after the failure");
  h.hub.stop();
});

test("connected but never subscribed trips the subscribe timeout", async () => {
  const h = makeHarness({ resolve: okBroker });
  // Never fire "connect": the subscription is never confirmed.
  await h.hub.start(h.devices);
  await delay(260);

  assert.ok(
    h.logs.some(
      (l) => l.lvl === "error" && /subscription\(s\) succeeded within/.test(l.msg),
    ),
    "a connected-but-unsubscribed client is treated as failed",
  );
  assert.ok(h.warnings.some((w) => w.c === "tuya_camera_ipc_down"));
  h.hub.stop();
});

test("a recovered channel retracts its warning", async () => {
  const h = makeHarness({ resolve: okBroker });
  await h.hub.start(h.devices);

  // First connect refuses the subscribe → loud warning + rebuild.
  h.clients[0].failSubscribe = true;
  h.clients[0].fireConnect();
  await delay(30);
  assert.ok(
    h.warnings.some((w) => w.c === "tuya_camera_ipc_down"),
    "the failure warned",
  );

  // The rebuild opened a fresh client; let it subscribe cleanly.
  assert.ok(h.clients.length >= 2, "a fresh client was opened");
  const fresh = h.clients[h.clients.length - 1];
  fresh.failSubscribe = false;
  fresh.fireConnect();
  await delay(10);

  assert.ok(
    h.warnings.some((w) => w.c === "" && w.m === ""),
    "the warning is cleared once the channel heals",
  );
  h.hub.stop();
});

test("one unhealthy watchdog tick reconnects but raises no IPC-down warning", async () => {
  const h = await healthyHubWithWatchdog();
  const ticks = stopWatchdogAfterTicks(h, 1);
  h.clients[0].connected = false;

  await waitFor(() => ticks() === 1);

  assert.equal(
    h.reconnects(),
    1,
    "reconnection still starts on the very first unhealthy tick",
  );
  assert.equal(
    h.warnings.filter((w) => w.c === "tuya_camera_ipc_down").length,
    0,
    "a tick inside a normal reconnect gap is not an outage",
  );
  assert.equal(h.hub._unhealthyTicks, 1, "the fault is latched, not acted on yet");
  assert.ok(
    h.logs.some(
      (l) =>
        l.lvl === "error" &&
        /channel unhealthy \(connected=false, subscribed=2\/2\)/.test(l.msg),
    ),
    "the connected/subscribed detail stays in the ERROR log",
  );
  h.hub.stop();
});

test("sustained watchdog ticks raise exactly one stable IPC-down warning", async () => {
  const h = await healthyHubWithWatchdog();
  const ticks = stopWatchdogAfterTicks(h, 3);
  h.clients[0].connected = false;

  await waitFor(() => ticks() === 3);

  const down = h.warnings.filter((w) => w.c === "tuya_camera_ipc_down");
  assert.equal(down.length, 1, "three unhealthy ticks produce one warning, not three");
  assert.equal(h.reconnects(), 3, "each unhealthy tick still starts a reconnect attempt");
  assert.doesNotMatch(
    down[0].m,
    /connected=|subscribed=|\d+\/\d+/,
    "no changing counts in the warning text — the hub can dedup it",
  );
  h.hub.stop();
});

test("a verified subscribe clears a sustained warning and resets the latch", async () => {
  const h = await healthyHubWithWatchdog();
  const ticks = stopWatchdogAfterTicks(h, 2);
  h.clients[0].connected = false;
  await waitFor(() => ticks() === 2);
  assert.equal(h.warnings.filter((w) => w.c === "tuya_camera_ipc_down").length, 1);

  // The same client comes back; a verified subscribe is the recovery signal.
  h.clients[0].connected = true;
  h.clients[0].fireConnect();
  await delay(5);

  assert.ok(
    h.warnings.some((w) => w.c === "" && w.m === ""),
    "the host is told to retract the fault",
  );
  assert.equal(h.hub._warned.has("tuya_camera_ipc_down"), false);
  assert.equal(h.hub._unhealthySince, null, "the episode latch was reset");
  assert.equal(h.hub._unhealthyTicks, 0);
  assert.equal(h.hub._unhealthyWarned, false);
  h.hub.stop();
});

test("a late subscribe ack from a replaced client cannot clear a live warning", async () => {
  const h = makeHarness({ resolve: okBroker });
  await h.hub.start(h.devices);
  const stale = h.clients[0];
  const lateAcks = [];
  stale.subscribe = (topic, opts, cb) => {
    lateAcks.push(cb);
  };
  stale.fireConnect();
  await delay(5);
  assert.equal(lateAcks.length, 2, "both subscribe acks are still in flight");
  assert.equal(h.hub._subscribed.size, 0);

  // The client is replaced while those acks are pending.
  h.hub._rebuild("test: replacing the client");
  await delay(5);
  const fresh = h.clients[h.clients.length - 1];
  assert.notEqual(h.hub.client, stale);
  assert.equal(h.hub.client, fresh);
  assert.equal(h.hub._connecting, true, "the fresh client is still connecting");

  h.hub._loud("channel unhealthy (connected=false, subscribed=0/2)");
  const clearsBefore = h.warnings.filter((w) => w.c === "").length;

  stale.fireConnect(); // late connect event from the discarded client
  lateAcks.forEach((cb) => cb(null)); // ...and its late subscribe acks

  assert.equal(h.hub._connecting, true, "a stale connect cannot claim the live client");
  assert.equal(lateAcks.length, 2, "a stale connect did not resubscribe the old client");
  assert.equal(h.hub._subscribed.size, 0, "late acks did not inflate the live topic set");
  assert.equal(
    h.warnings.filter((w) => w.c === "").length,
    clearsBefore,
    "late acks did not retract the warning",
  );
  assert.ok(h.hub._warned.has("tuya_camera_ipc_down"), "the fault is still reported");
  h.hub.stop();
});

test("a hub with no Device Sharing transport fails loudly, not silently", async () => {
  // The 72h app gateway was the second transport and the fallback
  // for this case. With it retired there is nothing to fall back
  // to, so the only honest behavior is to say so at ERROR and
  // raise the warning — a silent start would look exactly like a
  // camera that is simply asleep.
  const h = makeHarness({ resolve: null });
  await h.hub.start(h.devices);

  assert.equal(h.clients.length, 0, "no broker client is opened");
  assert.ok(
    h.logs.some((l) => l.lvl === "error" && /not set up/.test(l.msg)),
    "the missing transport is logged at ERROR",
  );
  assert.ok(
    h.warnings.some((w) => w.c === "tuya_camera_ipc_down"),
    "a user-visible warning is raised",
  );
  h.hub.stop();
});

test("a healthy reconnect retracts a warning left by a previous process", async () => {
  // The host persists a warning across restarts, so a channel that was faulted
  // when the plugin last stopped still shows that fault after a restart — even
  // though this hub instance raised nothing and its in-memory record is empty.
  // Guarding the retraction on "did I raise one?" therefore left a stale fault
  // on a channel that had come back healthy, which is what a working peephole
  // showing tuya_camera_ipc_down actually was.
  const h = makeHarness({ resolve: okBroker });
  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(10);

  assert.equal(
    h.hub._warned.size,
    0,
    "this process never raised a warning itself",
  );
  // The retraction is what matters: it is the only thing that clears the
  // host's persisted state, and it must fire on a plain healthy start.
  assert.ok(
    h.warnings.some((w) => w.c === "" && w.m === ""),
    "a healthy channel clears whatever the host was still showing",
  );
  h.hub.stop();
});

test("a verified subscribe does not reset the backoff — that is what looped", async () => {
  // The loop this pins: subscribe verified → reset backoff → 5s later the
  // forced teardown fires close → retry re-subscribes → reset again, forever.
  // Measured on the hub at 176 reconnects in one 15-minute window, each
  // re-minting broker credentials against a 72h session.
  const h = makeHarness({ resolve: okBroker });
  await h.hub.start(h.devices);

  h.hub._backoffAttempt = 4;
  h.clients[0].fireConnect();
  await delay(10);

  assert.equal(h.hub.status.state, "subscribed");
  assert.equal(
    h.hub._backoffAttempt,
    4,
    "a good subscription does not vouch for a connection that keeps dropping",
  );
  h.hub.stop();
});

test("a connection that holds past the stability window resets the backoff", async () => {
  const h = makeHarness({ resolve: okBroker, options: { ipcStableConnMs: 60 } });
  await h.hub.start(h.devices);

  h.hub._backoffAttempt = 4;
  h.clients[0].fireConnect();
  await delay(10);
  assert.equal(h.hub._backoffAttempt, 4, "not yet — it has only just subscribed");

  await delay(90);
  assert.equal(
    h.hub._backoffAttempt,
    0,
    "a connection that survived the window earns a clean slate",
  );
  h.hub.stop();
});

test("a dropped connection's pending stability check never resets the backoff", async () => {
  const h = makeHarness({ resolve: okBroker, options: { ipcStableConnMs: 60 } });
  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(10);

  h.hub._backoffAttempt = 3;
  // The connection dies while the check is pending; the timer belongs to a
  // socket that no longer exists and must not vouch for anything.
  h.clients[0].emit("close");
  // The scheduled retry increments the backoff on its way past.
  await delay(20);
  const afterRetry = h.hub._backoffAttempt;
  assert.ok(afterRetry > 3, "the retry escalated the backoff");

  await delay(90);
  assert.equal(
    h.hub._backoffAttempt,
    afterRetry,
    "the dead connection's pending timer was cancelled, not honoured",
  );
  h.hub.stop();
});

test("a flapping broker escalates the backoff instead of hammering at 5s", async () => {
  const h = makeHarness({ resolve: okBroker });
  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(10);

  // Each connect→close pair is one flap. Without the reset the delay would
  // stay at 5ms forever; the point is that it climbs.
  const delays = [];
  for (let i = 0; i < 4; i++) {
    const client = h.clients[h.clients.length - 1];
    client.emit("close");
    await delay(12);
    const c = h.clients[h.clients.length - 1];
    if (c) {
      c.fireConnect();
      await delay(6);
    }
    delays.push(h.hub._backoffAttempt);
  }

  assert.ok(
    Math.max(...delays) > 1,
    `the attempt count must climb, saw [${delays}]`,
  );
  h.hub.stop();
});

test("a dropped broker connection reconnects with a fresh client", async () => {
  const h = makeHarness({ resolve: okBroker });
  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(5);
  assert.ok(h.hub._subscribed.size >= 2);

  h.clients[0].emit("close");
  await delay(40);

  assert.ok(h.clients.length >= 2, "the closed client is replaced, not left dead");
  const fresh = h.clients[h.clients.length - 1];
  fresh.fireConnect();
  await delay(10);
  assert.ok(h.hub._subscribed.size >= 2, "and it resubscribed the topic pair");
  h.hub.stop();
});

test("stop() tears the client and every timer down", async () => {
  const h = makeHarness({ resolve: okBroker });
  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(5);

  h.hub.stop();

  assert.ok(h.clients[0].ended, "the mqtt client is ended on stop");
  assert.equal(h.hub._reconnectTimer, null);
  assert.equal(h.hub._watchdogTimer, null);
  assert.equal(h.hub._refreshTimer, null);
});

// ---------------------------------------------------------------------------
// Device Sharing transport
// ---------------------------------------------------------------------------

// The broker and topic template shape read from a live account on 2026-10-05.
// The client id and per-account topic hash below are synthetic stand-ins.
const SHARING_BROKER = {
  url: "ssl://m1.tuyaeu.com:8883",
  clientId: "cloud_00000000000000000000000000000000",
  username: "user",
  password: "p",
  devTopic: "cloud/device/{devId}/in/00000000000000000000000000000000",
  ownerTopic: "cloud/group/{ownerId}/in",
};

/**
 * A stub standing in for SharingClient: just enough of the surface IpcStatusHub
 * touches (`needsRefresh`, `refreshAccessToken`, `loggedIn`, `tokenInfo`).
 */
function fakeSharingClient({ needsRefresh = true, refreshOk = true } = {}) {
  return {
    userCode: "UC_TEST_01",
    loggedIn: true,
    needsRefresh,
    tokenInfo: { access_token: "AT", refresh_token: "RT", uid: "eu17", expireAt: Date.now() + 7_200_000 },
    refreshCalls: 0,
    async refreshAccessToken() {
      this.refreshCalls += 1;
      if (refreshOk) this.tokenInfo.expireAt = Date.now() + 7_200_000;
      return refreshOk;
    },
  };
}

function makeSharingHarness(client, options) {
  const h = makeHarness({ resolve: async () => SHARING_BROKER });
  h.hub._sharingClient = client;
  h.hub._sharingBroker = async () => SHARING_BROKER;
  if (options) Object.assign(h.hub.options, options);
  return h;
}

test("sharing subscribes to both suffixes from the server template", async () => {
  const client = fakeSharingClient({ needsRefresh: false });
  const h = makeSharingHarness(client);
  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(10);

  const base = SHARING_BROKER.devTopic.replace("{devId}", "cam1");
  assert.deepEqual(h.clients[0].subs.slice().sort(), [`${base}/pen`, `${base}/sta`].sort());
  assert.equal(h.hub.status.state, "subscribed");
  h.hub.stop();
});

test("sharing connects with the server's own clientId, not a derived web_msid", async () => {
  // System A derives `web_{msid}`; System B hands over a real clientId, and
  // deriving one here is what would get the connection refused.
  const h = makeSharingHarness(fakeSharingClient({ needsRefresh: false }));
  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(10);

  assert.equal(h.clients[0].opts.clientId, SHARING_BROKER.clientId);
  assert.equal(h.clients[0].opts.username, SHARING_BROKER.username);
  assert.ok(!String(h.clients[0].opts.clientId).startsWith("web_"));
  h.hub.stop();
});

test("a sharing frame on the subscribed topic reaches the device", async () => {
  const h = makeSharingHarness(fakeSharingClient({ needsRefresh: false }));
  const seen = [];
  h.hub.dm.getDevice = (id) => ({ id, name: "peephole", local_key: "00112233", status: [] });
  h.hub.dm.emit = (evt, device, items) => seen.push({ evt, items });

  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(10);

  const base = SHARING_BROKER.devTopic.replace("{devId}", "cam1");
  h.clients[0].emit("message", `${base}/pen`, Buffer.from(JSON.stringify({
    protocol: 4,
    data: { devId: "cam1", status: [{ dpId: 145, t: 1, value: 64 }] },
    t: 1,
  })));
  await delay(10);

  assert.equal(seen.length, 1, "the frame was not silently dropped");
  assert.deepEqual(seen[0].items, [{ code: "wireless_electricity", value: 64 }]);
  h.hub.stop();
});

test("a failed token refresh is reported, not swallowed", async () => {
  const client = fakeSharingClient({ needsRefresh: true, refreshOk: false });
  const h = makeSharingHarness(client);

  await h.hub._refreshSharingToken();

  assert.equal(client.refreshCalls, 1);
  const warned = h.warnings.filter((w) => w.c === "tuya_camera_ipc_refresh_failed");
  assert.equal(warned.length, 1, "exactly one refresh-failure warning");
  assert.match(warned[0].m, /renewed automatically/i);
  // It must NOT point at the app-gateway QR action: a sharing credential is
  // renewed, not re-scanned, and telling the user to go re-link teaches the
  // exact 3-day reflex this transport exists to remove. The escape hatch is
  // tuya.sharing.start, and only after retries have genuinely failed.
  assert.doesNotMatch(warned[0].m, /tuya\.applink\.start/);
  assert.match(warned[0].m, /tuya\.sharing\.start/);
  assert.match(warned[0].m, /no action is needed/i);
});

test("a healthy token is left alone and a previous failure is retracted", async () => {
  const client = fakeSharingClient({ needsRefresh: false });
  const h = makeSharingHarness(client);

  // Pretend a previous tick raised the failure.
  h.hub._warned.add("tuya_camera_ipc_refresh_failed");
  await h.hub._refreshSharingToken();

  assert.equal(client.refreshCalls, 0, "nothing to do while the token is fresh");
  const cleared = h.warnings.filter((w) => w.c === "" && w.m === "");
  assert.equal(cleared.length, 1, "the stale failure warning was retracted");
});

test("a successful refresh persists the rotated token", async () => {
  const client = fakeSharingClient({ needsRefresh: true, refreshOk: true });
  const h = makeSharingHarness(client);
  let persisted = null;
  h.hub._onSharingToken = (c) => {
    persisted = c.tokenInfo;
  };

  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(10);
  await h.hub._refreshSharingToken();

  assert.equal(client.refreshCalls, 1);
  assert.ok(persisted, "the rotated pair was handed back for persistence");
  assert.equal(persisted.refresh_token, "RT");
});

test("the token refresh timer is scheduled and torn down with the rest", async () => {
  const h = makeSharingHarness(fakeSharingClient({ needsRefresh: false }), {
    tokenRefreshMs: 30,
  });
  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(10);

  assert.ok(h.hub._tokenTimer, "the sharing path schedules a token refresh");
  h.hub.stop();
  assert.equal(h.hub._tokenTimer, null, "and stop() clears it");
});

test("the hub never publishes to the broker — the capture is read-only", async () => {
  // The app-gateway wake (`m/w/{devId}`) is gone with the 72h
  // transport, and the live run showed the peephole reports its
  // whole DP map unprompted anyway, so the hub has no reason to
  // publish anything at all.
  const h = makeSharingHarness(fakeSharingClient({ needsRefresh: false }));
  h.hub.dm.getDevice = (id) => ({ id, name: "peephole", local_key: "00112233" });

  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(10);

  assert.deepEqual(h.clients[0].published, [], "the hub publishes nothing");
  h.hub.stop();
});

test("the sharing path never warns about an expiry countdown", async () => {
  // The 72h cliff belonged to the app gateway. The sharing
  // token renews itself, so nothing here should ever count down.
  const h = makeSharingHarness(fakeSharingClient({ needsRefresh: false }));
  await h.hub.start(h.devices);
  h.clients[0].fireConnect();
  await delay(10);

  assert.equal(
    h.warnings.filter((w) => w.c === "tuya_camera_ipc_expiring").length,
    0,
    "no expiry countdown under Device Sharing",
  );
  h.hub.stop();
});
