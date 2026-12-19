// SPDX-License-Identifier: MIT
//
// Follows the protocol documented in tinytuya (MIT) — https://github.com/jasonacox/tinytuya
// Copyright (c) 2024 Jason Cox
// Modified for Doimus: The local protocol layer was written independently and then checked against the upstream by building the same logical frame with both implementations and byte-comparing the results. No code copied.
//
// Full attribution and the upstream licence text: see NOTICE.

const ProtocolV31V32 = require('./ProtocolV31V32');
const ProtocolV34 = require('./ProtocolV34');
const ProtocolV35 = require('./ProtocolV35');

function createProtocol(version) {
  switch (version) {
    case '3.1':
      return new ProtocolV31V32('3.1');
    case '3.2':
      return new ProtocolV31V32('3.2');
    case '3.3':
      return new ProtocolV31V32('3.3');
    case '3.4':
      return new ProtocolV34();
    case '3.5':
      return new ProtocolV35();
    // Tuya also announces "3.22", "3.42" and "3.52" — the major version with the
    // device22 query style. That changes how the device has to be asked, not how
    // its frames are built, so they are the same protocol as far as this is
    // concerned. Without them a device claiming one threw out of
    // `createProtocol`, and the throw aborted the whole connect pass.
    case '3.22':
      return new ProtocolV31V32('3.2');
    case '3.42':
      return new ProtocolV34();
    case '3.52':
      return new ProtocolV35();
    default:
      throw new Error('Unknown protocol version: ' + version);
  }
}

module.exports = { createProtocol };
