// SPDX-License-Identifier: AGPL-3.0-or-later

import { autoroutePcbLayout, fanoutBgaPackages, PcbEditorController, type PCBLayout } from "@modelscript/cad/ecad";
import { parseKiCadBoard } from "@modelscript/kicad/parser";
import { DEFAULT_SCHEMATIC_GRID_MM, SchematicEditorController } from "@modelscript/kicad/schematic-editor";
import { boardMmToVr3d, PcbVrEditSession } from "@modelscript/kicad/vr-edit-session";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createCrossProbeChannel,
  resolvePcbCrossProbeCenter,
  resolveSchematicCrossProbeCenter,
} from "../src/internal/ecad-cross-probe.js";
import {
  appendCopperZone,
  applyDiffPairRouteToLayout,
  applyMeanderToLayout,
  boardToScreen,
  findComponentsInRect,
  findDiffPairPartnerNet,
  findHitComponent,
  findHitPad,
  screenToBoard,
  serializePcbLayoutToKiCad,
  updateComponentMetadata,
} from "../src/internal/InteractivePcbCanvas.js";
import {
  createDefaultSymbolSpec,
  findHitSymbol,
  findSymbolsInRect,
  resolveHierarchySheets,
  SCHEMATIC_SYMBOL_PALETTE,
} from "../src/internal/InteractiveSchematicCanvas.js";
import {
  buildFootprintCatalog,
  BUILTIN_KICAD_FOOTPRINT_CATALOG,
  placeFootprintInLayout,
  searchFootprintCatalog,
} from "../src/internal/KiCadFootprintBrowser.js";
import {
  buildSymbolCatalog,
  BUILTIN_KICAD_SYMBOL_CATALOG,
  searchSymbolCatalog,
} from "../src/internal/KiCadLibraryBrowser.js";
import {
  buildVrLivePreviewScene,
  cadComponentsToRotundaParts,
} from "../src/workbench/panels/visualizer/PcbVrFootprintEditorOverlay.js";
import { runPcbDialectPipeline } from "../src/workbench/util/pcb-tapeout-runner.js";

