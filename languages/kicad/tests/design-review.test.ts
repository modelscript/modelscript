// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { addFootprintsToKiCadBoard, connectKiCadNets, createEmptyKiCadBoard } from "../src/board-builder.js";
import { runHardwareDesignReview } from "../src/design-review.js";

const CLEAN_MCU_DATASHEET = `
MPN: STM32G431CBU6
Package: SOIC-8
Operating Voltage: 3.3V
Absolute Maximum Ratings: VDD max 3.6V

Pinout Table:
1 | VDD  | Power  | 3.3V digital supply
2 | GND  | Ground | Digital ground
3 | NRST | Reset  | Active-low external reset
4 | SDA  | I/O    | I2C data line
5 | SCL  | I/O    | I2C clock line
6 | PA0  | I/O    | GPIO LED driver
7 | PA1  | I/O    | General purpose I/O
8 | NC   | NC     | Do not connect
`;

function buildSinglePageCompressedPdfBase64(lines: string[]): string {
  const ops = ["BT", "/F1 12 Tf", "72 720 Td"];
  for (let i = 0; i < lines.length; i++) {
    const escaped = lines[i]!.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    if (i > 0) ops.push("T*");
    ops.push(`(${escaped}) Tj`);
  }
  ops.push("ET");
  const compressed = deflateSync(Buffer.from(ops.join("\n"), "utf8"));
  const parts = [
    Buffer.from("%PDF-1.4\n", "latin1"),
    Buffer.from("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n", "latin1"),
    Buffer.from("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n", "latin1"),
    Buffer.from("3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n", "latin1"),
    Buffer.from(`4 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, "latin1"),
    compressed,
    Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
  ];
  return Buffer.concat(parts).toString("base64");
}

describe("@modelscript/kicad — Hardware Design Review Engine", () => {
  it("scores 100 and passes on a clean board with decoupling, reset pull-up, I2C pull-ups, series LED resistor, and matching firmware", () => {
    const empty = createEmptyKiCadBoard({ widthMm: 50, heightMm: 40, boardName: "CleanBoard" });
    const withParts = addFootprintsToKiCadBoard(empty, [
      {
        refDes: "U1",
        footprint: "SOIC-8",
        value: "STM32G431CBU6",
        mpn: "STM32G431CBU6",
        xMm: 20,
        yMm: 20,
        pinCount: 8,
      },
      { refDes: "C1", footprint: "0603", value: "100nF", xMm: 15, yMm: 20 },
      { refDes: "R1", footprint: "0603", value: "10k", xMm: 25, yMm: 15 },
      { refDes: "R2", footprint: "0603", value: "4.7k", xMm: 28, yMm: 18 },
      { refDes: "R3", footprint: "0603", value: "4.7k", xMm: 28, yMm: 22 },
      { refDes: "R4", footprint: "0603", value: "330", xMm: 32, yMm: 25 },
      { refDes: "D1", footprint: "LED_0603", value: "LED_GREEN", xMm: 36, yMm: 25 },
      { refDes: "J1", footprint: "PinHeader_1x4", value: "CONN_01x04", xMm: 42, yMm: 20, pinCount: 4 },
    ]);

    const wired = connectKiCadNets(withParts.kicadSexpr, [
      { netName: "3V3", pins: ["U1.1", "C1.1", "R1.1", "R2.1", "R3.1"] },
      { netName: "GND", pins: ["U1.2", "C1.2", "D1.2", "J1.4"] },
      { netName: "NRST", pins: ["U1.3", "R1.2"] },
      { netName: "SDA", pins: ["U1.4", "R2.2", "J1.1"] },
      { netName: "SCL", pins: ["U1.5", "R3.2", "J1.2"] },
      { netName: "LED_DRV", pins: ["U1.6", "R4.1"] },
      { netName: "LED_ANODE", pins: ["R4.2", "D1.1"] },
      { netName: "PA1", pins: ["U1.7", "J1.3"] },
    ]);

    const report = runHardwareDesignReview({
      kicadPcb: wired.kicadSexpr,
      datasheetTexts: [CLEAN_MCU_DATASHEET],
      firmwareSource: `
        #define LED_PIN PA0
        void setup() {
          pinMode(LED_PIN, OUTPUT);
        }
      `,
      firmwarePinMap: {
        I2C_SDA: "SDA",
        I2C_SCL: "SCL",
      },
    });

    assert.equal(report.passed, true);
    assert.equal(report.score, 100);
    assert.equal(report.summary.critical, 0);
    assert.equal(report.summary.warning, 0);
    assert.equal(report.findings.length, 0);
    assert.equal(report.summary.componentsAudited, 8);
    assert.equal(report.summary.datasheetsScanned, 1);
    assert.ok(report.summary.firmwarePinsChecked >= 3);
  });

  it("detects REV001-REV009 violations across abs-max, floating reset, missing I2C pull-up, polarity swap, LED resistor, and firmware mismatch", () => {
    const empty = createEmptyKiCadBoard({ widthMm: 60, heightMm: 50, boardName: "BuggyBoard" });
    const withParts = addFootprintsToKiCadBoard(empty, [
      {
        refDes: "U1",
        footprint: "SOIC-8",
        value: "STM32G431CBU6",
        mpn: "STM32G431CBU6",
        xMm: 20,
        yMm: 20,
        pinCount: 8,
      },
      { refDes: "U2", footprint: "SOT-23-5", value: "AP2112K-3.3", mpn: "AP2112K-3.3", xMm: 35, yMm: 20, pinCount: 5 },
      { refDes: "D1", footprint: "LED_0603", value: "LED_RED", xMm: 45, yMm: 30 },
      { refDes: "J1", footprint: "PinHeader_1x4", value: "CONN_01x04", xMm: 50, yMm: 20, pinCount: 4 },
    ]);

    // U1:
    //  1 (VDD)  -> 5V (REV004 abs-max > 3.6V + REV003 missing decoupling cap on 5V)
    //  2 (GND)  -> GND
    //  3 (NRST) -> unconnected (REV005 floating reset + REV001 unconnected pad)
    //  4 (SDA)  -> SDA connected to J1.1 (REV006 missing I2C pull-up)
    //  5 (SCL)  -> SCL connected to J1.2 (REV006 missing I2C pull-up)
    //  6 (PA0)  -> LED_DRV connected directly to D1.1, D1.2 to GND (REV009 no series resistor)
    //  7 (PA1)  -> DANGLING_NET (REV002 single-pin dangling net)
    //  8 (NC)   -> unconnected (ignored because NC)
    // U2 (AP2112K-3.3):
    //  1 (VIN)  -> GND (REV007 power-to-ground polarity swap!)
    //  2 (GND)  -> 5V  (REV007 ground-to-power polarity swap!)
    //  3 (EN)   -> 5V
    //  4 (NC)   -> unconnected
    //  5 (VOUT) -> 3V3 connected to J1.3
    const wired = connectKiCadNets(withParts.kicadSexpr, [
      { netName: "5V", pins: ["U1.1", "U2.2", "U2.3"] },
      { netName: "GND", pins: ["U1.2", "U2.1", "D1.2", "J1.4"] },
      { netName: "SDA", pins: ["U1.4", "J1.1"] },
      { netName: "SCL", pins: ["U1.5", "J1.2"] },
      { netName: "LED_DRV", pins: ["U1.6", "D1.1"] },
      { netName: "DANGLING_NET", pins: ["U1.7"] },
      { netName: "3V3", pins: ["U2.5", "J1.3"] },
    ]);

    const ldoPdfBase64 = buildSinglePageCompressedPdfBase64([
      "MPN: AP2112K-3.3",
      "Package: SOT-23-5",
      "Absolute Maximum Ratings: VIN max 6.0V",
      "1 | VIN  | Power  | Input supply",
      "2 | GND  | Ground | Ground",
      "3 | EN   | Reset  | Enable input",
      "4 | NC   | NC     | No connect",
      "5 | VOUT | Power  | Regulated 3.3V output",
    ]);

    const report = runHardwareDesignReview({
      kicadPcb: wired.kicadSexpr,
      datasheetTexts: [CLEAN_MCU_DATASHEET],
      datasheetPdfsBase64: [ldoPdfBase64],
      firmwareSource: `
        #define MOTOR_PIN PA9
        void setup() {
          pinMode(PB12, OUTPUT);
          uint16_t p = GPIO_Pin_15;
        }
      `,
      firmwarePinMap: {
        BUZZER_PIN: "PC13",
      },
    });

    assert.equal(report.passed, false);
    assert.equal(report.summary.datasheetsScanned, 2);

    const rules = new Set(report.findings.map((f) => f.rule));
    for (const expectedRule of [
      "REV001",
      "REV002",
      "REV003",
      "REV004",
      "REV005",
      "REV006",
      "REV007",
      "REV008",
      "REV009",
    ]) {
      assert.ok(rules.has(expectedRule), `Expected finding for rule ${expectedRule}`);
    }

    // Verify citations on datasheet-driven critical findings
    const rev004 = report.findings.find((f) => f.rule === "REV004");
    assert.ok(rev004);
    assert.equal(rev004.severity, "critical");
    assert.ok(rev004.citation);
    assert.equal(rev004.citation.page, 1);

    const rev005 = report.findings.find((f) => f.rule === "REV005");
    assert.ok(rev005);
    assert.equal(rev005.severity, "critical");
    assert.equal(rev005.component, "U1");
    assert.equal(rev005.pin, "3");
    assert.ok(rev005.citation);

    const rev007 = report.findings.filter((f) => f.rule === "REV007");
    assert.equal(rev007.length, 2);
    assert.ok(rev007.every((f) => f.severity === "critical" && f.component === "U2"));

    const rev008 = report.findings.filter((f) => f.rule === "REV008");
    assert.equal(rev008.length, 4);

    // Verify score formula: max(0, 100 - 25*critical - 8*warning - 2*info)
    const expectedScore = Math.max(
      0,
      100 - 25 * report.summary.critical - 8 * report.summary.warning - 2 * report.summary.info,
    );
    assert.equal(report.score, expectedScore);
  });
});
