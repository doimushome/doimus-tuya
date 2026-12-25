const crypto = require('crypto');
const net = require('net');
const EventEmitter = require('events');
const { PrefixLogger } = require('../shared/Logger');
const { createProtocol } = require('./protocol/ProtocolFactory');
const { hmac, encryptECBNoPad, encryptGCM, unpackMessage55AA, extractFrame, PREFIX_55AA, PREFIX_6699 } = require('./protocol/ProtocolUtilities');
const { prepareChildPayload, prepareChildQueryPayload, extractChildData, CHILD_ID } = require('./protocol/ChildPayloadUtility');

// A heartbeat can be missed without the device being gone; the reference never
// waits for an answer at all. Only after this many silent beats in a row is the
// connection treated as dead.
const MISSED_PONG_LIMIT = 3;

// Ceiling for a stream that cannot be framed. A real frame never approaches
// this; a desynced one would otherwise grow the buffer without bound.
const MAX_BUFFER_BYTES = 64 * 1024;

// How often the metering refresh rides the heartbeat: a beat every 9s, so this
// works out at roughly every 18s — in the range the reference repolls at.
const FORCE_DPS_EVERY_BEATS = 2;

// A device that does not push its state has to be asked for it. The reference
// repolls every 30s, and every 5s while a device has never answered at all —
// a wrong key and a device that simply does not push otherwise look identical.
const STATUS_POLL_EVERY_BEATS = 3;
const STATUS_POLL_EVERY_BEATS_UNANSWERED = 1;

// The fast beat proves a silent device is alive and catches its state. Once a
// device has answered and then gone quiet — no frame at all for this long — the
// heartbeat relaxes to the long gap below. A reconnect, or any change arriving
// again, puts it straight back on the fast beat.
const IDLE_PING_GAP_MS = 45 * 1000;
const IDLE_AFTER_QUIET_MS = 3 * 60 * 1000;

class LocalDevice extends EventEmitter {
  constructor({ id, key, ip, version, name, port, pingGap, connectTimeout, log, debug, device22, dpsToRequest, forceDps }) {
    super();
    this.id = id;
    this.key = key;
    this.ip = ip;
    this.version = version || '3.1';
    this.name = name || id;
    this.port = port || 6668;
    this.pingGap = (pingGap || 9) * 1000;
    this.connectTimeout = (connectTimeout || 30) * 1000;
    // Tuya's "device22": a device that ignores a plain DP_QUERY and only answers
    // when the query names the data points it wants. It can be set from what the
    // account knows, and it also turns itself on when a device asks for it.
    this.device22 = !!device22;
    this.dpsToRequest = Array.isArray(dpsToRequest)
      ? dpsToRequest.map(Number).filter((dpId) => Number.isFinite(dpId) && dpId > 0)
      : [];
    // Data points the device only reports when it is asked for them. Metering
    // readings are the reason this exists.
    this.forceDps = Array.isArray(forceDps)
      ? forceDps.map(Number).filter((dpId) => Number.isFinite(dpId) && dpId > 0)
      : [];

    // This used to pass `false`, which dropped every debug line this class
    // writes — including the ones that say why a frame was rejected. A device
    // that answered unreadably was indistinguishable from a silent one.
    this.log = new PrefixLogger(log || console.log, `LocalDevice:${this.id}`, !!debug);

    this.protocol = createProtocol(this.version);
    this.socket = null;
    this.sessionKey = null;
    this.tmpLocalKey = null;
    this.buffer = Buffer.alloc(0);
    this.connected = false;
    this.connecting = false;
    this.pingTimer = null;
    this.pongTimer = null;
    this.connectTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.missedPongs = 0;
    this.beat = 0;
    this.answered = false;
    // When a frame last arrived. It gates the relaxed heartbeat: a device that
    // has answered but then gone quiet is the only one that may slow down.
    this._lastChangeAt = Date.now();
    this._disconnectEmitted = false;
    this.seqNo = 0;
    this.state = {};
    this.children = new Map();
    this._explicitDisconnect = false;
  }

