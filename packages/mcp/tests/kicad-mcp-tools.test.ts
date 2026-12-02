// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseKiCadBoard } from "@modelscript/kicad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import type { ServerContext } from "../src/types.js";

interface RegisteredToolEntry {
  handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
}

const CLEAN_50_OHM_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
      (layer "In1.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 2" (type "core") (thickness 1.0) (material "FR4") (epsilon_r 4.3))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "GND")
  (net 2 "RF_OUT")
  (net 3 "USB_P")
  (net 4 "USB_N")
  (segment (start 0 0) (end 40 0) (width 0.36) (layer "F.Cu") (net 2))
  (segment (start 0 5) (end 30 5) (width 0.36) (layer "F.Cu") (net 3))
  (segment (start 0 7) (end 30 7) (width 0.36) (layer "F.Cu") (net 4))
)`;

const VIOLATING_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "HIGH_Z_SIG")
  (net 2 "PWR_5V")
  (net 3 "CLK_AGGRESSOR")
  (net 4 "DATA_VICTIM")
  (net 5 "PCI_P")
  (net 6 "PCI_N")
  (segment (start 0 0) (end 30 0) (width 0.12) (layer "F.Cu") (net 1))
  (segment (start 0 10) (end 25 10) (width 0.15) (layer "F.Cu") (net 2))
  (segment (start 0 20) (end 20 20) (width 0.36) (layer "F.Cu") (net 3))
  (segment (start 0 20.46) (end 20 20.46) (width 0.36) (layer "F.Cu") (net 4))
  (segment (start 0 30) (end 20 30) (width 0.36) (layer "F.Cu") (net 5))
  (segment (start 0 33) (end 23.5 33) (width 0.36) (layer "F.Cu") (net 6))
)`;

const ECO_SCH = `(kicad_sch
  (version 20231120)
  (lib_symbols
    (symbol "Device:R"
      (symbol "R_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
      )
    )
  )
  (symbol (lib_id "Device:R") (at 50 50 0)
    (property "Reference" "R1")
    (property "Value" "10k")
    (property "Footprint" "Resistor_SMD:R_0603")
  )
  (symbol (lib_id "Device:R") (at 70 50 0)
    (property "Reference" "R2")
    (property "Value" "4.7k")
    (property "Footprint" "Resistor_SMD:R_0603")
  )
  (label "VCC" (at 50 46.19 0))
  (label "GND" (at 50 53.81 0))
  (label "VCC" (at 70 46.19 0))
  (label "GND" (at 70 53.81 0))
)`;

const DRIFTED_PCB = `(kicad_pcb
  (version 20240108)
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (footprint "Resistor_SMD:R_0805"
    (layer "F.Cu")
    (at 20 20)
    (property "Reference" "R1")
    (property "Value" "22k")
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
  )
  (footprint "Capacitor_SMD:C_0603"
    (layer "F.Cu")
    (at 40 20)
    (property "Reference" "C99")
    (property "Value" "100nF")
  )
  (gr_rect (start 0 0) (end 80 50) (layer "Edge.Cuts") (width 0.1))
)`;

const SI_THERMAL_STL_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 0.2) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "+3V3")
  (net 2 "GND")
  (net 3 "DATA_A")
  (net 4 "DATA_B")
  (footprint "Capacitor_SMD:C_0603"
    (layer "F.Cu")
    (at 25 10)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu") (net 1 "+3V3"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu") (net 2 "GND"))
  )
  (gr_rect (start 0 0) (end 60 40) (layer "Edge.Cuts") (width 0.1))
  (segment (start 0 0) (end 50 0) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 0 0.45) (end 50 0.45) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 0 10) (end 50 10) (width 0.6) (layer "F.Cu") (net 1))
  (segment (start 0 15) (end 50 15) (width 1.0) (layer "B.Cu") (net 2))
)`;

const RLVR_BASE_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 1.53) (material "FR4") (epsilon_r 4.3))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (footprint "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (at 20 20)
    (property "Reference" "R1")
    (property "Value" "10k")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (gr_rect (start 0 0) (end 50 36) (layer "Edge.Cuts") (width 0.1))
  (segment (start 10 10) (end 19.2 20) (width 0.25) (layer "F.Cu") (net 1))
  (zone (net 2) (net_name "GND") (layer "B.Cu")
    (connect_pads (clearance 0.3))
    (polygon (pts (xy 1 1) (xy 49 1) (xy 49 35) (xy 1 35)))
  )
)`;

