// SPDX-License-Identifier: MIT
//
// Ported from homebridge-tuya-platform (MIT) — https://github.com/0x5e/homebridge-tuya-platform
// Copyright (c) 2014-2021 Tuya Inc.
// Modified for Doimus: The upstream's device model was carried across from TypeScript to JavaScript and adapted to the Doimus plugin lifecycle.
//
// Full attribution and the upstream licence text: see NOTICE.

const { IR_HUB_CATEGORIES } = require("./plugin-utils");

function isIRControlHub(device) {
  return IR_HUB_CATEGORIES.includes(device.category);
}

function isIRRemoteControl(device) {
  return device.remote_keys !== undefined;
}

module.exports = { isIRControlHub, isIRRemoteControl };
