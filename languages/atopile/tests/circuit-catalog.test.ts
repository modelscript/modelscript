// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VERIFIED_HARDWARE_BLOCKS } from "../src/blocks.js";
import {
  OPEN_HARDWARE_CATALOG,
  forkCatalogEntry,
  getCatalogEntry,
  searchCircuitCatalog,
} from "../src/circuit-catalog.js";
import { lintAtopile } from "../src/lints/index.js";
import { elaborateAtopile } from "../src/netlist.js";
import { parseAtopile } from "../src/parser/atopile-parser.js";
import { compileAtopileToPcb } from "../src/pcb-compile.js";

describe("@modelscript/atopile — 26-Entry Open-Hardware Reference Catalog", () => {
  it("exposes 26 catalog entries with unique IDs, including all 9 base blocks and 17 extended entries", () => {
    assert.equal(OPEN_HARDWARE_CATALOG.length, 26);

    const ids = OPEN_HARDWARE_CATALOG.map((e) => e.id);
    assert.equal(new Set(ids).size, 26, "Catalog entry IDs must be unique");

    for (const block of VERIFIED_HARDWARE_BLOCKS) {
      const entry = getCatalogEntry(block.id);
      assert.ok(entry, `Expected base block '${block.id}' in OPEN_HARDWARE_CATALOG`);
      assert.equal(entry.kind, "block");
    }

    const requiredNewIds = [
      "bme280_env_sensor",
      "mpu6050_imu_breakout",
      "ina219_current_sense",
      "ntc_thermistor_divider",
      "drv8833_dual_hbridge",
      "tmc2209_stepper_stage",
      "bldc_esc_gate_driver",
      "lora_sx1262_rf_frontend",
      "nrf52840_ble_core",
      "gps_ublox_neo_m8n",
      "max98357_i2s_amp",
      "electret_mic_preamp",
      "rs485_transceiver_max485",
      "usb_to_uart_cp2102",
      "li_ion_charger_tp4056",
      "ref_usb_c_macro_pad",
      "ref_robot_motor_carrier",
    ];
    for (const id of requiredNewIds) {
      const entry = getCatalogEntry(id);
      assert.ok(entry, `Expected catalog entry '${id}' to exist`);
      assert.ok(entry.targetDimensionsMm[0] > 0 && entry.targetDimensionsMm[1] > 0);
      assert.ok(entry.layerCount === 2 || entry.layerCount === 4);
      assert.ok(entry.license.length > 0);
      assert.ok(entry.tags.length > 0);
      assert.ok(Object.keys(entry.defaultFootprints).length > 0);
      assert.ok(Object.keys(entry.electricalSpecs).length > 0);
    }

    assert.equal(getCatalogEntry("nonexistent_catalog_entry"), undefined);
  });

  it("parses (0 errors), lints (0 diagnostics), and elaborates all 26 entries cleanly", () => {
    for (const entry of OPEN_HARDWARE_CATALOG) {
      const parsed = parseAtopile(entry.atoSource);
      assert.equal(
        parsed.diagnostics.length,
        0,
        `${entry.id} failed parseAtopile: ${JSON.stringify(parsed.diagnostics)}`,
      );

      const lintDiags = lintAtopile(parsed);
      assert.equal(lintDiags.length, 0, `${entry.id} failed lintAtopile: ${JSON.stringify(lintDiags)}`);

      const elab = elaborateAtopile(parsed);
      assert.ok(elab.components.length > 0, `${entry.id} produced 0 elaborated components`);
      assert.ok(elab.netlist.nets.length > 0, `${entry.id} produced 0 elaborated nets`);

      const compRefs = new Set(elab.components.map((c) => c.refDes));
      for (const refDes of Object.keys(entry.defaultFootprints)) {
        assert.ok(compRefs.has(refDes), `${entry.id} defaultFootprints references unknown component '${refDes}'`);
      }
    }
  });

  it("supports searchCircuitCatalog filtering by query, category, kind, difficulty, and tag", () => {
    assert.equal(searchCircuitCatalog({}).length, 26);

    const sensors = searchCircuitCatalog({ category: "sensor" });
    assert.equal(sensors.length, 4);

    const motors = searchCircuitCatalog({ category: "motor" });
    assert.equal(motors.length, 3);

    const rf = searchCircuitCatalog({ category: "rf" });
    assert.equal(rf.length, 3);

    const audio = searchCircuitCatalog({ category: "audio" });
    assert.equal(audio.length, 2);

    const refBoards = searchCircuitCatalog({ kind: "reference_board" });
    assert.equal(refBoards.length, 2);
    assert.deepEqual(refBoards.map((e) => e.id).sort(), ["ref_robot_motor_carrier", "ref_usb_c_macro_pad"]);

    const starterBlocks = searchCircuitCatalog({ kind: "block", difficulty: "starter" });
    assert.ok(starterBlocks.length >= 10);
    assert.ok(starterBlocks.every((e) => e.kind === "block" && e.difficulty === "starter"));

    const advancedEntries = searchCircuitCatalog({ difficulty: "advanced" });
    assert.ok(advancedEntries.length >= 4);
    assert.ok(advancedEntries.every((e) => e.difficulty === "advanced"));

    const loraByTag = searchCircuitCatalog({ tag: "lora" });
    assert.equal(loraByTag.length, 1);
    assert.equal(loraByTag[0]?.id, "lora_sx1262_rf_frontend");

    const rs485ByQuery = searchCircuitCatalog({ query: "modbus differential", category: "interface" });
    assert.equal(rs485ByQuery.length, 1);
    assert.equal(rs485ByQuery[0]?.id, "rs485_transceiver_max485");

    const roboticsBoard = searchCircuitCatalog({
      query: "drv8833",
      category: "robotics",
      kind: "reference_board",
    });
    assert.equal(roboticsBoard.length, 1);
    assert.equal(roboticsBoard[0]?.id, "ref_robot_motor_carrier");
  });

  it("forks catalog entries with optional module renaming and validates re-parsing", () => {
    const unchanged = forkCatalogEntry("bme280_env_sensor");
    assert.equal(unchanged, getCatalogEntry("bme280_env_sensor")?.atoSource);

    const forked = forkCatalogEntry("ref_usb_c_macro_pad", "CustomStudioMacroPad");
    const parsed = parseAtopile(forked);
    assert.equal(parsed.diagnostics.length, 0);
    assert.equal(lintAtopile(parsed).length, 0);

    const elab = elaborateAtopile(parsed);
    assert.equal(elab.entryModule, "CustomStudioMacroPad");
    assert.ok(elab.components.length > 0);
    assert.ok(elab.netlist.nets.length > 0);

    assert.throws(() => forkCatalogEntry("does_not_exist", "Foo"), /Unknown circuit catalog entry/);
    assert.throws(() => forkCatalogEntry("bme280_env_sensor", "123Invalid Name"), /Invalid atopile module/);
  });

  it("compiles both reference_board entries end-to-end via compileAtopileToPcb with 0 DRC errors", () => {
    const refIds = ["ref_usb_c_macro_pad", "ref_robot_motor_carrier"] as const;
    for (const id of refIds) {
      const entry = getCatalogEntry(id);
      assert.ok(entry, `Missing reference board '${id}'`);
      assert.equal(entry.kind, "reference_board");

      const result = compileAtopileToPcb(entry.atoSource, {
        boardWidthMm: entry.targetDimensionsMm[0],
        boardHeightMm: entry.targetDimensionsMm[1],
        seed: 42,
      });

      assert.ok(result.layout.outline !== null, `${id} missing outline`);
      assert.ok(result.layout.pads.length > 0, `${id} missing pads`);
      assert.ok(result.layout.traces.length > 0, `${id} missing routed traces`);
      assert.ok(result.routeReport !== undefined && result.routeReport.routedNets.length > 0);
      assert.equal(result.placementReport.overlapCount, 0, `${id} had component overlaps`);
      assert.equal(result.placementReport.outOfBoundsCount, 0, `${id} had out-of-bounds components`);
      assert.ok(result.drcReport.totalChecks > 0, `${id} DRC ran zero checks`);

      const drcErrors = result.drcReport.violations.filter((v) => v.severity === "error");
      assert.equal(drcErrors.length, 0, `${id} had DRC errors: ${JSON.stringify(drcErrors)}`);
    }
  });
});
