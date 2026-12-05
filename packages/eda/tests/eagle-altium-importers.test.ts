// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { parseAltiumAsciiPcbDoc, parseAltiumAsciiSchDoc } from "../src/ecad/importers/altium-ascii.js";
import { parseEagleBoardXml, parseEagleSchematicXml } from "../src/ecad/importers/eagle-xml.js";
import { DEFAULT_DESIGN_RULES, generateManufacturingFiles, runDRC, type PCBLayout } from "../src/ecad/index.js";

function toDrcResult(layout: PCBLayout) {
  return runDRC({
    traces: layout.traces.map((t) => ({
      points: [
        { x: t.start[0], y: t.start[1] },
        { x: t.end[0], y: t.end[1] },
      ],
      width: t.width,
      layer: t.layer,
      netId: t.net,
      selected: false,
    })),
    pads: layout.pads.map((p, idx) => ({
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      ...(p.layers ? { layers: p.layers } : {}),
      ...(p.plated !== undefined ? { plated: p.plated } : {}),
      netId: p.net,
      component: p.component,
      pinName: `${p.component}.${idx + 1}`,
      selected: false,
    })),
    vias: layout.vias.map((v) => ({
      center: { x: v.center[0], y: v.center[1] },
      outerRadius: v.drill / 2 + v.annularRing,
      drillRadius: v.drill / 2,
      netId: v.net,
      selected: false,
    })),
    boardOutline: (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
    rules: DEFAULT_DESIGN_RULES,
    expectedNets: new Map(),
  });
}

describe("Eagle XML Importer (.brd / .sch)", () => {
  const sampleEagleBrd = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE eagle SYSTEM "eagle.dtd">
<eagle version="9.6.2">
<drawing>
<layers>
  <layer number="1" name="Top" color="4" fill="1" visible="yes" active="yes"/>
  <layer number="2" name="Route2" color="1" fill="3" visible="no" active="no"/>
  <layer number="16" name="Bottom" color="1" fill="1" visible="yes" active="yes"/>
  <layer number="20" name="Dimension" color="15" fill="1" visible="yes" active="yes"/>
  <layer number="21" name="tPlace" color="7" fill="1" visible="yes" active="yes"/>
  <layer number="22" name="bPlace" color="7" fill="1" visible="yes" active="yes"/>
</layers>
<board>
  <plain>
    <!-- Intentionally out-of-order outline segments to verify polygon chaining -->
    <wire x1="0" y1="0" x2="60" y2="0" width="0.1" layer="20"/>
    <wire x1="60" y1="40" x2="0" y2="40" width="0.1" layer="20"/>
    <wire x1="60" y1="40" x2="60" y2="0" width="0.1" layer="20"/>
    <wire x1="0" y1="40" x2="0" y2="0" width="0.1" layer="20"/>
    <wire x1="2" y1="38" x2="10" y2="38" width="0.15" layer="21"/>
    <wire x1="2" y1="2" x2="10" y2="2" width="0.15" layer="22"/>
  </plain>
  <libraries>
    <library name="rcl">
      <packages>
        <package name="R0805">
          <wire x1="-1.5" y1="0.9" x2="1.5" y2="0.9" width="0.127" layer="21"/>
          <smd name="1" x="-1" y="0" dx="1.0" dy="1.4" layer="1" roundness="25"/>
          <smd name="2" x="1" y="0" dx="1.0" dy="1.4" layer="1" roundness="25"/>
        </package>
      </packages>
    </library>
    <library name="pinhead">
      <packages>
        <package name="PINHD-1X2">
          <pad name="1" x="-1.27" y="0" drill="0.9" diameter="1.6" shape="square"/>
          <pad name="2" x="1.27" y="0" drill="0.9" diameter="1.6" shape="round"/>
        </package>
      </packages>
    </library>
  </libraries>
  <elements>
    <element name="R1" library="rcl" package="R0805" value="10k" x="10" y="10" rot="R0"/>
    <element name="R2" library="rcl" package="R0805" value="4.7k" x="25" y="15" rot="MR90"/>
    <element name="C1" library="rcl" package="R0805" value="100nF" x="45" y="28" rot="SR45"/>
    <element name="J1" library="pinhead" package="PINHD-1X2" value="HDR2" x="15" y="28" rot="R90"/>
  </elements>
  <signals>
    <signal name="VCC">
      <contactref element="R1" pad="1"/>
      <contactref element="R2" pad="1"/>
      <contactref element="J1" pad="1"/>
      <wire x1="9" y1="10" x2="9" y2="26.73" width="0.3" layer="1"/>
      <wire x1="9" y1="26.73" x2="15" y2="26.73" width="0.3" layer="1"/>
      <wire x1="15" y1="26.73" x2="25" y2="26.73" width="0.3" layer="1"/>
      <via x="25" y="26.73" extent="1-16" drill="0.3" diameter="0.6"/>
      <wire x1="25" y1="26.73" x2="25" y2="16" width="0.3" layer="16"/>
      <wire x1="9" y1="18" x2="20" y2="18" width="0.25" layer="2"/>
    </signal>
    <signal name="GND">
      <contactref element="R1" pad="2"/>
      <contactref element="R2" pad="2"/>
      <contactref element="J1" pad="2"/>
      <wire x1="11" y1="10" x2="20" y2="10" width="0.3" layer="1"/>
      <wire x1="15" y1="29.27" x2="20" y2="29.27" width="0.3" layer="1"/>
      <wire x1="25" y1="14" x2="30" y2="14" width="0.3" layer="16"/>
      <polygon width="0.25" layer="16" isolate="0.254">
        <vertex x="2" y="2"/>
        <vertex x="58" y="2"/>
        <vertex x="58" y="38"/>
        <vertex x="2" y="38"/>
      </polygon>
    </signal>
  </signals>
</board>
</drawing>
</eagle>`;

  it("parses Eagle .brd XML with mirrored/rotated components, layers, outline, vias, and passes DRC & Gerber export", () => {
    const res = parseEagleBoardXml(sampleEagleBrd);
    assert.strictEqual(res.warnings.length, 0, `Unexpected warnings: ${JSON.stringify(res.warnings)}`);
    assert.deepStrictEqual(res.stats, {
      packages: 2,
      elements: 4,
      signals: 2,
      wires: 8,
      vias: 1,
    });

    const { layout } = res;

    // Board outline chained into 4 ordered vertices
    assert.ok(layout.outline);
    assert.strictEqual(layout.outline.vertices.length, 4);

    // Silkscreen lines (2 plain + 3 package silkscreen lines = 5)
    assert.ok(layout.graphicLines);
    assert.strictEqual(layout.graphicLines.length, 5);
    assert.ok(layout.graphicLines.some((l) => l.layer === "TopSilkscreen"));
    assert.ok(layout.graphicLines.some((l) => l.layer === "BottomSilkscreen"));

    // Copper layer mapping (TopCopper, BottomCopper, Inner2)
    assert.ok(layout.traces.some((t) => t.layer === "TopCopper" && t.net === "VCC"));
    assert.ok(layout.traces.some((t) => t.layer === "BottomCopper" && t.net === "VCC"));
    assert.ok(layout.traces.some((t) => t.layer === "Inner2" && t.net === "VCC"));

    // Mirrored MR90 component R2: local pad 1 (-1, 0) -> mirror X (1, 0) -> rot 90 CCW (0, 1) -> (25, 16)
    const r2Pads = layout.pads.filter((p) => p.component === "R2");
    assert.strictEqual(r2Pads.length, 2);
    assert.strictEqual(r2Pads[0]!.layer, "BottomCopper");
    assert.strictEqual(r2Pads[0]!.net, "VCC");
    assert.ok(Math.abs(r2Pads[0]!.center[0] - 25) < 1e-5);
    assert.ok(Math.abs(r2Pads[0]!.center[1] - 16) < 1e-5);
    // Rotated 90 deg -> dx=1.0, dy=1.4 swapped to width=1.4, height=1.0
    assert.strictEqual(r2Pads[0]!.width, 1.4);
    assert.strictEqual(r2Pads[0]!.height, 1.0);
    assert.strictEqual(r2Pads[0]!.shape, "roundrect");

    // SR45 component C1 preserves 45-degree pad rotation
    const c1Pads = layout.pads.filter((p) => p.component === "C1");
    assert.strictEqual(c1Pads.length, 2);
    assert.strictEqual(c1Pads[0]!.rotation, 45);

    // Thru-hole pads on J1
    const j1Pads = layout.pads.filter((p) => p.component === "J1");
    assert.strictEqual(j1Pads.length, 2);
    assert.strictEqual(j1Pads[0]!.drill, 0.9);
    assert.strictEqual(j1Pads[0]!.shape, "rect");
    assert.deepStrictEqual(j1Pads[0]!.layers, ["TopCopper", "BottomCopper"]);

    // Via & Polygon pour
    assert.strictEqual(layout.vias.length, 1);
    assert.strictEqual(layout.vias[0]!.drill, 0.3);
    assert.ok(Math.abs(layout.vias[0]!.annularRing - 0.15) < 1e-6);
    assert.deepStrictEqual(layout.vias[0]!.layers, ["TopCopper", "BottomCopper"]);
    assert.strictEqual(layout.zones?.length, 1);
    assert.strictEqual(layout.zones?.[0]?.layer, "BottomCopper");

    // BOM & Netlist
    assert.strictEqual(layout.bom?.["R1"]?.value, "10k");
    assert.strictEqual(layout.bom?.["R2"]?.footprint, "R0805");
    assert.strictEqual(layout.netlist.components.length, 4);
    const r2Comp = layout.netlist.components.find((c) => c.name === "R2");
    assert.strictEqual(r2Comp?.placement?.layer, "BottomCopper");
    assert.strictEqual(r2Comp?.placement?.angle, 90);

    // Runs cleanly through DRC and manufacturing Gerber/Excellon export
    const drc = toDrcResult(layout);
    const drcErrors = drc.violations.filter((v) => v.severity === "error");
    assert.strictEqual(drcErrors.length, 0, `Unexpected DRC errors: ${JSON.stringify(drcErrors)}`);

    const mfg = generateManufacturingFiles(layout);
    const filenames = mfg.map((f) => f.filename);
    assert.ok(filenames.includes("TopCopper.gbr"));
    assert.ok(filenames.includes("BottomCopper.gbr"));
    assert.ok(filenames.includes("TopSilkscreen.gbr"));
    assert.ok(filenames.includes("BottomSilkscreen.gbr"));
    assert.ok(filenames.includes("BoardOutline.gbr"));
    assert.ok(filenames.includes("drill.xln"));
  });

  it("parses Eagle .sch XML parts and sheet nets", () => {
    const sampleEagleSch = `<?xml version="1.0" encoding="utf-8"?>
<eagle version="9.6.2">
<drawing>
<schematic>
  <libraries>
    <library name="rcl">
      <devicesets>
        <deviceset name="R-EU_">
          <devices>
            <device name="R0805" package="R0805"/>
          </devices>
        </deviceset>
      </devicesets>
    </library>
  </libraries>
  <parts>
    <part name="R1" library="rcl" deviceset="R-EU_" device="R0805" value="10k"/>
    <part name="R2" library="rcl" deviceset="R-EU_" device="R0805" value="4.7k"/>
  </parts>
  <sheets>
    <sheet>
      <nets>
        <net name="VCC">
          <segment>
            <pinref part="R1" gate="G$1" pin="1"/>
            <pinref part="R2" gate="G$1" pin="1"/>
          </segment>
        </net>
        <net name="GND">
          <segment>
            <pinref part="R1" gate="G$1" pin="2"/>
          </segment>
        </net>
      </nets>
    </sheet>
  </sheets>
</schematic>
</drawing>
</eagle>`;

    const res = parseEagleSchematicXml(sampleEagleSch);
    assert.strictEqual(res.warnings.length, 0);
    assert.strictEqual(res.components.length, 2);
    assert.deepStrictEqual(res.components[0], { name: "R1", value: "10k", footprint: "R0805" });
    assert.strictEqual(res.nets.length, 2);
    assert.deepStrictEqual(res.nets[0], { name: "VCC", pins: ["R1.1", "R2.1"] });
  });
});

describe("Altium Designer ASCII Importer (.PcbDoc / .SchDoc)", () => {
  const sampleAltiumPcbDoc = [
    "|RECORD=Net|ID=0|NAME=VCC|",
    "|RECORD=Net|ID=1|NAME=GND|",
    "|RECORD=BoardOutline|VX0=0mm|VY0=0mm|VX1=50mm|VY1=0mm|VX2=50mm|VY2=40mm|VX3=0mm|VY3=40mm|",
    "|RECORD=Component|ID=0|SOURCEDESIGNATOR=U1|PATTERN=SOIC-8|COMMENT=LM358|LAYER=TOP|X=10mm|Y=10mm|ROTATION=0|",
    "|RECORD=Component|ID=1|SOURCEDESIGNATOR=R1|PATTERN=0805|COMMENT=10k|LAYER=BOTTOM|X=100mil|Y=2.54mm|ROTATION=90|",
    "|RECORD=Pad|COMPONENT=0|NAME=1|NET=0|LAYER=TOP|X=10mm|Y=10mm|XSIZE=1.2mm|YSIZE=0.6mm|HOLESIZE=0mm|SHAPE=ROUNDEDRECTANGLE|ROTATION=0|",
    "|RECORD=Pad|COMPONENT=0|NAME=2|NET=1|LAYER=MULTILAYER|X=20mm|Y=10mm|XSIZE=1.6mm|YSIZE=1.6mm|HOLESIZE=0.8mm|SHAPE=ROUND|PLATED=TRUE|",
    "|RECORD=Pad|COMPONENT=1|NAME=1|NET=0|LAYER=BOTTOM|X=100mil|Y=2.54mm|XSIZE=1.0mm|YSIZE=1.4mm|HOLESIZE=0mm|SHAPE=RECTANGLE|ROTATION=90|",
    "|RECORD=Track|LAYER=TOP|NET=0|X1=10mm|Y1=10mm|X2=30mm|Y2=15mm|WIDTH=0.25mm|",
    "|RECORD=Track|LAYER=MID1|NET=1|X1=20mm|Y1=10mm|X2=20mm|Y2=25mm|WIDTH=0.25mm|",
    "|RECORD=Track|LAYER=BOTTOM|NET=0|X1=2.54mm|Y1=2.54mm|X2=30mm|Y2=15mm|WIDTH=10mil|",
    "|RECORD=Track|LAYER=TOPOVERLAY|X1=5mm|Y1=5mm|X2=15mm|Y2=5mm|WIDTH=0.15mm|",
    "|RECORD=Via|NET=0|X=30mm|Y=15mm|DIAMETER=0.6mm|HOLESIZE=0.3mm|STARTLAYER=TOP|ENDLAYER=BOTTOM|",
    "|RECORD=Arc|LAYER=TOP|NET=1|LOCATION.X=25mm|LOCATION.Y=25mm|RADIUS=5mm|STARTANGLE=0|ENDANGLE=90|WIDTH=0.25mm|",
    "|RECORD=Pad|COMPONENT=1|NAME=2|NET=1|LAYER=BOTTOM|X=400|Y=800|XSIZE=40mil|YSIZE=40|HOLESIZE=0|",
  ].join("\n");

  it("parses Altium ASCII .PcbDoc with mil/mm conversion, layer mapping, DRC & Gerber export", () => {
    const res = parseAltiumAsciiPcbDoc(sampleAltiumPcbDoc);
    assert.strictEqual(res.warnings.length, 0);
    assert.deepStrictEqual(res.stats, {
      components: 2,
      pads: 4,
      tracks: 3,
      vias: 1,
      nets: 2,
    });

    const { layout } = res;

    // Verify 100mil === 2.54mm accurately & bare numbers in mil record convert to mm
    const r1Comp = layout.netlist.components.find((c) => c.name === "R1");
    assert.ok(r1Comp?.placement);
    assert.strictEqual(r1Comp.placement.layer, "BottomCopper");
    assert.ok(Math.abs(r1Comp.placement.x - 2.54) < 1e-6);
    assert.ok(Math.abs(r1Comp.placement.y - 2.54) < 1e-6);

    const bareMilPad = layout.pads[3]!;
    assert.ok(Math.abs(bareMilPad.center[0] - 10.16) < 1e-6); // 400mil = 10.16mm
    assert.ok(Math.abs(bareMilPad.center[1] - 20.32) < 1e-6); // 800mil = 20.32mm
    assert.ok(Math.abs(bareMilPad.width - 1.016) < 1e-6); // 40mil = 1.016mm
    assert.ok(Math.abs(bareMilPad.height - 1.016) < 1e-6);

    // Multilayer PTH pad
    const pthPad = layout.pads[1]!;
    assert.strictEqual(pthPad.layer, "TopCopper");
    assert.deepStrictEqual(pthPad.layers, ["TopCopper", "BottomCopper"]);
    assert.strictEqual(pthPad.drill, 0.8);
    assert.strictEqual(pthPad.plated, true);

    // Rotated pad R1.1 (90 deg -> width/height swapped)
    const rotPad = layout.pads[2]!;
    assert.strictEqual(rotPad.layer, "BottomCopper");
    assert.strictEqual(rotPad.width, 1.4);
    assert.strictEqual(rotPad.height, 1.0);

    // Tracks & layers
    assert.strictEqual(layout.traces.length, 3);
    assert.ok(layout.traces.some((t) => t.layer === "Inner1" && t.net === "GND"));
    assert.ok(Math.abs(layout.traces[2]!.width - 0.254) < 1e-6); // 10mil = 0.254mm
    assert.strictEqual(layout.graphicLines?.length, 1);
    assert.strictEqual(layout.graphicLines?.[0]?.layer, "TopSilkscreen");

    // Arc & Via & Outline
    assert.strictEqual(layout.arcs?.length, 1);
    assert.strictEqual(layout.vias.length, 1);
    assert.strictEqual(layout.vias[0]!.drill, 0.3);
    assert.ok(Math.abs(layout.vias[0]!.annularRing - 0.15) < 1e-6);
    assert.strictEqual(layout.outline?.vertices.length, 4);

    // BOM
    assert.strictEqual(layout.bom?.["U1"]?.value, "LM358");
    assert.strictEqual(layout.bom?.["U1"]?.footprint, "SOIC-8");

    // DRC & Manufacturing Export
    const drc = toDrcResult(layout);
    const drcErrors = drc.violations.filter((v) => v.severity === "error");
    assert.strictEqual(drcErrors.length, 0, `Unexpected DRC errors: ${JSON.stringify(drcErrors)}`);

    const mfg = generateManufacturingFiles(layout);
    const filenames = mfg.map((f) => f.filename);
    assert.ok(filenames.includes("TopCopper.gbr"));
    assert.ok(filenames.includes("BottomCopper.gbr"));
    assert.ok(filenames.includes("BoardOutline.gbr"));
    assert.ok(filenames.includes("drill.xln"));
  });

  it("parses Altium ASCII .SchDoc components, parameters, and net labels/power ports", () => {
    const sampleAltiumSchDoc = [
      "|HEADER=Protel for Windows - Schematic Capture Binary File Version 5.0|",
      "|RECORD=31|FONTIDCOUNT=1|",
      "|RECORD=1|LIBREFERENCE=Res|DESIGNATOR=R1|COMMENT=10k|",
      "|RECORD=41|OWNERINDEX=1|NAME=Footprint|TEXT=R_0805|",
      "|RECORD=1|LIBREFERENCE=OpAmp|COMMENT=LM358|",
      "|RECORD=34|OWNERINDEX=3|TEXT=U1|",
      "|RECORD=41|OWNERINDEX=3|NAME=Value|TEXT=LM358DR|",
      "|RECORD=45|OWNERINDEX=3|MODELTYPE=PCBLIB|MODELNAME=SOIC-8|",
      "|RECORD=17|TEXT=VCC|",
      "|RECORD=17|TEXT=GND|",
      "|RECORD=25|TEXT=SDA|",
      "|RECORD=25|TEXT=SCL|",
    ].join("\n");

    const res = parseAltiumAsciiSchDoc(sampleAltiumSchDoc);
    assert.strictEqual(res.warnings.length, 0);
    assert.strictEqual(res.components.length, 2);
    assert.deepStrictEqual(res.components[0], { refDes: "R1", value: "10k", footprint: "R_0805" });
    assert.deepStrictEqual(res.components[1], { refDes: "U1", value: "LM358DR", footprint: "SOIC-8" });
    assert.deepStrictEqual(res.nets, ["VCC", "GND", "SDA", "SCL"]);
  });
});
