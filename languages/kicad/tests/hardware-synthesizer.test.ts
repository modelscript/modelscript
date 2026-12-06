// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseDatasheetSpec, synthesizeBoardFromPrompt } from "../src/hardware-synthesizer.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";
import { extractSchematicNetlist } from "../src/schematic-netlist.js";

const SAMPLE_MCU_DATASHEET = `
STM32G431CBU6 — Mainstream Arm Cortex-M4 MCU
Package: QFN-32 (5x5 mm, 0.5 mm pitch)
Operating Voltage: 3.3V (1.71V to 3.6V supply range)
Absolute Maximum Ratings: VDD max 4.0V

Pinout Table:
Pin 1 | VDD   | Power   | Digital power supply
Pin 2 | VSS   | Ground  | Digital ground
Pin 3 | NRST  | Reset   | Active-low external reset input
Pin 4 | XTAL_IN | Clock | High-speed crystal oscillator input
Pin 5 | ADC1_IN1 | Analog | 12-bit analog input channel
Pin 6 | PA0   | I/O     | General purpose I/O
Pin 7 | PA1   | I/O     | General purpose I/O
`;

const SAMPLE_ALT_DATASHEET = `
MPN: LM358DR
Package: SOIC-8
Supply Voltage: 5V
1: OUT1 (Analog output)
2: IN1- (Analog inverting input)
3: IN1+ (Analog non-inverting input)
4: GND
8: VCC
PA0 (GPIO)
`;

