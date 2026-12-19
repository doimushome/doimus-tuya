const crypto = require('crypto');
const dgram = require('dgram');
const os = require('os');
const EventEmitter = require('events');
const { PrefixLogger } = require('../shared/Logger');
const {
  unpackMessage55AA,
  decryptECB,
  decryptGCM,
  encryptGCM,
  stripRetcode,
} = require('./protocol/ProtocolUtilities');

const UDP_KEY = Buffer.from('6c1ec8e2bb9bb59ab50b0daf649b410a', 'hex');
const GCM_DISCOVERY_KEY = crypto.createHash('md5').update('yGAdlopoPVldABfn').digest();
const UDP_PORTS = [6666, 6667, 7000];

// Tinytuya broadcasts REQ_DEVINFO (0x25) to port 7000 to make v3.5 devices
// announce themselves; a plain DP_QUERY gets no reply, and the payload has to
// carry the address the device should answer to.
const REQ_DEVINFO = 0x25;

// A single probe can be missed by a device that is busy; the reference repeats
// it while it listens rather than broadcasting once.
const PROBE_INTERVAL_MS = 6000;

// Once the discovery window is over the LAN is already mapped, so the probe
// only needs to catch a device that turns up later. It drops to this long
// cadence instead of broadcasting every few seconds for as long as the plugin
// lives, and a rediscovery puts it back on the fast interval.
const PROBE_IDLE_INTERVAL_MS = 5 * 60 * 1000;

// The address a device should reply to: the first non-loopback IPv4 interface.
function localIPv4() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      if ((addr.family === 'IPv4' || addr.family === 4) && !addr.internal) {
        return addr.address;
      }
    }
  }
  return '';
}

class TuyaDiscovery extends EventEmitter {
  constructor(log, debug = false) {
    super();
    this.log = new PrefixLogger(log, 'TuyaDiscovery', debug);
    this.debug = debug;
    this.sockets = [];
    this.discovered = new Map();
    this._closed = false;
    this._retryTimer = null;
    this._probeTimer = null;
    // One socket for every probe, created with the run and closed with it. The
    // old code opened a fresh socket per tick and closed it again, so the send
    // path churned a handle every few seconds forever.
    this._probeSocket = null;
    this._probeInterval = PROBE_INTERVAL_MS;
  }

  start() {
    // Rediscovery calls this again on a timer. Without tearing the previous run
    // down first, every pass left its three bound sockets and its probe interval
    // behind — growing without bound for as long as the plugin lived.
    if (this.sockets.length > 0 || this._probeTimer || this._probeSocket) this.stop();
    this._closed = false;
    // A fresh run starts with an empty dedupe set. The manager matches devices
    // by id, so it does not need the set, and keeping it across rediscoveries
    // only grew it — it was never cleared anywhere.
    this.discovered.clear();
    this._probeInterval = PROBE_INTERVAL_MS;
    for (const port of UDP_PORTS) {
      this._createSocket(port);
    }
    this._probeSocket = dgram.createSocket('udp4');
    // The probe must not, by itself, hold the process open — the same property
    // the old transient socket had by being closed on every tick.
    this._probeSocket.unref();
    this._sendV35Probe();
    this._scheduleProbe(PROBE_INTERVAL_MS);
  }

  /**
   * Arm the next probe. A self-scheduling timeout rather than an interval, so
   * the cadence can change from the discovery window's few seconds to the long
   * idle one without tearing the timer down and rebuilding it.
   */
  _scheduleProbe(delayMs) {
    if (this._probeTimer) clearTimeout(this._probeTimer);
    this._probeTimer = setTimeout(() => {
      this._probeTimer = null;
      if (this._closed) return;
      this._sendV35Probe();
      this._scheduleProbe(this._probeInterval);
    }, delayMs);
    // Never hold the process open on a discovery timer.
    this._probeTimer.unref();
  }

  /**
   * The discovery window is over: the LAN has been mapped, so the probe relaxes
   * from every few seconds to a few minutes. A rediscovery restarts it fast.
   */
  backOff() {
    if (this._probeInterval === PROBE_IDLE_INTERVAL_MS) return;
    this._probeInterval = PROBE_IDLE_INTERVAL_MS;
    if (this._probeTimer) this._scheduleProbe(this._probeInterval);
  }

