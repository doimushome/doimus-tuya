// SPDX-License-Identifier: MIT
//
// Ported from homebridge-tuya-platform (MIT) — https://github.com/0x5e/homebridge-tuya-platform
// Copyright (c) 2014-2021 Tuya Inc.
// Modified for Doimus: The upstream's logger was carried across from TypeScript to JavaScript and adapted to the Doimus plugin lifecycle.
//
// Full attribution and the upstream licence text: see NOTICE.

const util = require("util");

/**
 * PrefixLogger — prefixes messages before forwarding to the underlying logger.
 * Usable both as a function (logger(level, msg)) and with named methods
 * (logger.info(msg), logger.warn(msg), etc.).
 *
 * Extra arguments are interpolated with util.format so printf-style call sites
 * ("... in %dms", "devId=%s") log real values instead of literal placeholders.
 * The underlying logger takes a single string, so formatting must happen here.
 */
function PrefixLogger(logger, prefix, debug = false) {
  const format = (msg, ...args) => `[${prefix}] ${util.format(msg, ...args)}`;
  const call = (level, msg, ...args) => {
    const text = format(msg, ...args);
    if (typeof logger === "function") {
      logger(level, text);
    } else if (level === "debug") {
      logger.debug(text);
    } else if (level === "warn") {
      logger.warn(text);
    } else if (level === "error") {
      logger.error(text);
    } else {
      logger.info(text);
    }
  };

  call.info = (msg, ...args) => call("info", msg, ...args);
  call.warn = (msg, ...args) => call("warn", msg, ...args);
  call.error = (msg, ...args) => call("error", msg, ...args);
  call.debug = (msg, ...args) => {
    if (debug) call("debug", msg, ...args);
  };

  return call;
}

module.exports = { PrefixLogger };
