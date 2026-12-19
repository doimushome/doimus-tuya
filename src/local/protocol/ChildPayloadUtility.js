// SPDX-License-Identifier: MIT
//
// Follows the protocol documented in tinytuya (MIT) — https://github.com/jasonacox/tinytuya
// Copyright (c) 2024 Jason Cox
// Modified for Doimus: The local protocol layer was written independently and then checked against the upstream by building the same logical frame with both implementations and byte-comparing the results. No code copied.
//
// Full attribution and the upstream licence text: see NOTICE.

// A sub-device id: 16 hex characters. Shared by the manager (which decides
// whether a node id is a child) and the device (which filters the child ids a
// gateway reports).
const CHILD_ID = /^[0-9a-f]{16}$/i;

function prepareChildPayload(childId, dps, version) {
  const t = Math.floor(Date.now() / 1000);
  if (version === '3.3') {
    return { t, cid: childId, dps };
  }
  // A gateway wants a child command wrapped and tagged with its command type
  // (ctype 0 is a control) — and named a second time at the top level. The
  // reference client sends both; with only the inner one the gateway answers
  // but does not apply the command.
  return { protocol: 5, t, data: { cid: childId, dps, ctype: 0 }, cid: childId };
}

function prepareChildQueryPayload(childId, version) {
  // A query carries no datapoints. For 3.4+ the gateway wants only the child
  // id — wrapping it in the command envelope is silently ignored.
  if (version === '3.3') {
    return { t: Math.floor(Date.now() / 1000), cid: childId };
  }
  return { cid: childId };
}

function extractChildData(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.cid && payload.dps !== undefined) {
    return { childId: payload.cid, dps: payload.dps };
  }
  // A gateway wraps a child's traffic in an envelope, and the `protocol` number
  // in it is not always 5 — an answer to a query comes back as 4. The envelope
  // is recognised by its shape instead. This matters: while it went
  // unrecognised, a child's datapoints were applied to the *gateway* as state,
  // which is how the gateway ended up carrying a `protocol`/`data` entry.
  const data = payload.data;
  if (data && typeof data === 'object' && data.cid && data.dps !== undefined) {
    return { childId: data.cid, dps: data.dps };
  }
  return null;
}

module.exports = { CHILD_ID, prepareChildPayload, prepareChildQueryPayload, extractChildData };