describe("@modelscript/kicad — Multimodal Datasheet & Prompt-to-PCB Hardware Synthesizer", () => {
  it("parses IC datasheet text into structured MPN, package, voltage, pin roles, and recommended passives", () => {
    const spec = parseDatasheetSpec(SAMPLE_MCU_DATASHEET);

    assert.equal(spec.mpn, "STM32G431CBU6");
    assert.equal(spec.packageName, "QFN-32");
    assert.equal(spec.supplyVoltageV, 3.3);
    assert.equal(spec.pins.length, 7);

    const roleByName = new Map(spec.pins.map((p) => [p.name, p.role]));
    assert.equal(roleByName.get("VDD"), "power");
    assert.equal(roleByName.get("VSS"), "ground");
    assert.equal(roleByName.get("NRST"), "reset");
    assert.equal(roleByName.get("XTAL_IN"), "clock");
    assert.equal(roleByName.get("ADC1_IN1"), "analog");
    assert.equal(roleByName.get("PA0"), "io");

    assert.ok(
      spec.recommendedPassives.some((p) => p.refPrefix === "C" && p.value === "100nF"),
      "Expected 100nF decoupling capacitor recommendation",
    );
    assert.ok(
      spec.recommendedPassives.some((p) => p.refPrefix === "C" && p.value === "10uF"),
      "Expected 10uF bulk decoupling capacitor recommendation",
    );
    assert.ok(
      spec.recommendedPassives.some((p) => p.refPrefix === "R" && p.value === "10k"),
      "Expected 10k reset pull-up resistor recommendation",
    );

    const altSpec = parseDatasheetSpec(SAMPLE_ALT_DATASHEET);
    assert.equal(altSpec.mpn, "LM358DR");
    assert.equal(altSpec.packageName, "SOIC-8");
    assert.equal(altSpec.supplyVoltageV, 5);
    assert.ok(altSpec.pins.some((p) => p.pinNumber === "4" && p.name === "GND" && p.role === "ground"));
    assert.ok(altSpec.pins.some((p) => p.pinNumber === "8" && p.name === "VCC" && p.role === "power"));
    assert.ok(altSpec.pins.some((p) => p.name === "PA0" && p.role === "io"));
  });

  it("synthesizes a complete 40x25mm USB-C + 3.3V LDO + LED + 4-pin header board end-to-end", async () => {
    const result = await synthesizeBoardFromPrompt({
      prompt: "40x25mm USB-C board with 3.3V LDO, status LED, and 4-pin header",
      boardName: "UsbC_Ldo_Breakout",
      seed: 42,
    });

    assert.equal(result.boardName, "UsbC_Ldo_Breakout");
    assert.equal(result.widthMm, 40);
    assert.equal(result.heightMm, 25);
    assert.equal(result.layerCount, 2);

    // Schematic checks
    assert.ok(result.kicadSch.length > 200, "Expected non-empty .kicad_sch");
    const parsedSch = parseKiCadSchematic(result.kicadSch);
    assert.equal(
      parsedSch.diagnostics.length,
      0,
      `Unexpected schematic parse diagnostics: ${JSON.stringify(parsedSch.diagnostics)}`,
    );
    assert.ok(parsedSch.wires.length > 0, "Expected orthogonal wires in .kicad_sch");
    assert.ok(parsedSch.labels.length > 0, "Expected signal labels in .kicad_sch");
    const schNetlist = extractSchematicNetlist(parsedSch);
    assert.ok(schNetlist.netlist.nets.length >= 3, "Expected extracted nets from schematic");

    // PCB checks
    assert.ok(result.kicadPcb.length > 500, "Expected non-empty .kicad_pcb");
    const parsedPcb = parseKiCadBoard(result.kicadPcb);
    assert.equal(
      parsedPcb.diagnostics.length,
      0,
      `Unexpected PCB parse diagnostics: ${JSON.stringify(parsedPcb.diagnostics)}`,
    );
    assert.ok(parsedPcb.footprints.length >= 8, "Expected USB-C, LDO, passives, LED, and header footprints");
    assert.ok(parsedPcb.segments.length > 0, "Expected routed copper segments on PCB");
    assert.ok(parsedPcb.zones.length >= 1, "Expected poured ground zone on PCB");

    // Placement & routing reports
    assert.equal(result.placementReport.overlapCount, 0, "Expected zero component placement overlaps");
    assert.equal(result.placementReport.outOfBoundsCount, 0, "Expected zero out-of-bounds placements");
    assert.ok(result.routeReport.totalSegments > 0, "Expected autorouter to emit segments");
    assert.ok(result.routeReport.routedNets.length > 0, "Expected autorouter to route nets");
    assert.equal(result.routeReport.converged, true, "Expected autorouter convergence");

    // BOM verification
    assert.ok(result.bom.length >= 8, "Expected populated BOM");
    assert.ok(
      result.bom.some((b) => b.mpn === "TYPE-C-31-M-12"),
      "Expected USB-C receptacle MPN in BOM",
    );
    assert.ok(
      result.bom.some((b) => b.mpn === "AMS1117-3.3" && b.jlcpcbBasic === true),
      "Expected JLCPCB Basic 3.3V LDO in BOM",
    );
    assert.ok(
      result.bom.some((b) => b.jlcpcbBasic === true && b.value === "100nF"),
      "Expected JLCPCB Basic 100nF capacitor in BOM",
    );

    // DRC verification
    assert.ok(result.drcReport.totalChecks > 0, "Expected DRC checks to execute");
    const drcErrors = result.drcReport.violations.filter((v) => v.severity === "error");
    assert.equal(drcErrors.length, 0, `Expected zero DRC errors, got: ${JSON.stringify(drcErrors)}`);

    // Enclosure STEP verification
    assert.ok(result.enclosure, "Expected 3D enclosure result");
    assert.ok(result.enclosure.stepEnclosure.includes("ISO-10303-21"), "Expected valid STEP enclosure header");
    assert.ok(result.enclosure.stepCombined.includes("ISO-10303-21"), "Expected valid combined PCBA+enclosure STEP");
    assert.ok(result.enclosure.dimensionsMm.outerWidth > 40);
    assert.ok(result.enclosure.dimensionsMm.outerLength > 25);

    // Fab quote verification
    assert.ok(result.fabQuote, "Expected fab quote comparison");
    assert.equal(result.fabQuote.boardWidthMm, 40);
    assert.equal(result.fabQuote.boardHeightMm, 25);
    assert.ok(result.fabQuote.quotes.length >= 2);
    assert.ok(result.fabQuote.cheapestVendor !== null);

    // Steps log
    assert.ok(result.stepsLog.length >= 6);
  });

  it("incorporates datasheetTexts and respects 4-layer and optional flags", async () => {
    const result = await synthesizeBoardFromPrompt({
      prompt: "55 x 40 mm 4-layer board with 3.3V LDO, button, and I2C header",
      datasheetTexts: [SAMPLE_ALT_DATASHEET],
      includeEnclosure: false,
      includeQuote: false,
    });

    assert.equal(result.widthMm, 55);
    assert.equal(result.heightMm, 40);
    assert.equal(result.layerCount, 4);
    assert.equal(result.parsedDatasheets.length, 1);
    assert.equal(result.parsedDatasheets[0]!.mpn, "LM358DR");
    assert.equal(result.enclosure, undefined);
    assert.equal(result.fabQuote, undefined);
    assert.ok(result.bom.some((b) => b.mpn === "LM358DR"));
    assert.ok(result.routeReport.totalSegments > 0);
  });
});