  _nextSeq() {
    return ++this.seqNo;
  }

  connect() {
    if (this.connected || this.connecting) return;
    this._explicitDisconnect = false;
    this._disconnectEmitted = false;
    this.connecting = true;

    this.log.info(`Connecting to local device (v${this.version})`);
    this.socket = net.createConnection({ host: this.ip, port: this.port }, () => {
      this.connecting = false;
      this.reconnectAttempts = 0;
      // The socket is up, before any protocol handshake. The manager needs
      // this separately from `connect` (which means the handshake succeeded):
      // a hello that is closed during handshake is a protocol guess that
      // failed, not an offline device.
      this.emit('socketConnect');
      this._handleConnect();
    });

    this.socket.on('data', (data) => {
      // Raised for whoever is watching what a device actually says. A socket
      // that accepts, sends bytes and never decodes is a different problem from
      // one that accepts and stays silent, and only the bytes tell them apart.
      this.emit('raw', data);
      try { this._handleData(data); } catch (e) { this.log.error(`Unhandled data error: ${e.message}`); }
    });
    this.socket.on('error', (err) => this._handleError(err));
    this.socket.on('close', () => this._handleClose());
    this.socket.on('timeout', () => {
      this.log.warn('Socket timeout');
      this.socket.destroy();
    });

    this.socket.setTimeout(15000);

    this.connectTimer = setTimeout(() => {
      if (this.connecting || (!this.connected && this.socket)) {
        this.log.warn(`Connect timeout after ${this.connectTimeout}ms`);
        this._handleError(new Error('connect timeout'));
      }
    }, this.connectTimeout);
  }

  _majorVersion() {
    return parseFloat(this.version) || 0;
  }

  // A connection that finished its handshake: announce it and ask for state
  // straight away. Both paths (no handshake under 3.4, FINISH at 3.4+) land here.
  _markConnected() {
    this.connected = true;
    this.emit('connect');
    this._startPinging();
    this.queryState();
    if (this.forceDps.length > 0) this.updateDps(this.forceDps);
  }

  _handleConnect() {
    const major = this._majorVersion();
    // Every connection negotiates its own session key. Carrying the previous one
    // over meant a reconnect encrypted the START frame with the *old* session
    // key instead of the local key, so the device could never decode it and the
    // reconnect looped forever. The reference resets the key to the real local
    // key at the start of every negotiation (`XenonDevice.py:909`), before the
    // START frame goes out.
    this.sessionKey = null;
    this.tmpLocalKey = null;
    if (this.protocol) this.protocol.sessionKey = null;

    if (major >= 3.4) {
      this.tmpLocalKey = crypto.randomBytes(16);
      // START carries the raw client nonce.  The protocol encoder encrypts it
      // exactly once (ECB for 3.4, GCM framing for 3.5).  Pre-encrypting it
      // here produces a nonce encrypted twice, which real gateways discard.
      this._sendCommand(3, this.tmpLocalKey);
      return;
    }

    this._markConnected();
  }

