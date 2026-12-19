"use strict";

// A gateway speaks about its sub-devices in envelopes, and what those envelopes
// look like decides whether a child's datapoints land on the child or on the
// gateway itself. Every shape below was seen on a real hub.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  extractChildData,
  prepareChildPayload,
  prepareChildQueryPayload,
  CHILD_ID,
} = require("../src/local/protocol/ChildPayloadUtility");

const CHILD = "6000000000000002";

test("a child's datapoints are read out of either envelope", () => {
  assert.deepEqual(extractChildData({ dps: { 10: 100 }, cid: CHILD }), {
    childId: CHILD,
    dps: { 10: 100 },
  });

  // The envelope a gateway answers a query with. Its `protocol` is 4, not 5,
  // which is why it used to fall through and pollute the gateway's own state.
  assert.deepEqual(
    extractChildData({
      protocol: 4,
      t: 1790093485,
      data: { dps: { 10: 100 }, cid: CHILD, type: "query" },
    }),
    { childId: CHILD, dps: { 10: 100 } },
  );

  assert.deepEqual(
    extractChildData({ protocol: 5, t: 1, data: { dps: { 1: true }, cid: CHILD, ctype: 0 } }),
    { childId: CHILD, dps: { 1: true } },
  );
});

test("a gateway's own state is never mistaken for a child's", () => {
  assert.equal(extractChildData({ dps: { 4: false, 32: "normal" } }), null);
  assert.equal(extractChildData({ dps: { 1: true } }), null);
  assert.equal(extractChildData(null), null);
  assert.equal(extractChildData("nope"), null);
});

test("a child query carries only the id, and a control is stamped", () => {
  // Reference: the gateway answers `{cid}` queries, and a control without a
  // timestamp or `ctype` is ignored.
  assert.deepEqual(prepareChildQueryPayload(CHILD, "3.4"), { cid: CHILD });

  const control = prepareChildPayload(CHILD, { 10: 100 }, "3.4");
  assert.equal(control.protocol, 5);
  assert.equal(typeof control.t, "number");
  assert.equal(control.cid, CHILD, "the child is named at the top level too");
  assert.deepEqual(control.data, { cid: CHILD, dps: { 10: 100 }, ctype: 0 });

  assert.ok(CHILD_ID.test(CHILD));
  assert.equal(CHILD_ID.test("short"), false);
});
