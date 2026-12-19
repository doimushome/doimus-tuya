"use strict";

/**
 * The datapoints a metering device only reports when it is asked for them.
 *
 * LocalTuya and tuya-local force the three instantaneous measurements (cur_*);
 * the cumulative registers are held back the same way, and a register that is
 * never asked for freezes at whatever it read when the device was first
 * registered — so it has to be forced too.
 *
 * `ele` is the lifetime register a DIN meter (ATORCH GR2PWS, dp 123) exposes
 * next to the incremental `add_ele`. The cloud status endpoint omits it
 * entirely — it is visible only in the cloud shadow — so both the LAN
 * force-query and the cloud poll have to ask for it by name.
 *
 * This lives in `shared/` because it is the one list both layers share: the
 * local layer needs it for the LAN force-query, the cloud manager for the
 * shadow read, and the local layer already requires the cloud manager — so the
 * set cannot live in either without a cycle.
 */
const ENERGY_FORCE_CODES = new Set([
  "cur_current",
  "cur_power",
  "cur_voltage",
  "add_ele",
  "ele",
  "total_forward_energy",
  "meter_power",
  "electricity",
]);

module.exports = { ENERGY_FORCE_CODES };