  _handleData(data) {
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      const found = extractFrame(this.buffer);
      if (found) {
        this.buffer = found.remaining;
        this._processFrame(found.frame);
        continue;
      }

      // Nothing framable at the front. If no prefix is in sight the bytes are
      // noise from a desynced stream: drop them, keeping the last three in case
      // a prefix straddles this chunk and the next. Asking "is the frame
      // complete" about offset zero instead left the resync path unreachable,
      // so one stray byte stalled the connection permanently.
      const at = this._nextPrefixOffset(this.buffer);
      if (at === null) {
        if (this.buffer.length > 3) {
          this.buffer = this.buffer.subarray(this.buffer.length - 3);
        }
        return;
      }
      if (at > 0) this.buffer = this.buffer.subarray(at);
      if (this.buffer.length > MAX_BUFFER_BYTES) {
        this.log.warn(`Discarding ${this.buffer.length} bytes of unframable stream`);
        this.buffer = Buffer.alloc(0);
      }
      return;
    }
  }

  /** Offset of the next frame prefix, or null when the buffer holds none. */
  _nextPrefixOffset(buffer) {
    for (let i = 0; i + 4 <= buffer.length; i++) {
      const prefix = buffer.readUInt32BE(i);
      if (prefix === PREFIX_55AA || prefix === PREFIX_6699) return i;
    }
    return null;
  }

  _processFrame(frame) {
    const decoded = this.protocol.decodeFrame(frame, this.key, this.sessionKey);
    if (!decoded) {
      // Say what the frame looked like. The version header in front of a
      // device's ciphertext is not encrypted, so a reply that will not decode
      // still tells us which protocol the device speaks — which is the
      // difference between a wrong key and a wrong version.
      const spoken = this._sniffVersion(frame);
      this.log.debug(
        `Failed to decode frame (${frame.length} bytes, ${frame.subarray(0, 24).toString('hex')})` +
          (spoken ? ` — the device says ${spoken}, so the key was rejected` : ''),
      );
      return;
    }

    // A frame that did not authenticate is not a frame. Passing it on made the
    // handlers read a null payload, and the thrown exception aborted the rest of
    // the chunk — so good frames behind a bad one were dropped too.
    if (decoded.payload === null || decoded.hmacOk === false) {
      this.log.debug(`Discarded a frame that did not authenticate (${frame.length} bytes)`);
      return;
    }

    // Some devices answer with their own global sequence number rather than the
    // one we sent, so ours has to follow theirs or a later frame collides. Not
    // during the handshake though: there the device echoes our count, and
    // adopting its echo skipped a number — the reference sends START, FINISH and
    // the first query on 1, 2 and 3 with no gaps (`XenonDevice.py:992,1028`).
    if (this.connected && typeof decoded.seqno === 'number' && decoded.seqno >= this.seqNo) {
      this.seqNo = decoded.seqno + 1;
    }

    this._handleCommand(decoded.cmd, decoded.payload, decoded.seqno, decoded.hmacOk);
  }

  /** The clear-text "3.x" a device prefixes its reply with, when it is there. */
  _sniffVersion(frame) {
    let result;
    try {
      result = unpackMessage55AA(frame, null);
    } catch (_) {
      return null;
    }
    if (!result || !result.payload) return null;
    // On a reply the header sits after the 4-byte return code.
    for (const offset of [4, 0]) {
      const head = result.payload.subarray(offset, offset + 3).toString('latin1');
      if (/^3\.[0-9]$/.test(head)) return head;
    }
    return null;
  }

  _handleCommand(cmd, payload, seqno, hmacOk) {
    switch (cmd) {
      case 4:
        this._handleKeyExchange(payload, seqno, hmacOk);
        break;
      case 5:
        // The end of the key exchange is already handled where it is sent: the
        // session is live by the time this could arrive, and devices generally
        // do not answer it. Acting on it re-ran the connect sequence a second
        // time and sent a duplicate query.
        this.log.debug('Ignoring key-exchange acknowledgement');
        break;
      case 7:
      case 13:
        // A command arriving *from* the device is it reporting what it applied
        // (or a change made on the device itself). Sending it back — as this
        // used to — makes the two echo each other forever, hammering the device
        // with the same command.
        this._handleStatusUpdate(payload);
        break;
      case 8:
      case 10:
      case 16:
        this._handleStatusUpdate(payload);
        break;
      case 9:
        this._handlePong();
        break;
      case 64:
        // A gateway answers the keep-alive question on this command, so a reply
        // here means the same as a heartbeat reply: the connection is alive.
        this._handlePong();
        this._handleSubDeviceStatus(payload);
        break;
      default:
        this.log.debug(`Unhandled command: ${cmd}`);
    }
  }

  _handleKeyExchange(payload, seqno, hmacOk) {
    const major = this._majorVersion();
    if (payload.length < 32 + 16) {
      this.log.warn('Key exchange payload too short');
      return;
    }

    // The response is device_nonce (16 bytes), then HMAC(client_nonce)
    // (32 bytes).  ProtocolV34 has already decrypted the ECB frame here;
    // ProtocolV35's GCM frame decrypt likewise leaves this raw payload.
    const remoteKey = payload.subarray(0, 16);
    const remoteHmac = payload.subarray(16, 48);

    // RESP proves that the gateway saw our client nonce; FINISH below proves
    // that we saw its device nonce.
    const expectedHmac = hmac(this.tmpLocalKey, this.key);
    if (!remoteHmac.equals(expectedHmac)) {
      this.log.warn('Key exchange HMAC mismatch');
      return;
    }

    if (this.protocol.processKeyExchangeStep2) {
      this.sessionKey = this.protocol.processKeyExchangeStep2(
        remoteKey,
        this.tmpLocalKey,
        this.key,
      );
    } else {
      const xored = Buffer.alloc(16);
      for (let i = 0; i < 16; i++) {
        xored[i] = this.tmpLocalKey[i] ^ remoteKey[i];
      }
      if (major >= 3.5) {
        const iv = this.tmpLocalKey.subarray(0, 12);
        const { ciphertext } = encryptGCM(xored, this.key, iv);
        this.sessionKey = ciphertext.subarray(0, 16);
      } else {
        this.sessionKey = encryptECBNoPad(xored, this.key);
      }
    }

    // FINISH authenticates the device nonce under the *local* key: it is the
    // last frame the local key protects, so it must not go out encrypted with
    // the session key derived just above. Tuya does not answer this message,
    // so transition immediately after writing it.
    this._sendCommand(5, hmac(remoteKey, this.key), this.key);
    this._markConnected();
  }

  _handleStatusUpdate(payload) {
    const raw = payload.toString('utf8');

    // A device that wants the device22 form either says so or stays silent.
    // Switching on the reply and asking again is how tinytuya finds it, and
    // there is nothing to lose: otherwise the device never answers.
    if (!this.device22 && raw.includes('data unvalid')) {
      this.log.info('Device asks for device22 queries; asking again its way');
      this.device22 = true;
      // The retry has to name at least one data point, or the device ignores it
      // exactly as it ignored the plain query.
      if (this.dpsToRequest.length === 0) this.dpsToRequest = [1];
      this.queryState();
      return;
    }

    let str = raw;
    const braceIdx = str.indexOf('{');
    if (braceIdx > 0) str = str.substring(braceIdx);

    let obj;
    try {
      obj = JSON.parse(str);
    } catch (_) {
      // Print what it actually said: a device that answers with something
      // unexpected is otherwise indistinguishable from one that says nothing.
      this.log.debug(`Unparsable status payload: ${raw.slice(0, 120)}`);
      return;
    }

    // A gateway forwards its sub-devices over its own connection and the frame
    // names the child it belongs to, so it must not be applied to the gateway.
    const child = extractChildData(obj);
    if (child) {
      this._change(child.dps, child.childId);
      return;
    }

    this._change(obj.dps || obj);
  }

  _change(dps, childId) {
    // Anything arriving at all is proof the device is speaking to us, which is
    // what decides how often it has to be polled — and it restarts the quiet
    // clock that lets the heartbeat relax.
    this.answered = true;
    this._lastChangeAt = Date.now();
    const target = childId ? this._childState(childId) : this.state;
    const changed = {};
    for (const [key, value] of Object.entries(dps)) {
      if (JSON.stringify(target[key]) !== JSON.stringify(value)) {
        changed[key] = value;
      }
    }
    if (Object.keys(changed).length === 0) return;
    Object.assign(target, changed);
    if (childId) {
      this.emit('childChange', changed, childId, target);
    } else {
      this.emit('change', changed, target);
    }
  }

  /** State store for a sub-device, created the first time it is heard from. */
  _childState(childId) {
    if (!this.children.has(childId)) this.children.set(childId, {});
    return this.children.get(childId);
  }

  _sendCommand(cmd, payload, keyOverride) {
    if (!this.socket || this.socket.destroyed) return;
    const seqNo = this._nextSeq();
    const frame = this.protocol.encodeFrame(
      cmd,
      payload,
      seqNo,
      keyOverride || this.sessionKey,
      this.key,
    );
    this.socket.write(frame, (err) => {
      if (err) this.log.warn(`Write error: ${err.message}`);
    });
  }

  _startPinging() {
    this._stopPinging();
    this.missedPongs = 0;
    // A fresh connection is activity: restart the quiet clock so a device that
    // had relaxed to the slow beat is answered at the fast one again.
    this._lastChangeAt = Date.now();
    this._schedulePing();
  }

  /**
   * How long until the next beat. A device that has answered and then gone quiet
   * is checked on the long idle gap; one that has never answered keeps the fast
   * beat, because a wrong key and a silent device look identical until one of
   * them is heard.
   */
  _currentPingGap() {
    if (this.answered && Date.now() - this._lastChangeAt >= IDLE_AFTER_QUIET_MS) {
      return IDLE_PING_GAP_MS;
    }
    return this.pingGap;
  }

  /**
   * Arm the next beat with a self-scheduling timeout rather than an interval,
   * so the cadence can tighten and relax without tearing the timer down. The
   * handshake timeouts that ride the beat must not hold the process open, so the
   * timer is unref'd — the socket keeps the loop alive on its own.
   */
  _schedulePing() {
    if (this.pingTimer) clearTimeout(this.pingTimer);
    const gap = this._currentPingGap();
    // The socket idle timeout must outlast the beat it is waiting for. The
    // relaxed idle gap is longer than the fixed 15s handshake timeout, so
    // leaving that timeout in place disconnected a healthy, quiet device
    // every time the heartbeat slowed down.
    if (this.socket && !this.socket.destroyed) this.socket.setTimeout(gap + 5000);
    this.pingTimer = setTimeout(() => {
      this.pingTimer = null;
      if (!this.connected || !this.socket || this.socket.destroyed) {
        this._stopPinging();
        return;
      }
      this._sendHeartbeat(gap);
      this._schedulePing();
    }, gap);
    this.pingTimer.unref();
  }

  _sendHeartbeat(gap) {
    // The heartbeat names the device, and an unanswered beat is not proof the
    // device is gone — the reference sends these without waiting at all.
    this._sendCommand(9, Buffer.from(JSON.stringify({
      gwId: this.id,
      devId: this.id,
    }), 'utf8'));
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pongTimer = setTimeout(() => {
      this.missedPongs += 1;
      if (this.missedPongs >= MISSED_PONG_LIMIT) {
        this.log.warn(`No heartbeat reply after ${MISSED_PONG_LIMIT} beats`);
        this._handleError(new Error('pong timeout'));
      }
    }, gap);

    this.beat += 1;
    // A metering device only reports power when asked for it, and a gateway
    // only re-reports which sub-devices are up when asked, so both ride the
    // heartbeat rather than needing timers of their own.
    if (this.forceDps.length > 0 && this.beat % FORCE_DPS_EVERY_BEATS === 0) {
      this.updateDps(this.forceDps);
    }
    if (this.children.size > 0) this.querySubDevices();
    const pollEvery = this.answered
      ? STATUS_POLL_EVERY_BEATS
      : STATUS_POLL_EVERY_BEATS_UNANSWERED;
    if (this.beat % pollEvery === 0) this.queryState();
  }

  _stopPinging() {
    if (this.pingTimer) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  _handlePong() {
    this.missedPongs = 0;
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  _handleError(err) {
    this.log.warn(`Error: ${err.message}`);
    this._cleanup();
    this._emitDisconnected();
    this.emit('error', err);
    if (!this._explicitDisconnect) {
      this._scheduleReconnect();
    }
  }

  _handleClose() {
    this.log.info('Connection closed');
    this._cleanup();
    this._emitDisconnected();
    if (!this._explicitDisconnect) {
      this._scheduleReconnect();
    }
  }

  /**
   * Announce that the connection is gone, once per connection.
   *
   * Everything that keeps a device's reported state honest hangs off this
   * event — marking it offline, telling the hub, re-detecting a protocol guess
   * that turned out wrong. Emitting it only from the explicit `disconnect()`
   * meant a device that dropped, rebooted or was unplugged stayed "online" in
   * the hub forever and was never re-detected.
   */
  _emitDisconnected() {
    if (this._disconnectEmitted) return;
    this._disconnectEmitted = true;
    this.emit('disconnect');
  }

  _cleanup() {
    this.connected = false;
    this.connecting = false;
    this._stopPinging();
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.socket) {
      try { this.socket.destroy(); } catch (_) { /* cleanup */ }
      this.socket = null;
    }
    this.buffer = Buffer.alloc(0);
    this.children.clear();
    // A dropped socket takes its session with it. Leaving the key behind is how
    // the next connect ended up sending START encrypted under the dead session.
    this.sessionKey = null;
    this.tmpLocalKey = null;
    if (this.protocol) this.protocol.sessionKey = null;
  }

  _scheduleReconnect() {
    if (this._explicitDisconnect) return;
    if (this.reconnectTimer) return;
    this.reconnectAttempts++;
    const delay = Math.min(30000, 1000 * Math.min(this.reconnectAttempts, 10));
    this.log.info(`Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => {
      // The handle has to be released when it fires. Keeping it made every
      // later disconnect look like one already being retried, so a device was
      // reconnected once and then left dead for good.
      this.reconnectTimer = null;
      if (!this._explicitDisconnect) this.connect();
    }, delay);
  }

  update(dps) {
    const major = this._majorVersion();
    const t = Math.floor(Date.now() / 1000);
    // A 3.4+ device wants the datapoints wrapped and stamped; 3.1-3.3 want them
    // bare but still marked with who is speaking. A bare dps object is silently
    // ignored at 3.4+, which reads as a command that "sent" but never applied.
    const payload =
      major >= 3.4
        ? { protocol: 5, t, data: { dps } }
        : { devId: this.id, uid: this.id, t, dps };
    this._sendCommand(major >= 3.4 ? 13 : 7, Buffer.from(JSON.stringify(payload), 'utf8'));
  }

  queryState() {
    const major = this._majorVersion();
    // A 3.2 device reads as dead unless it is asked the device22 way; the
    // reference treats that version as device22 by default.
    if (this.device22 || major === 3.2) {
      // The query must name at least one data point or the device ignores it.
      // Without a known model, dp 1 is the guess the reference makes as well.
      if (this.dpsToRequest.length === 0) this.dpsToRequest = [1];
      this.log.debug(`Querying as device22 (${this.dpsToRequest.length} dp ids)`);
      this._sendCommand(13, Buffer.from(JSON.stringify(this._queryPayloadObject()), 'utf8'));
      return;
    }
    if (major >= 3.4) {
      this._sendCommand(16, Buffer.from('{}', 'utf8'));
      return;
    }
    // The older query says who is asking and when. A bare {} is answered by
    // some devices and silently ignored by the rest.
    this._sendCommand(10, Buffer.from(JSON.stringify({
      gwId: this.id,
      devId: this.id,
      uid: this.id,
      t: String(Math.floor(Date.now() / 1000)),
    }), 'utf8'));
  }

  /**
   * What a device22 query has to carry: the data points being asked for, with
   * no values. A device that ignores a plain query answers this one.
   */
  _dpsToRequestMap() {
    const dps = {};
    for (const dpId of this.dpsToRequest) dps[dpId] = null;
    return dps;
  }

  _queryPayloadObject() {
    return {
      devId: this.id,
      uid: this.id,
      t: Math.floor(Date.now() / 1000),
      dps: this._dpsToRequestMap(),
    };
  }

  updateChild(childId, dps) {
    const major = this._majorVersion();
    const payload = prepareChildPayload(childId, dps, major >= 3.4 ? this.version : '3.3');
    this._sendCommand(major >= 3.4 ? 13 : 7, Buffer.from(JSON.stringify(payload), 'utf8'));
  }

  queryStateChild(childId) {
    const major = this._majorVersion();
    const payload = prepareChildQueryPayload(childId, major >= 3.4 ? this.version : '3.3');
    if (this.device22) {
      const dps = this._dpsToRequestMap();
      if (payload.data) payload.data.dps = dps;
      else payload.dps = dps;
      this._sendCommand(13, Buffer.from(JSON.stringify(payload), 'utf8'));
      return;
    }
    this._sendCommand(major >= 3.4 ? 16 : 10, Buffer.from(JSON.stringify(payload), 'utf8'));
  }

  /**
   * Ask the device to report specific data points.
   *
   * A metering device withholds current, power and voltage until it is asked:
   * the reference integration marks exactly those three as "force" and its
   * device notes say such plugs otherwise report monitoring data "rarely or
   * never".
   */
  updateDps(dpIds) {
    if (!Array.isArray(dpIds) || dpIds.length === 0) return;
    this._sendCommand(18, Buffer.from(JSON.stringify({ dpId: dpIds }), 'utf8'));
  }

  /**
   * Ask the gateway which sub-devices it has. The answer arrives on cmd 64 and
   * is the only way to learn about a child the account never described — the
   * cloud list is not required to carry them, and often does not.
   */
  querySubDevices() {
    const payload = {
      reqType: 'subdev_online_stat_query',
      data: { cids: [] },
    };
    this._sendCommand(64, Buffer.from(JSON.stringify(payload), 'utf8'));
  }

  _handleSubDeviceStatus(payload) {
    // A gateway answers this twice: an empty frame first, then the report. The
    // report is padded out to the cipher block size, so take the JSON and let
    // the tail go.
    const text = payload.toString('utf8');
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) {
      this.log.debug('Sub-device report carried no JSON');
      return;
    }
    let body;
    try {
      body = JSON.parse(text.substring(start, end + 1));
    } catch (_) {
      this.log.debug(`Unreadable sub-device report: ${text.slice(0, 120)}`);
      return;
    }
    const data = body.data && typeof body.data === 'object' ? body.data : body;

    // The report names what is up and what is not: arrays of child ids, or a
    // map of id to flag. Offline children matter as much as online ones — a
    // child the gateway cannot see is supposed to be greyed out, not assumed up.
    const up = new Set();
    const down = new Set();
    const add = (value, isUp) => {
      if (typeof value === 'string') {
        (isUp ? up : down).add(value);
        return;
      }
      if (value && typeof value === 'object') {
        const cid = value.cid || value.devId;
        if (typeof cid === 'string') add(cid, isUp);
      }
    };
    for (const key of ['online', 'cids', 'subDevices', 'devices', 'list']) {
      const value = data[key];
      if (Array.isArray(value)) value.forEach((entry) => add(entry, true));
      else if (value && typeof value === 'object') {
        for (const [cid, isUp] of Object.entries(value)) {
          if (isUp) add(cid, true);
        }
      }
    }
    if (Array.isArray(data.offline)) data.offline.forEach((entry) => add(entry, false));

    const childIds = (set) => [...set].filter((id) => CHILD_ID.test(id));
    const online = childIds(up);
    const offline = childIds(down).filter((id) => !up.has(id));
    if (online.length === 0 && offline.length === 0) {
      this.log.debug('Sub-device report carried no child ids');
      return;
    }
    this.log.info(`Gateway reports ${online.length} sub-device(s) online, ${offline.length} offline`);
    for (const childId of [...online, ...offline]) this._childState(childId);
    this.emit('subdevices', { online, offline });
  }

  /**
   * Declare a sub-device this connection serves. Sub-devices (the Zigbee gear
   * behind a gateway) have no address of their own — everything for them goes
   * over the gateway, tagged with their id.
   */
  registerChild(childId) {
    return this._childState(childId);
  }

  disconnect() {
    this._explicitDisconnect = true;
    this._cleanup();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.sessionKey = null;
    this.tmpLocalKey = null;
    this.reconnectAttempts = 0;
    this._emitDisconnected();
  }
}

module.exports = LocalDevice;
