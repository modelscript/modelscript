// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { kicadToAtopile, zenerToAtopile } from "../src/kicad-import.js";
import { lintAtopile } from "../src/lints/index.js";
import { elaborateAtopile } from "../src/netlist.js";
import { parseAtopile } from "../src/parser/atopile-parser.js";

describe("@modelscript/atopile — KiCad & Diode Zener Reverse Importers", () => {
  it("reverse-imports .kicad_pcb with passives, LED, IC footprint, nets, segments, and vias into valid .ato", () => {
    const kicadPcb = `(kicad_pcb (version 20240108) (generator "pcbnew")
  (title_block
    (title "LedSensorBoard")
  )
  (net 0 "")
  (net 1 "+3V3")
  (net 2 "GND")
  (net 3 "LED_A")
  (net 4 "/I2C/SDA")

  (footprint "Resistor_SMD:R_0603_1608Metric" (layer "F.Cu")
    (property "Reference" "R1")
    (property "Value" "330ohm")
    (property "MPN" "RC0603FR-07330RL")
    (pad "1" smd roundrect (net 1 "+3V3"))
    (pad "2" smd roundrect (net 3 "LED_A"))
  )

  (footprint "Capacitor_SMD:C_0603_1608Metric" (layer "F.Cu")
    (fp_text reference "C1" (at 0 -1.4))
    (fp_text value "100nF" (at 0 1.4))
    (pad "1" smd roundrect (net 1 "+3V3"))
    (pad "2" smd roundrect (net 2 "GND"))
  )

  (footprint "LED_SMD:LED_0805_2012Metric" (layer "F.Cu")
    (property "Reference" "D1")
    (property "Value" "Green")
    (pad "1" smd roundrect (net 3 "LED_A"))
    (pad "2" smd roundrect (net 2 "GND"))
  )

  (footprint "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" (layer "F.Cu")
    (property "Reference" "U1")
    (property "Value" "AT24C256")
    (property "MPN" "AT24C256C-SSHL-T")
    (pad "1" smd rect (net 2 "GND"))
    (pad "4" smd roundrect (net 2 "GND"))
    (pad "5" smd roundrect (net 4 "/I2C/SDA"))
    (pad "8" smd roundrect (net 1 "+3V3"))
  )

  (segment (start 10 10) (end 15 10) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 15 10) (end 15 14) (width 0.25) (layer "F.Cu") (net 1))
  (via (at 15 14) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
  (zone (net 2) (net_name "GND") (layer "B.Cu"))
  (gr_text "REV 1.0" (at 5 5) (layer "F.SilkS"))
)`;

    const res = kicadToAtopile(kicadPcb);

    assert.equal(res.moduleName, "LedSensorBoard");
    assert.equal(res.componentCount, 4);
    assert.equal(res.netCount, 4);

    assert.ok(res.atopileSource.includes("module LedSensorBoard:"));
    assert.ok(res.atopileSource.includes("signal net_3V3"));
    assert.ok(res.atopileSource.includes("signal GND"));
    assert.ok(res.atopileSource.includes("signal LED_A"));
    assert.ok(res.atopileSource.includes("signal I2C_SDA"));
    assert.ok(res.atopileSource.includes("R1 = new Resistor"));
    assert.ok(res.atopileSource.includes('R1.mpn = "RC0603FR-07330RL"'));
    assert.ok(res.atopileSource.includes("C1 = new Capacitor"));
    assert.ok(res.atopileSource.includes("D1 = new LED"));
    assert.ok(res.atopileSource.includes("U1 = new Component_U1"));
    assert.ok(res.atopileSource.includes("R1.p1 ~ net_3V3"));
    assert.ok(res.atopileSource.includes("U1.pin_5 ~ I2C_SDA"));

    // Verify translation loss entries
    const categories = new Set(res.lossReport.losses.map((l) => l.category));
    assert.ok(categories.has("unmapped_footprint"));
    assert.ok(categories.has("unrouted_layout_detail"));
    assert.ok(res.lossReport.losses.some((l) => l.category === "unmapped_footprint" && l.element === "U1"));
    assert.ok(res.lossReport.losses.some((l) => l.category === "unrouted_layout_detail" && l.element === "segment"));
    assert.ok(res.lossReport.losses.some((l) => l.category === "unrouted_layout_detail" && l.element === "via"));
    assert.ok(res.lossReport.fidelityScore > 0 && res.lossReport.fidelityScore < 100);

    // Generated .ato must parse, lint, and elaborate cleanly
    const parsed = parseAtopile(res.atopileSource);
    assert.equal(parsed.diagnostics.length, 0, `Parser diagnostics: ${JSON.stringify(parsed.diagnostics)}`);
    const lintDiags = lintAtopile(parsed);
    assert.equal(lintDiags.length, 0, `Lint diagnostics: ${JSON.stringify(lintDiags)}`);

    const elaborated = elaborateAtopile(parsed);
    assert.equal(elaborated.entryModule, "LedSensorBoard");
    assert.equal(elaborated.netlist.components.length, 4);
    assert.equal(elaborated.netlist.nets.length, 4);
    assert.equal(elaborated.pinNetMap.get("R1.p1"), "net_3V3");
    assert.equal(elaborated.pinNetMap.get("R1.p2"), "LED_A");
    assert.equal(elaborated.pinNetMap.get("U1.pin_5"), "I2C_SDA");
    assert.equal(elaborated.bom["R1"]?.mpn, "RC0603FR-07330RL");
    assert.equal(elaborated.bom["U1"]?.value, "AT24C256");
  });

  it("records approximated_value for missing or '~' KiCad values and supports moduleName override", () => {
    const kicadMinimal = `(kicad_pcb
  (net 1 "VIN")
  (net 2 "GND")
  (footprint "Resistor_SMD:R_0402_1005Metric"
    (property "Reference" "R9")
    (property "Value" "~")
    (property "Tolerance" "0.1%")
    (pad "1" smd roundrect (net 1 "VIN"))
    (pad "2" smd roundrect (net 2 "GND"))
  )
)`;
    const res = kicadToAtopile(kicadMinimal, { moduleName: "CustomPowerStage" });
    assert.equal(res.moduleName, "CustomPowerStage");
    assert.equal(res.componentCount, 1);
    assert.equal(res.netCount, 2);
    assert.ok(res.lossReport.losses.some((l) => l.category === "approximated_value" && l.element === "R9"));
    assert.ok(res.lossReport.losses.some((l) => l.category === "dropped_property" && l.element === "R9.Tolerance"));

    const parsed = parseAtopile(res.atopileSource);
    assert.equal(parsed.diagnostics.length, 0);
  });

  it("bridges Diode Zener (.zen) constructs to .ato and flags unsupported Starlark loops", () => {
    const zenerSource = `
Module("PowerStage")

vcc = Power("3V3")
gnd = Ground("GND")
vout = Net("VOUT")
sda = io("SDA", Net)

Resistor(
    name="R_top",
    value="10kohm",
    package="0603",
    P1=vcc,
    P2=vout,
)

Capacitor(name="C_decouple", value="100nF", footprint="0402", P1=vout, P2=gnd)

Component(
    name="U_sensor",
    footprint="Package_SON:WSON-8",
    value="TMP117",
    mpn="TMP117AIDRVR",
    pins={
        "VCC": vcc,
        "GND": gnd,
        "SDA": sda,
        "1": vout,
    },
)

for i in range(4):
    Resistor(name="R_arr_" + str(i), value="1k", P1=vcc, P2=gnd)
`;

    const res = zenerToAtopile(zenerSource);

    assert.equal(res.moduleName, "PowerStage");
    assert.equal(res.componentCount, 3);
    assert.equal(res.netCount, 4);

    assert.ok(res.atopileSource.includes("module PowerStage:"));
    assert.ok(res.atopileSource.includes("signal net_3V3"));
    assert.ok(res.atopileSource.includes("signal GND"));
    assert.ok(res.atopileSource.includes("signal VOUT"));
    assert.ok(res.atopileSource.includes("signal SDA"));
    assert.ok(res.atopileSource.includes("R_top = new Resistor"));
    assert.ok(res.atopileSource.includes("C_decouple = new Capacitor"));
    assert.ok(res.atopileSource.includes("U_sensor = new Component_U_sensor"));
    assert.ok(res.atopileSource.includes("R_top.p1 ~ net_3V3"));
    assert.ok(res.atopileSource.includes("R_top.p2 ~ VOUT"));
    assert.ok(res.atopileSource.includes("U_sensor.SDA ~ SDA"));
    assert.ok(res.atopileSource.includes("U_sensor.pin_1 ~ VOUT"));

    const unsupported = res.lossReport.losses.filter((l) => l.category === "unsupported_construct");
    assert.equal(unsupported.length, 1);
    assert.equal(unsupported[0]?.severity, "warning");
    assert.ok(res.lossReport.fidelityScore < 100);

    // Generated .ato must parse, lint, and elaborate cleanly
    const parsed = parseAtopile(res.atopileSource);
    assert.equal(parsed.diagnostics.length, 0, `Parser diagnostics: ${JSON.stringify(parsed.diagnostics)}`);
    const lintDiags = lintAtopile(parsed);
    assert.equal(lintDiags.length, 0, `Lint diagnostics: ${JSON.stringify(lintDiags)}`);

    const elaborated = elaborateAtopile(parsed);
    assert.equal(elaborated.entryModule, "PowerStage");
    assert.equal(elaborated.netlist.components.length, 3);
    assert.equal(elaborated.pinNetMap.get("R_top.p1"), "net_3V3");
    assert.equal(elaborated.pinNetMap.get("U_sensor.SDA"), "SDA");
    assert.equal(elaborated.pinNetMap.get("U_sensor.pin_1"), "VOUT");
    assert.equal(elaborated.bom["U_sensor"]?.mpn, "TMP117AIDRVR");
  });
});