  _createSocket(port) {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    // Registered before it binds. Binding is asynchronous, so a socket that was
    // still binding when `stop()` ran was not in this list and was never closed
    // — every short-lived discovery left its three sockets behind for good.
    this.sockets.push(socket);

    socket.on('message', (msg, rinfo) => {
      this._handleMessage(msg, rinfo);
    });

    socket.on('error', (err) => {
      if (this._closed) return;
      if (err.code === 'EADDRINUSE') {
        this.log.warn(`Port ${port} in use, retrying in 15s...`);
        this._retryTimer = setTimeout(() => {
          if (!this._closed) this._createSocket(port);
        }, 15000);
        return;
      }
      this.log.error(`Socket error on port ${port}: ${err.message}`);
    });

    socket.on('listening', () => {
      // Closing a socket that is still binding does nothing, so a stop() that
      // arrived in between could not release this one — it has to be closed here
      // once it is finally listening.
      if (this._closed) {
        try { socket.close(); } catch (_) { /* already gone */ }
        return;
      }
      this.log.info(`Listening on UDP port ${port}`);
      socket.setBroadcast(true);
    });

    try {
      socket.bind(port, '0.0.0.0');
    } catch (err) {
      this.log.error(`Failed to bind UDP port ${port}: code=${err.code} msg=${err.message}`);
      if (err.code === 'EADDRINUSE') {
        this._retryTimer = setTimeout(() => {
          if (!this._closed) this._createSocket(port);
        }, 15000);
      }
      return;
    }
  }

  _handleMessage(msg, rinfo) {
    if (msg.length < 4) return;

    const prefix = msg.readUInt32BE(0);

    if (prefix === 0x000055AA) {
      this._handleV34Message(msg, rinfo);
    } else if (prefix === 0x00006699) {
      this._handleV35Message(msg, rinfo);
    }
  }

  _handleV34Message(msg, rinfo) {
    // Ports 6666 and 6667 carry the older announcements: a 55AA frame whose
    // payload is either plain JSON (3.1) or AES-ECB under the shared UDP key
    // (3.3). Decrypting the whole frame — header, return code, checksum and
    // all — threw on every real device, so discovery never produced a result.
    const frame = unpackMessage55AA(msg, null);
    if (!frame) return;

    let payload = frame.payload;
    const plaintext = payload.length > 0 && payload[0] === 0x7b;
    if (!plaintext) {
      try {
        payload = decryptECB(payload, UDP_KEY);
      } catch (err) {
        this.log.debug(`v3.3 decrypt failed from ${rinfo.address}: ${err.message}`);
        return;
      }
    }

    this._processDecrypted(payload, rinfo.address, plaintext ? '3.1' : '3.3');
  }

  _handleV35Message(msg, rinfo) {
    const suffix = msg.readUInt32BE(msg.length - 4);
    if (suffix !== 0x00009966) return;

    if (msg.length < 38) return;
    const iv = msg.subarray(18, 30);
    const tag = msg.subarray(msg.length - 20, msg.length - 4);
    const ciphertext = msg.subarray(30, msg.length - 20);

    let decrypted;
    try {
      // The fourteen bytes after the prefix are authenticated into the tag.
      // Without them the tag never matches and every v3.5 announcement is
      // discarded as undecryptable.
      decrypted = decryptGCM(
        ciphertext,
        GCM_DISCOVERY_KEY,
        iv,
        tag,
        msg.subarray(4, 18),
      );
    } catch (err) {
      this.log.debug(`v3.5 decrypt failed from ${rinfo.address}: ${err.message}`);
      return;
    }

    // A return code sits in front of the payload only on some frames; keep it
    // off when what follows it is genuinely the JSON.
    this._processDecrypted(
      stripRetcode(decrypted, true),
      rinfo.address,
      '3.5',
    );
  }