const SAMPLE_BOARD_SEXPR = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "SIG_A")
  (net 2 "GND")
  (gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts") (width 0.1))
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 10 15)
    (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS"))
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "SIG_A"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 24 15)
    (property "Reference" "R2" (at 0 0 0) (layer "F.SilkS"))
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "SIG_A"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
  )
)`;

function makeBgaTestLayout(): PCBLayout {
  const pads: PCBLayout["pads"] = [];
  const u1Pins: string[] = [];
  const netsMap = new Map<string, Array<{ name: string; component: string; localName: string }>>();
  let idx = 0;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const padName = `${String.fromCharCode(65 + r)}${c + 1}`;
      const net = r === 1 && c === 1 ? "NET_CORE_A" : r === 1 && c === 2 ? "NET_CORE_B" : `NET_${idx}`;
      idx++;
      pads.push({
        component: "U1",
        center: [10 + c * 0.8, 10 + r * 0.8],
        width: 0.4,
        height: 0.4,
        drill: 0,
        shape: "circle",
        layer: "TopCopper",
        net,
      });
      u1Pins.push(padName);
      const list = netsMap.get(net) ?? [];
      list.push({ name: `U1.${padName}`, component: "U1", localName: padName });
      netsMap.set(net, list);
    }
  }
  pads.push(
    {
      component: "R1",
      center: [24, 10.8],
      width: 0.8,
      height: 0.8,
      drill: 0,
      shape: "rect",
      layer: "TopCopper",
      net: "NET_CORE_A",
    },
    {
      component: "R1",
      center: [26, 10.8],
      width: 0.8,
      height: 0.8,
      drill: 0,
      shape: "rect",
      layer: "TopCopper",
      net: "NET_CORE_B",
    },
  );
  netsMap.get("NET_CORE_A")?.push({ name: "R1.1", component: "R1", localName: "1" });
  netsMap.get("NET_CORE_B")?.push({ name: "R1.2", component: "R1", localName: "2" });

  return {
    outline: {
      vertices: [
        [0, 0],
        [32, 0],
        [32, 24],
        [0, 24],
      ],
    },
    pads,
    traces: [],
    vias: [],
    netlist: {
      components: [
        {
          name: "U1",
          pins: u1Pins,
          placement: { footprint: "BGA-16", layer: "TopCopper", x: 11.2, y: 11.2, angle: 0 },
        },
        {
          name: "R1",
          pins: ["1", "2"],
          placement: { footprint: "R_0603", layer: "TopCopper", x: 25, y: 10.8, angle: 0 },
        },
      ],
      nets: Array.from(netsMap.entries()).map(([id, pins]) => ({ id, pins })),
      totalPins: u1Pins.length + 2,
      totalConnections: 2,
    },
  };
}

describe("Wave 2 Interactive ECAD Canvases", () => {
  it("supports screen/board transforms, pad/component hit-testing, and autoroute + fanout -> KiCad serialization", () => {
    const viewBox = { minX: 0, minY: 0, width: 40, height: 30 };
    const svgRect = { left: 100, top: 50, width: 400, height: 300 };

    const boardPt = screenToBoard(300, 200, viewBox, svgRect);
    assert.ok(Math.abs(boardPt.x - 20) < 1e-6);
    assert.ok(Math.abs(boardPt.y - 15) < 1e-6);

    const screenPt = boardToScreen(20, 15, viewBox, svgRect);
    assert.ok(Math.abs(screenPt.x - 300) < 1e-6);
    assert.ok(Math.abs(screenPt.y - 200) < 1e-6);

    const baseLayout = makeBgaTestLayout();
    const hitPad = findHitPad(baseLayout, { x: 24.05, y: 10.85 }, 0.5);
    assert.ok(hitPad !== null);
    assert.strictEqual(hitPad.refdes, "R1");
    assert.strictEqual(hitPad.net, "NET_CORE_A");

    const hitComp = findHitComponent(baseLayout, { x: 10.8, y: 10.8 }, 0.5);
    assert.strictEqual(hitComp, "U1");

    const controller = new PcbEditorController(baseLayout);
    controller.moveComponent("R1", { x: 25, y: 11.6 });

    const fanoutRes = fanoutBgaPackages(controller.getLayout(), { style: "dogbone" });
    assert.ok(fanoutRes.viasAdded > 0);
    controller.updateLayout(fanoutRes.layout);

    const routedRes = autoroutePcbLayout(controller.getLayout(), {
      gridStepMm: 0.25,
      layers: ["TopCopper", "BottomCopper"],
      netFilter: ["NET_CORE_A", "NET_CORE_B"],
    });
    controller.updateLayout(routedRes.layout);
    assert.ok(controller.getLayout().traces.length > 0);

    const kicadOut = serializePcbLayoutToKiCad(controller.getLayout(), SAMPLE_BOARD_SEXPR);
    assert.ok(kicadOut.includes("(kicad_pcb"));
    assert.ok(kicadOut.includes("(segment"));
    assert.ok(kicadOut.includes("(via"));

    const reparsed = parseKiCadBoard(kicadOut);
    assert.strictEqual(reparsed.diagnostics.filter((d) => d.severity === "error").length, 0);
    assert.ok(reparsed.segments.length > 0);
    assert.ok(reparsed.vias.length > 0);
  });

  it("supports Schematic symbol palette, refdes allocation, hit-testing, T-junction wiring, live ERC & ECO sync", () => {
    assert.ok(SCHEMATIC_SYMBOL_PALETTE.some((entry) => entry.libId === "Device:R"));
    assert.ok(SCHEMATIC_SYMBOL_PALETTE.some((entry) => entry.libId === "Device:C"));

    const controller = new SchematicEditorController(undefined, { gridMm: DEFAULT_SCHEMATIC_GRID_MM });
    const specR1 = createDefaultSymbolSpec("Device:R", [], 10, 20);
    assert.strictEqual(specR1.refdes, "R1");
    controller.placeSymbol(specR1);

    const specR2 = createDefaultSymbolSpec("Device:R", ["R1"], 30.48, 20);
    assert.strictEqual(specR2.refdes, "R2");
    controller.placeSymbol(specR2);

    const snapAfterPlace = controller.getState();
    const hit = findHitSymbol(snapAfterPlace, specR1.x, specR1.y, 4);
    assert.strictEqual(hit, "R1");
    assert.strictEqual(findHitSymbol(snapAfterPlace, 200, 200, 4), null);

    // Draw horizontal wire then tap vertically into its midpoint to trigger automatic T-junction
    controller.addWire({ x: specR1.x + 3.81, y: specR1.y }, { x: specR2.x - 3.81, y: specR2.y }, "straight");
    controller.addWire({ x: 20.32, y: specR1.y }, { x: 20.32, y: specR1.y - 7.62 }, "straight");
    controller.addLabel("NET_SIG", 20.32, specR1.y - 7.62, "local");

    const state = controller.getState();
    assert.ok(state.schematic.wires.length >= 2);
    assert.ok(state.schematic.junctions.length >= 1, "Expected automatic T-junction at wire tap point");
    assert.ok(state.netlist.netlist.nets.length >= 1);

    const schSource = controller.exportToKiCadSchematic();
    assert.ok(schSource.includes("(kicad_sch"));
    assert.ok(schSource.includes("(junction"));

    const ecoResult = controller.syncToBoard(SAMPLE_BOARD_SEXPR);
    assert.ok(ecoResult.pcbSource.includes("(kicad_pcb"));
    assert.ok(Array.isArray(ecoResult.eco.addFootprints));
    assert.ok(ecoResult.board.footprints.length >= 2);
  });

  it("Wave 3: builds/searches .kicad_sym symbol catalog and merges project libraries", () => {
    assert.ok(BUILTIN_KICAD_SYMBOL_CATALOG.length >= 20);
    const customSymLib = `(kicad_symbol_lib (version 20231120)
  (symbol "CustomSensor_IMU"
    (property "Reference" "U" (at 0 2.54 0))
    (property "Value" "BMI270" (at 0 -2.54 0))
    (property "Description" "6-axis IMU sensor" (at 0 0 0))
    (symbol "CustomSensor_IMU_1_1"
      (pin power_in line (at -5.08 1.27 0) (length 2.54) (name "VDD") (number "1"))
      (pin bidirectional line (at 5.08 1.27 180) (length 2.54) (name "SDA") (number "2"))
      (pin input line (at 5.08 -1.27 180) (length 2.54) (name "SCL") (number "3"))
      (pin power_in line (at -5.08 -1.27 0) (length 2.54) (name "GND") (number "4"))
    )
  )
)`;
    const catalog = buildSymbolCatalog({
      "libs/sensors.kicad_sym": customSymLib,
    });
    const customMatches = searchSymbolCatalog(catalog, "BMI270", "Project");
    assert.strictEqual(customMatches.length, 1);
    assert.strictEqual(customMatches[0]?.pins.length, 4);

    const mcuMatches = searchSymbolCatalog(catalog, "STM32", "MCUs");
    assert.ok(mcuMatches.some((m) => m.libId.includes("STM32G4")));

    const spec = createDefaultSymbolSpec(customMatches[0]!.libId, ["U1"], 20, 30, catalog);
    assert.strictEqual(spec.refdes, "U2");
    assert.strictEqual(spec.value, "BMI270");
    assert.strictEqual(spec.pins?.length, 4);
  });

  it("Wave 3: supports diff-pair partner matching, copper zones, diff-pair routing, and meander tuning", () => {
    assert.strictEqual(findDiffPairPartnerNet("USB_DP", ["GND", "VCC", "USB_DP", "USB_DN"]), "USB_DN");
    assert.strictEqual(findDiffPairPartnerNet("ETH_TX_N", ["ETH_TX_P", "ETH_TX_N"]), "ETH_TX_P");
    assert.strictEqual(findDiffPairPartnerNet("CLK+", ["CLK+", "CLK-"]), "CLK-");
    assert.strictEqual(findDiffPairPartnerNet("SDA", ["SDA", "SCL"]), null);

    const baseLayout = makeBgaTestLayout();
    const withZone = appendCopperZone(
      baseLayout,
      [
        { x: 1, y: 1 },
        { x: 30, y: 1 },
        { x: 30, y: 22 },
        { x: 1, y: 22 },
      ],
      { net: "GND", layer: "BottomCopper", clearanceMm: 0.3 },
    );
    assert.strictEqual(withZone.zones?.length, 1);

    const zonedSexpr = serializePcbLayoutToKiCad(withZone, SAMPLE_BOARD_SEXPR);
    const parsedZoned = parseKiCadBoard(zonedSexpr);
    assert.ok(parsedZoned.zones.length >= 1, "Expected serialized .kicad_pcb to preserve zones");

    const diffRes = applyDiffPairRouteToLayout(withZone, {
      netP: "USB_DP",
      netN: "USB_DN",
      startP: { x: 4, y: 20 },
      endP: { x: 24, y: 20 },
      layer: "TopCopper",
      widthMm: 0.2,
      spacingMm: 0.2,
    });
    assert.ok(diffRes.segmentsAdded >= 2);
    assert.ok(diffRes.layout.traces.some((t) => t.net === "USB_DP"));
    assert.ok(diffRes.layout.traces.some((t) => t.net === "USB_DN"));

    const meanderRes = applyMeanderToLayout(diffRes.layout, {
      net: "USB_DP",
      targetLengthMm: 28,
      layer: "TopCopper",
      amplitudeMm: 0.6,
      pitchMm: 0.8,
    });
    assert.ok(meanderRes.lobesInserted >= 1);
    assert.ok(meanderRes.addedLengthMm > 0);
    assert.ok(meanderRes.achievedLengthMm >= 24);
  });

  it("Wave 4: builds/searches .kicad_mod footprints, places footprints, and supports marquee select + property inspector", () => {
    assert.ok(BUILTIN_KICAD_FOOTPRINT_CATALOG.length >= 15);

    const customKicadMod = `(footprint "Custom_Sensor_QFN4"
  (layer "F.Cu")
  (descr "Custom 4-pad sensor module")
  (fp_text reference "REF**" (at 0 -2) (layer "F.SilkS"))
  (fp_text value "Custom_Sensor_QFN4" (at 0 2) (layer "F.Fab"))
  (pad "1" smd roundrect (at -0.9 -0.5) (size 0.7 0.5) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "2" smd roundrect (at 0.9 -0.5) (size 0.7 0.5) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "3" smd roundrect (at 0.9 0.5) (size 0.7 0.5) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "4" smd roundrect (at -0.9 0.5) (size 0.7 0.5) (layers "F.Cu" "F.Paste" "F.Mask"))
)`;
    const fpCatalog = buildFootprintCatalog({
      "footprints/Custom_Sensor_QFN4.kicad_mod": customKicadMod,
    });
    const projectMatches = searchFootprintCatalog(fpCatalog, "Custom_Sensor", "Project");
    assert.strictEqual(projectMatches.length, 1);
    assert.strictEqual(projectMatches[0]?.pads.length, 4);

    const bgaEntries = searchFootprintCatalog(fpCatalog, "BGA", "BGA & QFN");
    assert.ok(bgaEntries.some((f) => f.footprintId === "Package_BGA:BGA-16_4x4_P0.8mm"));

    const baseLayout = makeBgaTestLayout();
    const placedRes = placeFootprintInLayout(
      baseLayout,
      projectMatches[0]!,
      { x: 18, y: 18 },
      {
        value: "SNS-100",
        layer: "TopCopper",
        rotationDeg: 90,
      },
    );
    assert.strictEqual(placedRes.refdes, "U2");
    assert.strictEqual(placedRes.layout.pads.length, baseLayout.pads.length + 4);
    assert.strictEqual(placedRes.layout.bom?.["U2"]?.value, "SNS-100");

    // Marquee selection & property metadata updates on PCB
    const rectHits = findComponentsInRect(placedRes.layout, { minX: 9, minY: 9, maxX: 20, maxY: 20 });
    assert.ok(rectHits.includes("U1"));
    assert.ok(rectHits.includes("U2"));
    assert.ok(!rectHits.includes("R1"));

    const updatedMeta = updateComponentMetadata(placedRes.layout, "R1", {
      value: "4.7k",
      mpn: "RC0603FR-074K7L",
      footprint: "Resistor_SMD:R_0603_1608Metric",
    });
    assert.strictEqual(updatedMeta.bom?.["R1"]?.value, "4.7k");
    assert.strictEqual(updatedMeta.bom?.["R1"]?.mpn, "RC0603FR-074K7L");
    assert.strictEqual(
      updatedMeta.netlist.components.find((c) => c.name === "R1")?.placement?.footprint,
      "Resistor_SMD:R_0603_1608Metric",
    );

    // Schematic marquee box selection
    const schCtrl = new SchematicEditorController(undefined, { gridMm: DEFAULT_SCHEMATIC_GRID_MM });
    schCtrl.placeSymbol(createDefaultSymbolSpec("Device:R", [], 12.7, 12.7));
    schCtrl.placeSymbol(createDefaultSymbolSpec("Device:C", [], 50.8, 50.8));
    const schHits = findSymbolsInRect(schCtrl.getState(), { minX: 5, minY: 5, maxX: 25, maxY: 25 });
    assert.deepStrictEqual(schHits, ["R1"]);
  });

  it("Wave 7: supports schematic <-> PCB cross-probing channel and multi-sheet hierarchy resolution", () => {
    const channel = createCrossProbeChannel();
    const seen: string[] = [];
    const unsub = channel.subscribe((ev) => {
      seen.push(`${ev.source}:${ev.kind}:${ev.refDes ?? ev.netName ?? ""}`);
    });
    channel.emit({ kind: "component", refDes: "U1", netName: "NET_CORE_A", source: "schematic" });
    assert.strictEqual(channel.getLastEvent()?.refDes, "U1");
    assert.deepStrictEqual(seen, ["schematic:component:U1"]);
    unsub();

    const baseLayout = makeBgaTestLayout();
    const pcbCenter = resolvePcbCrossProbeCenter({ kind: "component", refDes: "R1", source: "schematic" }, baseLayout);
    assert.ok(pcbCenter !== null);
    assert.ok(Math.abs(pcbCenter.x - 25) < 1e-6);

    const netCenter = resolvePcbCrossProbeCenter(
      { kind: "net", netName: "NET_CORE_B", source: "schematic" },
      baseLayout,
    );
    assert.ok(netCenter !== null);

    const schCtrl = new SchematicEditorController(undefined, { gridMm: DEFAULT_SCHEMATIC_GRID_MM });
    schCtrl.placeSymbol(createDefaultSymbolSpec("Device:R", [], 12.7, 25.4));
    const schCenter = resolveSchematicCrossProbeCenter(
      { kind: "component", refDes: "R1", source: "pcb" },
      schCtrl.getState(),
    );
    assert.ok(schCenter !== null);
    assert.strictEqual(schCenter.refDes, "R1");

    const parentSch = `(kicad_sch
  (version 20231120)
  (sheet (at 50 50) (size 20 15)
    (property "Sheetname" "PowerStage")
    (property "Sheetfile" "power.kicad_sch")
    (pin "VIN" input (at 50 55 180))
    (pin "VOUT" output (at 70 55 0))
  )
  (sheet (at 50 80) (size 20 15)
    (property "Sheetname" "MissingSheet")
    (property "Sheetfile" "missing.kicad_sch")
  )
)`;
    const resolvedSheets = resolveHierarchySheets(parentSch, {
      "sub/power.kicad_sch": "(kicad_sch (version 20231120))",
    });
    assert.strictEqual(resolvedSheets.length, 2);
    assert.strictEqual(resolvedSheets[0]?.sheetName, "PowerStage");
    assert.strictEqual(resolvedSheets[0]?.projectKey, "sub/power.kicad_sch");
    assert.strictEqual(resolvedSheets[0]?.pinCount, 2);
    assert.strictEqual(resolvedSheets[1]?.projectKey, null);
  });

  it("Wave 10: merges ECAD VR signoff callouts and separates Z-axis stackup layers with layerPeelMm", async () => {
    const vrBoard = `(kicad_pcb
  (version 20240108)
  (layers
    (0 "F.Cu" signal)
    (1 "In1.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup (stackup
    (layer "F.Cu" (type "copper") (thickness 0.035))
    (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.2))
    (layer "In1.Cu" (type "copper") (thickness 0.035))
    (layer "dielectric 2" (type "core") (thickness 1.1) (material "FR4") (epsilon_r 4.2))
    (layer "B.Cu" (type "copper") (thickness 0.035))
  ))
  (net 0 "")
  (net 1 "SIG_FAST")
  (gr_rect (start 0 0) (end 30 20) (layer "Edge.Cuts") (width 0.1))
  (footprint "Package_BGA:BGA-64" (layer "F.Cu") (at 10 10)
    (property "Reference" "U99")
    (property "Value" "UNMATCHED_OBSOLETE_CHIP")
    (pad "1" smd rect (at 0 0) (size 0.5 0.5) (layers "F.Cu") (net 1 "SIG_FAST"))
  )
  (footprint "Resistor_SMD:R_0603" (layer "B.Cu") (at 20 10)
    (property "Reference" "R1")
    (property "Value" "10k")
    (pad "1" smd rect (at 0 0) (size 0.8 0.8) (layers "B.Cu") (net 1 "SIG_FAST"))
  )
  (segment (start 10 10) (end 20 10) (width 0.2) (layer "F.Cu") (net 1))
  (segment (start 20 10) (end 25 10) (width 0.2) (layer "B.Cu") (net 1))
  (via (at 20 10) (size 0.5) (drill 0.25) (layers "F.Cu" "B.Cu") (net 1))
)`;

    const baseScene = await runPcbDialectPipeline("kicad", vrBoard, {
      activeFileName: "vr_test.kicad_pcb",
      includeVrSignoffOverlays: true,
      layerPeelMm: 0,
    });
    assert.ok(baseScene.callouts.some((c) => c.code === "SUPPLY_CHAIN" || c.code === "DRC" || c.code === "VIA_EM"));

    const peeledScene = await runPcbDialectPipeline("kicad", vrBoard, {
      activeFileName: "vr_test.kicad_pcb",
      includeVrSignoffOverlays: true,
      layerPeelMm: 5,
    });
    const topMaxY = (comps: typeof baseScene.components) => {
      const top = comps.find((c) => c.name === "Copper_Traces_Top" || /top.*trace|trace.*top/i.test(c.name));
      if (!top) throw new Error(`Expected Copper_Traces_Top mesh, got: ${comps.map((c) => c.name).join(", ")}`);
      const v = top.proceduralMesh.vertices;
      let max = -Infinity;
      for (let i = 1; i < v.length; i += 3) if (v[i]! > max) max = v[i]!;
      return max;
    };
    assert.ok(topMaxY(peeledScene.components) > topMaxY(baseScene.components) + 0.1);
  });

  it("Wave 11: builds live 3D/VR PCBA preview with ratsnest ribbons, selection halo, DRC pins & writeback", () => {
    const session = PcbVrEditSession.fromKiCadSource(SAMPLE_BOARD_SEXPR, {
      gridMm: 0.5,
      snapToGrid: true,
    });
    const frame = session.getFrame();
    const initialPreview = buildVrLivePreviewScene(session, { solderMaskColor: "purple", detailLevel: "low" });
    assert.ok(initialPreview.components.some((c) => c.name === "PCB_VR_Live_Ratsnest"));
    assert.ok(initialPreview.components.some((c) => c.name === "PCB_VR_Selected_Footprint"));
    assert.ok(initialPreview.callouts.some((c) => c.code === "DRC"));

    const startWorld = boardMmToVr3d(24, 15, 0.8, frame);
    const endWorld = boardMmToVr3d(16, 20, 0.8, frame);
    session.beginGrab("R2", startWorld);
    session.updateGrab(endWorld);
    session.commitGrab();
    session.rotateSelected(90);

    const updatedPreview = buildVrLivePreviewScene(session, { solderMaskColor: "purple", detailLevel: "low" });
    assert.ok(updatedPreview.snapshot.totalRatsnestLengthMm > 0);
    assert.ok(updatedPreview.components.some((c) => c.name === "PCB_VR_Live_Ratsnest"));

    const rotundaParts = cadComponentsToRotundaParts(updatedPreview.components);
    const ratsPart = rotundaParts.find((p) => p.name === "PCB_VR_Live_Ratsnest");
    assert.ok(ratsPart?.proceduralMesh?.vertices);
    assert.strictEqual(typeof ratsPart?.color, "string");

    const updatedSource = session.exportKiCadSource();
    const reparsed = parseKiCadBoard(updatedSource);
    const r2 = reparsed.footprints.find((fp) => fp.refDes === "R2");
    assert.ok(r2);
    assert.strictEqual(r2.at[0], 16);
    assert.strictEqual(r2.at[1], 20);
    assert.strictEqual(r2.rotation, 90);
  });
});