describe("KiCad Advanced ECAD MCP Tools", () => {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const tools = (
    server as unknown as {
      _registeredTools: Record<string, RegisteredToolEntry>;
    }
  )._registeredTools;

  it("ecad_kicad_verify_formal certifies clean boards and synthesizes repairs on violating boards", async () => {
    const tool = tools["ecad_kicad_verify_formal"];
    assert.ok(tool, "ecad_kicad_verify_formal must be registered");

    const satRes = await tool.handler({
      boardSource: CLEAN_50_OHM_PCB,
      targetZ0Ohm: 50,
      z0TolOhm: 6,
      maxSkewMm: 0.5,
      maxCrosstalkNext: 0.05,
    });
    assert.ok(!satRes.isError, `Unexpected error: ${satRes.content[0]?.text}`);
    const satPayload = JSON.parse(satRes.content[0]!.text) as {
      sat: boolean;
      summary: string;
      certificates: Array<{ net: string; certified: boolean }>;
      repairs: unknown[];
      skewDiagnosticsCount: number;
      proofManifest: { isCertifiedCompliant: boolean; items: unknown[] };
    };
    assert.strictEqual(satPayload.sat, true);
    assert.ok(satPayload.summary.startsWith("SAT:"));
    assert.strictEqual(satPayload.certificates.length, 3);
    assert.strictEqual(satPayload.repairs.length, 0);
    assert.strictEqual(satPayload.skewDiagnosticsCount, 0);
    assert.strictEqual(satPayload.proofManifest.isCertifiedCompliant, true);
    assert.ok(satPayload.proofManifest.items.length >= 4);

    const unsatRes = await tool.handler({
      boardSource: VIOLATING_PCB,
      targetZ0Ohm: 50,
      z0TolOhm: 5,
      maxSkewMm: 0.5,
      maxCrosstalkNext: 0.05,
      netCurrentsA: { PWR_5V: 2.5 },
    });
    assert.ok(!unsatRes.isError, `Unexpected error: ${unsatRes.content[0]?.text}`);
    const unsatPayload = JSON.parse(unsatRes.content[0]!.text) as {
      sat: boolean;
      summary: string;
      repairs: Array<{ kind: string; target: string; suggestedValue: number }>;
      skewDiagnosticsCount: number;
      proofManifest: { isCertifiedCompliant: boolean };
    };
    assert.strictEqual(unsatPayload.sat, false);
    assert.ok(unsatPayload.summary.startsWith("UNSAT:"));
    assert.ok(unsatPayload.skewDiagnosticsCount >= 1);
    assert.strictEqual(unsatPayload.proofManifest.isCertifiedCompliant, false);
    const repairKinds = new Set(unsatPayload.repairs.map((r) => r.kind));
    assert.ok(repairKinds.has("trace_width"));
    assert.ok(repairKinds.has("ampacity_width"));
    assert.ok(repairKinds.has("trace_spacing"));
    assert.ok(repairKinds.has("diff_pair_length"));
  });

  it("ecad_kicad_eco_tgg builds TGG correspondences and applies schematic-to-board ECO", async () => {
    const tool = tools["ecad_kicad_eco_tgg"];
    assert.ok(tool, "ecad_kicad_eco_tgg must be registered");

    const previewRes = await tool.handler({
      schematicSource: ECO_SCH,
      boardSource: DRIFTED_PCB,
      applyEco: false,
      modelicaPrefix: "PowerStage",
    });
    assert.ok(!previewRes.isError, `Unexpected error: ${previewRes.content[0]?.text}`);
    const previewPayload = JSON.parse(previewRes.content[0]!.text) as {
      thread: {
        links: Array<{ kind: string; sourceId: string; targetId: string }>;
        unlinkedSchematicRefs: string[];
        unlinkedBoardRefs: string[];
        modelicaBindings: string[];
        mcadAnchors: unknown[];
        tggRulesCount: number;
      };
      eco: {
        addFootprints: Array<{ refDes: string }>;
        removeFootprints: string[];
        updateValues: Array<{ refDes: string; from: string; to: string }>;
        updateFootprints: Array<{ refDes: string; from: string; to: string }>;
        netChanges: Array<{ refDes: string; pad: string; toNet: string }>;
      };
      updatedBoardSource?: string;
    };

    assert.strictEqual(previewPayload.updatedBoardSource, undefined);
    assert.ok(previewPayload.thread.tggRulesCount >= 4);
    assert.ok(previewPayload.thread.modelicaBindings.some((b) => b.startsWith("PowerStage.")));
    assert.deepStrictEqual(previewPayload.thread.unlinkedSchematicRefs, ["R2"]);
    assert.deepStrictEqual(previewPayload.thread.unlinkedBoardRefs, ["C99"]);
    assert.strictEqual(previewPayload.eco.addFootprints[0]?.refDes, "R2");
    assert.deepStrictEqual(previewPayload.eco.removeFootprints, ["C99"]);
    assert.deepStrictEqual(previewPayload.eco.updateValues, [{ refDes: "R1", from: "22k", to: "10k" }]);

    const applyRes = await tool.handler({
      schematicSource: ECO_SCH,
      boardSource: DRIFTED_PCB,
      applyEco: true,
    });
    assert.ok(!applyRes.isError, `Unexpected error: ${applyRes.content[0]?.text}`);
    const applyPayload = JSON.parse(applyRes.content[0]!.text) as {
      updatedBoardSource?: string;
    };
    assert.ok(
      typeof applyPayload.updatedBoardSource === "string" && applyPayload.updatedBoardSource.includes("(kicad_pcb"),
    );
    const reparsed = parseKiCadBoard(applyPayload.updatedBoardSource);
    const refs = new Set(reparsed.footprints.map((fp) => fp.refDes));
    assert.ok(refs.has("R1"));
    assert.ok(refs.has("R2"));
    assert.ok(!refs.has("C99"));
  });

  it("ecad_kicad_si_thermal_stl runs Touchstone, electro-thermal, and STL waveform checks", async () => {
    const tool = tools["ecad_kicad_si_thermal_stl"];
    assert.ok(tool, "ecad_kicad_si_thermal_stl must be registered");

    const allRes = await tool.handler({
      boardSource: SI_THERMAL_STL_PCB,
      mode: "all",
      netA: "DATA_A",
      netB: "DATA_B",
      ambientTempC: 25,
      defaultCurrentA: 1.0,
      maxDroopV: 0.4,
      maxOvershootV: 4.9,
    });
    assert.ok(!allRes.isError, `Unexpected error: ${allRes.content[0]?.text}`);
    const allPayload = JSON.parse(allRes.content[0]!.text) as {
      mode: string;
      touchstone: { format: string; netA: string; netB?: string; content: string };
      thermal: { converged: boolean; ambientTempC: number; maxTempC: number; tempGridC: number[][] };
      stl: {
        allSatisfied: boolean;
        minRobustness: number;
        results: Array<{ id: string; satisfied: boolean; robustness: number }>;
        trace: { time: number[]; signals: Record<string, number[]> };
      };
    };

    assert.strictEqual(allPayload.mode, "all");
    assert.strictEqual(allPayload.touchstone.format, "s4p");
    assert.strictEqual(allPayload.touchstone.netA, "DATA_A");
    assert.strictEqual(allPayload.touchstone.netB, "DATA_B");
    assert.ok(allPayload.touchstone.content.includes("# HZ S DB R 50"));

    assert.strictEqual(allPayload.thermal.converged, true);
    assert.ok(allPayload.thermal.maxTempC > allPayload.thermal.ambientTempC);
    assert.ok(allPayload.thermal.tempGridC.length > 0);

    assert.strictEqual(allPayload.stl.allSatisfied, true);
    assert.ok(allPayload.stl.minRobustness > 0);
    assert.strictEqual(allPayload.stl.results.length, 3);
    assert.ok(Array.isArray(allPayload.stl.trace.time) && allPayload.stl.trace.time.length > 50);
    assert.ok(Array.isArray(allPayload.stl.trace.signals["V_sig"]));
    assert.ok(Array.isArray(allPayload.stl.trace.signals["V_pdn"]));

    const tightStlRes = await tool.handler({
      boardSource: SI_THERMAL_STL_PCB,
      mode: "stl",
      defaultCurrentA: 1.5,
      maxDroopV: 0.005,
      maxOvershootV: 3.35,
    });
    assert.ok(!tightStlRes.isError, `Unexpected error: ${tightStlRes.content[0]?.text}`);
    const tightPayload = JSON.parse(tightStlRes.content[0]!.text) as {
      mode: string;
      touchstone?: unknown;
      thermal?: unknown;
      stl: { allSatisfied: boolean; minRobustness: number };
    };
    assert.strictEqual(tightPayload.mode, "stl");
    assert.strictEqual(tightPayload.touchstone, undefined);
    assert.strictEqual(tightPayload.thermal, undefined);
    assert.strictEqual(tightPayload.stl.allSatisfied, false);
    assert.ok(tightPayload.stl.minRobustness < 0);
  });

  it("ecad_kicad_rlvr_dataset compiles multi-domain hypergraphs and generates verified fault-repair datasets", async () => {
    const tool = tools["ecad_kicad_rlvr_dataset"];
    assert.ok(tool, "ecad_kicad_rlvr_dataset must be registered");

    const hgRes = await tool.handler({
      boardSource: DRIFTED_PCB,
      schematicSource: ECO_SCH,
      mode: "hypergraph",
    });
    assert.ok(!hgRes.isError, `Unexpected error: ${hgRes.content[0]?.text}`);
    const hgPayload = JSON.parse(hgRes.content[0]!.text) as {
      nodes: Array<{ id: string; kind: string; features: number[] }>;
      edges: Array<{ id: string; kind: string; nodeIds: string[] }>;
      labels: { totalLengthMm: number; skewDiagnosticsCount: number; netCount: number };
    };
    const nodeKinds = new Set(hgPayload.nodes.map((n) => n.kind));
    const edgeKinds = new Set(hgPayload.edges.map((e) => e.kind));
    assert.ok(nodeKinds.has("footprint"));
    assert.ok(nodeKinds.has("symbol"));
    assert.ok(edgeKinds.has("sch_pcb_link"));
    assert.ok(edgeKinds.has("electrical_net"));
    assert.ok(hgPayload.labels.netCount >= 2);

    const dsRes = await tool.handler({
      boardSource: RLVR_BASE_PCB,
      mode: "fault_repair",
      seed: 42,
      count: 4,
    });
    assert.ok(!dsRes.isError, `Unexpected error: ${dsRes.content[0]?.text}`);
    const dsPayload = JSON.parse(dsRes.content[0]!.text) as {
      mode: string;
      count: number;
      samples: Array<{
        id: string;
        faultKind: string;
        brokenSource: string;
        fixedSource: string;
        verifiedFault: boolean;
        verifiedRepair: boolean;
      }>;
    };
    assert.strictEqual(dsPayload.mode, "fault_repair");
    assert.strictEqual(dsPayload.count, 4);
    assert.strictEqual(dsPayload.samples.length, 4);
    for (const s of dsPayload.samples) {
      assert.strictEqual(s.verifiedFault, true, `Sample ${s.id} should have verifiedFault=true`);
      assert.strictEqual(s.verifiedRepair, true, `Sample ${s.id} should have verifiedRepair=true`);
    }
  });

  it("ecad_kicad_repair repairs violating boards until formal verification and DRC certify", async () => {
    const tool = tools["ecad_kicad_repair"];
    assert.ok(tool, "ecad_kicad_repair must be registered");

    const res = await tool.handler({
      boardSource: VIOLATING_PCB,
      targetZ0Ohm: 50,
      z0TolOhm: 8,
      maxSkewMm: 0.5,
      maxCrosstalkNext: 0.08,
    });
    assert.ok(!res.isError, `Unexpected error: ${res.content[0]?.text}`);
    const payload = JSON.parse(res.content[0]!.text) as {
      converged: boolean;
      initialSat: boolean;
      finalSat: boolean;
      appliedRepairs: string[];
      proofManifest: { isCertifiedCompliant: boolean };
      repairedSource: string;
    };
    assert.strictEqual(payload.initialSat, false);
    assert.strictEqual(payload.converged, true);
    assert.strictEqual(payload.finalSat, true);
    assert.ok(payload.appliedRepairs.length > 0);
    assert.strictEqual(payload.proofManifest.isCertifiedCompliant, true);
    assert.ok(payload.repairedSource.includes("(kicad_pcb"));
  });

  it("ecad_kicad_autoroute routes an unrouted KiCad board cleanly", async () => {
    const tool = tools["ecad_kicad_autoroute"];
    assert.ok(tool, "ecad_kicad_autoroute must be registered");

    const unroutedBoard = `(kicad_pcb
  (version 20240108)
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "SIG_A")
  (gr_rect (start 0 0) (end 20 20) (layer "Edge.Cuts") (width 0.1))
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 5 10)
    (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS"))
    (pad "1" smd rect (at 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "SIG_A"))
  )
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 15 10)
    (property "Reference" "R2" (at 0 0 0) (layer "F.SilkS"))
    (pad "1" smd rect (at 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "SIG_A"))
  )
)`;
    const res = await tool.handler({
      boardSource: unroutedBoard,
      gridStepMm: 0.25,
      trackWidthMm: 0.25,
      clearanceMm: 0.2,
    });
    assert.ok(!res.isError, `Unexpected error: ${res.content[0]?.text}`);
    const payload = JSON.parse(res.content[0]!.text) as {
      report: {
        converged: boolean;
        routedNets: string[];
        unroutedConnections: number;
        totalSegments: number;
      };
      routedSource: string;
    };
    assert.strictEqual(payload.report.converged, true);
    assert.ok(payload.report.routedNets.includes("SIG_A"));
    assert.strictEqual(payload.report.unroutedConnections, 0);
    assert.ok(payload.report.totalSegments > 0);
    assert.ok(payload.routedSource.includes("(segment"));
  });

  it("ecad_kicad_supply_chain enriches BOM with pricing, matching, and CSV exports", async () => {
    const tool = tools["ecad_kicad_supply_chain"];
    assert.ok(tool, "ecad_kicad_supply_chain must be registered");

    const bomBoard = `(kicad_pcb
  (version 20240108)
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 10 10)
    (property "Reference" "R1")
    (property "Value" "10k")
    (property "MPN" "RC0603FR-0710KL")
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "VCC"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 20 10)
    (property "Reference" "R2")
    (property "Value" "4.7k")
    (property "MPN" "RC0603FR-074K7L")
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "VCC"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "GND"))
  )
)`;
    const res = await tool.handler({
      boardSource: bomBoard,
      quantity: 10,
      includeExtendedFeederFees: true,
      preferredDistributors: ["lcsc", "digikey"],
    });
    assert.ok(!res.isError, `Unexpected error: ${res.content[0]?.text}`);
    const payload = JSON.parse(res.content[0]!.text) as {
      boardQuantity: number;
      uniqueLines: number;
      matchedLines: number;
      unmatchedLines: number;
      bomCostPerBoardUsd: number;
      extendedFeederFeesUsd: number;
      totalBuildCostUsd: number;
      jlcpcbBasicCount: number;
      jlcpcbExtendedCount: number;
      risks: unknown[];
      lines: Array<{ refDesList: string[]; mpn: string; unitPriceUsd: number; status: string }>;
      jlcpcbBomCsv: string;
      digikeyBomCsv: string;
    };
    assert.strictEqual(payload.boardQuantity, 10);
    assert.strictEqual(payload.uniqueLines, 2);
    assert.strictEqual(payload.matchedLines, 2);
    assert.strictEqual(payload.unmatchedLines, 0);
    assert.ok(payload.bomCostPerBoardUsd > 0);
    assert.ok(payload.totalBuildCostUsd > 0);
    assert.strictEqual(payload.jlcpcbBasicCount, 2);
    assert.strictEqual(payload.lines.length, 2);
    assert.ok(payload.jlcpcbBomCsv.includes("C25804"));
    assert.ok(payload.digikeyBomCsv.includes("RC0603FR-0710KL"));
  });

  it("ecad_kicad_via_em audits 4-layer board signal vias and returns via EM entries", async () => {
    const tool = tools["ecad_kicad_via_em"];
    assert.ok(tool, "ecad_kicad_via_em must be registered");

    const fourLayerViaBoard = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (1 "In1.Cu" signal)
    (2 "In2.Cu" signal)
    (31 "B.Cu" signal)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
      (layer "In1.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 2" (type "core") (thickness 1.1) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
      (layer "In2.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 3" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "GND")
  (net 2 "PCIE_TX_P")
  (net 3 "CLK_REF")
  (segment (start 5 10) (end 15 10) (width 0.15) (layer "F.Cu") (net 2))
  (segment (start 15 10) (end 25 10) (width 0.15) (layer "In1.Cu") (net 2))
  (via (at 15 10) (size 0.5) (drill 0.25) (layers "F.Cu" "B.Cu") (net 2))
  (via (at 16 10) (size 0.5) (drill 0.25) (layers "F.Cu" "B.Cu") (net 1))
  (segment (start 5 20) (end 15 20) (width 0.15) (layer "F.Cu") (net 3))
  (segment (start 15 20) (end 25 20) (width 0.15) (layer "B.Cu") (net 3))
  (via (at 15 20) (size 0.5) (drill 0.25) (layers "F.Cu" "B.Cu") (net 3))
)`;
    const res = await tool.handler({
      boardSource: fourLayerViaBoard,
      nyquistGHz: 25,
      targetSignalNets: ["PCIE_TX_P"],
    });
    assert.ok(!res.isError, `Unexpected error: ${res.content[0]?.text}`);
    const payload = JSON.parse(res.content[0]!.text) as {
      nyquistGHz: number;
      totalViasAnalyzed: number;
      criticalVias: Array<{ netName: string; backdrillRecommended: boolean }>;
      vias: Array<{
        netName: string;
        startLayer: string;
        endLayer: string;
        returnViaDistanceMm: number;
        stubLengthMm: number;
        s21AtNyquistDb: number;
        backdrillRecommended: boolean;
      }>;
      warnings: string[];
    };
    assert.strictEqual(payload.nyquistGHz, 25);
    assert.strictEqual(payload.totalViasAnalyzed, 1);
    assert.strictEqual(payload.vias.length, 1);
    assert.strictEqual(payload.vias[0]!.netName, "PCIE_TX_P");
    assert.strictEqual(payload.vias[0]!.startLayer, "F.Cu");
    assert.strictEqual(payload.vias[0]!.endLayer, "In1.Cu");
    assert.ok(payload.vias[0]!.stubLengthMm > 1.0);
    assert.ok(Number.isFinite(payload.vias[0]!.s21AtNyquistDb));
    assert.strictEqual(payload.vias[0]!.backdrillRecommended, true);
    assert.strictEqual(payload.criticalVias.length, 1);
  });

  it("ecad_kicad_panelize and ecad_kicad_fab_drawing produce manufacturing panel & engineering drawings", async () => {
    const panelTool = tools["ecad_kicad_panelize"];
    const fabTool = tools["ecad_kicad_fab_drawing"];
    assert.ok(panelTool, "ecad_kicad_panelize must be registered");
    assert.ok(fabTool, "ecad_kicad_fab_drawing must be registered");

    const sampleBoard = `(kicad_pcb
  (version 20240108)
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "VCC")
  (gr_rect (start 0 0) (end 20 15) (layer "Edge.Cuts") (width 0.1))
  (footprint "Connector_PinHeader:PinHeader_1x02" (layer "F.Cu") (at 10 8)
    (property "Reference" "J1")
    (property "Value" "HDR")
    (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.9) (layers "*.Cu") (net 1 "VCC"))
  )
  (via (at 5 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
)`;

    const panelRes = await panelTool.handler({
      boardSource: sampleBoard,
      rows: 2,
      cols: 3,
      separationStyle: "mouse-bites",
      gapMm: 2,
    });
    assert.ok(!panelRes.isError, `Unexpected error: ${panelRes.content[0]?.text}`);
    const panelPayload = JSON.parse(panelRes.content[0]!.text) as {
      instanceCount: number;
      fiducials: number;
      toolingHoles: number;
      mouseBiteDrills: number;
      gerberFilenames: string[];
    };
    assert.strictEqual(panelPayload.instanceCount, 6);
    assert.strictEqual(panelPayload.fiducials, 3);
    assert.strictEqual(panelPayload.toolingHoles, 4);
    assert.ok(panelPayload.mouseBiteDrills > 0);
    assert.ok(panelPayload.gerberFilenames.length >= 4);

    const fabRes = await fabTool.handler({
      boardSource: sampleBoard,
      title: "MCP_FAB_TEST",
      revision: "B",
      ipcClass: "Class 3",
    });
    assert.ok(!fabRes.isError, `Unexpected error: ${fabRes.content[0]?.text}`);
    const fabPayload = JSON.parse(fabRes.content[0]!.text) as {
      fabDrawingSvg: string;
      assemblyDrawingSvg: string;
      totalHoles: number;
      componentCount: number;
    };
    assert.strictEqual(fabPayload.totalHoles, 2);
    assert.strictEqual(fabPayload.componentCount, 1);
    assert.ok(fabPayload.fabDrawingSvg.includes("MCP_FAB_TEST"));
    assert.ok(fabPayload.assemblyDrawingSvg.includes("J1"));
  });

  it("ecad_kicad_constraints and ecad_kicad_ibis_channel run high-speed constraint & IBIS eye analysis", async () => {
    const constrTool = tools["ecad_kicad_constraints"];
    const ibisTool = tools["ecad_kicad_ibis_channel"];
    assert.ok(constrTool, "ecad_kicad_constraints must be registered");
    assert.ok(ibisTool, "ecad_kicad_ibis_channel must be registered");

    const hsBoard = `(kicad_pcb
  (version 20240108)
  (setup (stackup
    (layer "F.Cu" (type "copper") (thickness 0.035))
    (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.2))
    (layer "B.Cu" (type "copper") (thickness 0.035))
  ))
  (net 0 "")
  (net 1 "DQ0")
  (net 2 "DQ1")
  (segment (start 0 0) (end 20 0) (width 0.3) (layer "F.Cu") (net 1))
  (segment (start 0 5) (end 20 5) (width 0.3) (layer "F.Cu") (net 2))
)`;
    const cRes = await constrTool.handler({
      boardSource: hsBoard,
      constraintsJson: JSON.stringify({
        matchGroups: [{ name: "BYTE0", nets: ["DQ0", "DQ1"], maxDeltaMm: 0.5 }],
      }),
    });
    assert.ok(!cRes.isError, `Unexpected error: ${cRes.content[0]?.text}`);
    const cPayload = JSON.parse(cRes.content[0]!.text) as { passed: boolean; violationCount: number };
    assert.strictEqual(cPayload.passed, true);
    assert.strictEqual(cPayload.violationCount, 0);

    const ibisSrc = `[IBIS Ver] 5.0
[File Name] mcp.ibs
[Component] DRV
[Pin] signal_name model_name
1 IO IO_50
[Model] IO_50
Model_type I/O
C_comp 1.0pF 0.8pF 1.3pF
Vinh = 1.2
Vinl = 0.6
[Voltage Range] 1.8 1.65 1.95
[Pulldown]
0.0 0.0 0.0 0.0
0.9 18m 14m 24m
1.8 36m 28m 48m
[Pullup]
0.0 0.0 0.0 0.0
0.9 -18m -14m -24m
1.8 -36m -28m -48m
[Ramp]
dV/dt_r 1.08/0.12n 0.99/0.18n 1.17/0.09n
dV/dt_f 1.08/0.12n 0.99/0.18n 1.17/0.09n
[End]
`;
    const iRes = await ibisTool.handler({
      ibisSource: ibisSrc,
      driverModelName: "IO_50",
      dataRateGbps: 2.5,
      channelLengthMm: 15,
      channelZ0Ohm: 50,
    });
    assert.ok(!iRes.isError, `Unexpected error: ${iRes.content[0]?.text}`);
    const iPayload = JSON.parse(iRes.content[0]!.text) as {
      eyeHeightMv: number;
      eyeWidthUi: number;
      eyeMaskPassed: boolean;
    };
    assert.ok(iPayload.eyeHeightMv > 400);
    assert.ok(iPayload.eyeWidthUi > 0.5);
    assert.strictEqual(iPayload.eyeMaskPassed, true);
  });
});