  _processDecrypted(buf, sourceIp, version) {
    const nullIdx = buf.indexOf(0);
    const jsonStr = nullIdx >= 0 ? buf.toString('utf8', 0, nullIdx) : buf.toString('utf8');
    let data;
    try {
      data = JSON.parse(jsonStr);
    } catch (_) {
      return;
    }

    // The phone app announces itself the same way; it is not a device.
    if (data.from === 'app') return;
    if (!data.gwId) return;

    // Where a device can be reached is where the packet came from, not what it
    // claims in the body — the app's own broadcast carries an address too.
    const ip = sourceIp || data.ip;
    if (!ip) return;

    const key = `${data.gwId}:${ip}`;
    if (this.discovered.has(key)) return;
    this.discovered.set(key, { id: data.gwId, ip });

    const result = {
      id: data.gwId,
      ip,
      version: data.version || version,
    };
    if (data.productKey) result.productKey = data.productKey;
    if (data.gwType) result.gwType = data.gwType;

    this.log.info(`Discovered device: id=${result.id} version=${result.version}`);
    this.emit('discover', result);
  }

  _sendV35Probe() {
    if (this._closed || !this._probeSocket) return;
    const packet = this._buildV35Probe();
    // The one socket stays open for the whole run, so a probe no longer creates
    // and closes a handle every tick. Replies are not read here — they arrive on
    // the three bound receiver sockets, exactly as before.
    this._probeSocket.send(packet, 0, packet.length, 7000, '255.255.255.255', (err) => {
      if (err) {
        this.log.debug(`v3.5 probe send error: ${err.message}`);
      } else {
        this.log.debug('Sent v3.5 discovery probe on port 7000');
      }
    });
  }

  _buildV35Probe() {
    const iv = crypto.randomBytes(12);
    const payload = Buffer.from(
      JSON.stringify({ from: 'app', ip: localIPv4() }),
      'utf8',
    );

    const header = Buffer.alloc(18);
    header.writeUInt32BE(0x00006699, 0);
    header.writeUInt16BE(0, 4);
    header.writeUInt32BE(0, 6);
    header.writeUInt32BE(REQ_DEVINFO, 10);
    header.writeUInt32BE(12 + payload.length + 16, 14);

    // The fourteen bytes after the prefix are authenticated into the tag, so
    // they have to exist before encrypting. Computing the tag over nothing
    // produced a packet that looked well-formed and that no device could
    // verify — which is why the broadcast got no answers.
    const { ciphertext, authTag } = encryptGCM(
      payload,
      GCM_DISCOVERY_KEY,
      iv,
      header.subarray(4, 18),
    );
    const encrypted = Buffer.concat([ciphertext, authTag]);

    const suffix = Buffer.alloc(4);
    suffix.writeUInt32BE(0x00009966, 0);

    return Buffer.concat([header, iv, encrypted, suffix]);
  }

  /**
   * Probe specific hosts instead of the broadcast address.
   *
   * Broadcasts do not cross Docker's bridge, so a container never sees the
   * announcements devices send on their own; a unicast probe to each candidate
   * address gets the same reply. Replies arrive through the normal 'discover'
   * path.
   */
  async probeHosts(ips, port = 7000) {
    const packet = this._buildV35Probe();
    const socket = dgram.createSocket('udp4');
    try {
      for (const ip of ips) {
        await new Promise((resolve) => {
          socket.send(packet, 0, packet.length, port, ip, () => resolve());
        });
        await new Promise((r) => setTimeout(r, 60));
      }
    } finally {
      socket.close();
    }
  }

  stop() {
    this._closed = true;
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    if (this._probeTimer) {
      clearTimeout(this._probeTimer);
      this._probeTimer = null;
    }
    if (this._probeSocket) {
      try { this._probeSocket.close(); } catch (_) { /* cleanup */ }
      this._probeSocket = null;
    }
    for (const socket of this.sockets) {
      try { socket.close(); } catch (_) { /* cleanup */ }
    }
    this.sockets = [];
    // The dedupe set is per-run; releasing it here is what keeps it from growing
    // across the 900s rediscovery cycle.
    this.discovered.clear();
  }

}

module.exports = TuyaDiscovery;
