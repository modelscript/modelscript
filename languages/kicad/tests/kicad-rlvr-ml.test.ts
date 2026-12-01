// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  KiCadRlvrEnvironment,
  compileKiCadHypergraph,
  generateKiCadFaultRepairDataset,
  type KiCadFaultKind,
} from "../src/ml/kicad-rlvr.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BLINKER_DIR = path.resolve(__dirname, "../examples/03-555-blinker-pcb");

const BROKEN_MULTI_FAULT_PCB = `(kicad_pcb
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
      (layer "dielectric 1" (type "core") (thickness 1.53) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "GND")
  (net 2 "USB_DP")
  (net 3 "USB_DN")
  (gr_rect (start 0 0) (end 60 40) (layer "Edge.Cuts") (width 0.1))
  (footprint "Connector:TestPad2"
    (layer "F.Cu")
    (at 10 15)
    (property "Reference" "J1")
    (property "Value" "USB")
    (pad "1" smd rect (at 0 -2) (size 1.0 0.8) (layers "F.Cu" "F.Mask") (net 2 "USB_DP"))
    (pad "2" smd rect (at 0 2) (size 1.0 0.8) (layers "F.Cu" "F.Mask") (net 3 "USB_DN"))
  )
  (footprint "Connector:TestPad2"
    (layer "F.Cu")
    (at 30 15)
    (property "Reference" "U1")
    (property "Value" "PHY")
    (pad "1" smd rect (at 0 -2) (size 1.0 0.8) (layers "F.Cu" "F.Mask") (net 2 "USB_DP"))
    (pad "2" smd rect (at 0 2) (size 1.0 0.8) (layers "F.Cu" "F.Mask") (net 3 "USB_DN"))
  )
  (segment (start 10 13) (end 30 13) (width 0.08) (layer "F.Cu") (net 2))
  (segment (start 10 17) (end 24 17) (width 0.25) (layer "F.Cu") (net 3))
  (zone (net 1) (net_name "GND") (layer "B.Cu")
    (connect_pads (clearance 0.25))
    (polygon (pts (xy 2 2) (xy 58 2) (xy 58 38) (xy 2 38)))
  )
)`;

describe("@modelscript/kicad — RLVR Environment, Hypergraph Compiler & Fault-Repair Dataset", () => {
  it("supports multi-turn RLVR repair of unpoured zone, narrow trace, and diff-pair skew to certified submit", () => {
    const env = new KiCadRlvrEnvironment(BROKEN_MULTI_FAULT_PCB, {
      minTraceWidthMm: 0.15,
      maxSkewMm: 0.5,
      maxCrosstalkNext: 0.25,
    });

    const initialObs = env.reset();
    assert.strictEqual(initialObs.unpouredZoneCount, 1);
    assert(initialObs.lintCount >= 1, "Expected K5003 lint on initial unpoured zone");
    assert(initialObs.drcErrorCount >= 1, "Expected min-trace-width DRC error on 0.08mm trace");
    assert.strictEqual(initialObs.skewCount, 1, "Expected K5002 skew diagnostic on USB_DP/USB_DN");
    assert(initialObs.minTraceWidthMm < 0.15);

    // Baseline check via replace_source (no-op) to observe initial reward before repairs
    const initialStep = env.step({ type: "replace_source", source: BROKEN_MULTI_FAULT_PCB });
    assert.strictEqual(initialStep.done, false);
    assert.strictEqual(initialStep.certified, false);

    // Turn 1: Pour copper zones
    const step1 = env.step({ type: "pour_zones", clearanceMm: 0.25 });
    assert.strictEqual(step1.done, false);
    assert.strictEqual(step1.certified, false);
    assert.strictEqual(step1.observation.unpouredZoneCount, 0);
    assert.strictEqual(step1.observation.lintCount, 0);
    assert(
      step1.reward > initialStep.reward,
      `Expected reward improvement after pour_zones: ${step1.reward} vs ${initialStep.reward}`,
    );

    // Turn 2: Widen narrow USB_DP trace from 0.08mm to 0.25mm
    const step2 = env.step({ type: "set_trace_width", net: "USB_DP", widthMm: 0.25 });
    assert.strictEqual(step2.done, false);
    assert.strictEqual(step2.certified, false);
    assert.strictEqual(step2.observation.drcErrorCount, 0);
    assert(step2.observation.minTraceWidthMm >= 0.25);
    assert(
      step2.reward > step1.reward,
      `Expected reward improvement after set_trace_width: ${step2.reward} vs ${step1.reward}`,
    );

    // Turn 3: Length-match USB_DN (14mm) to USB_DP (20mm) via factor 20/14
    const step3 = env.step({ type: "scale_net_length", net: "USB_DN", factor: 20 / 14 });
    assert.strictEqual(step3.done, false);
    assert.strictEqual(step3.observation.skewCount, 0);
    assert.strictEqual(step3.certified, true);
    assert(
      step3.reward > step2.reward,
      `Expected reward improvement after scale_net_length: ${step3.reward} vs ${step2.reward}`,
    );

    // Turn 4: Submit certified design
    const submitStep = env.step({ type: "submit" });
    assert.strictEqual(submitStep.done, true);
    assert.strictEqual(submitStep.certified, true);
    assert.strictEqual(submitStep.gates.length, 5);
    assert(
      submitStep.gates.every((g) => g.passed),
      "Expected all 5 RLVR gates to pass on submit",
    );
    assert(submitStep.reward > initialStep.reward, "Expected final reward to exceed initial state");
    assert(submitStep.reward >= 0.9, `Expected certified reward near +1.0, got ${submitStep.reward}`);
    assert.strictEqual(
      env.getBoard().zones[0]?.filledPolygons?.length !== undefined &&
        env.getBoard().zones[0]!.filledPolygons!.length > 0,
      true,
    );
    assert(env.getSource().includes("(filled_polygon"));
  });

  it("compiles blinker.kicad_pcb + blinker.kicad_sch into a finite JSON-round-trippable multi-domain hypergraph", () => {
    const pcbSrc = fs.readFileSync(path.join(BLINKER_DIR, "blinker.kicad_pcb"), "utf8");
    const schSrc = fs.readFileSync(path.join(BLINKER_DIR, "blinker.kicad_sch"), "utf8");
    const board = parseKiCadBoard(pcbSrc);
    const schematic = parseKiCadSchematic(schSrc);

    const graph = compileKiCadHypergraph(board, schematic);

    const nodeKinds = new Set(graph.nodes.map((n) => n.kind));
    assert(nodeKinds.has("footprint"), "Expected footprint nodes");
    assert(nodeKinds.has("pad"), "Expected pad nodes");
    assert(nodeKinds.has("segment"), "Expected segment nodes");
    assert(nodeKinds.has("zone"), "Expected zone nodes");
    assert(nodeKinds.has("symbol"), "Expected schematic symbol nodes");

    const edgeKinds = new Set(graph.edges.map((e) => e.kind));
    assert(edgeKinds.has("electrical_net"), "Expected electrical_net hyperedges");
    assert(edgeKinds.has("sch_pcb_link"), "Expected sch_pcb_link hyperedges");
    assert(edgeKinds.has("crosstalk_pair"), "Expected crosstalk_pair hyperedge on blinker F.Cu segments");

    for (const node of graph.nodes) {
      assert(node.features.length > 0, `Expected non-empty features for node ${node.id}`);
      for (const f of node.features) {
        assert(Number.isFinite(f), `Non-finite feature ${f} on node ${node.id}`);
      }
    }
    for (const edge of graph.edges) {
      assert(edge.nodeIds.length > 0, `Expected non-empty nodeIds on edge ${edge.id}`);
      assert(Number.isFinite(edge.weight), `Non-finite weight on edge ${edge.id}`);
    }

    assert(graph.labels.totalLengthMm > 0);
    assert(graph.labels.netCount >= 5);
    assert(graph.labels.lintCodes.includes("K5003"));

    const roundTripped = JSON.parse(JSON.stringify(graph)) as typeof graph;
    assert.deepStrictEqual(roundTripped, graph);

    // Also verify via nodes and zone_containment hyperedges on a board with thru-hole/via inside a zone
    const viaZoneBoard = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "GND")
      (gr_rect (start 0 0) (end 30 20) (layer "Edge.Cuts") (width 0.1))
      (via (at 15 10) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1))
      (zone (net 1) (net_name "GND") (layer "B.Cu")
        (polygon (pts (xy 2 2) (xy 28 2) (xy 28 18) (xy 2 18)))
      )
    )`);
    const viaZoneGraph = compileKiCadHypergraph(viaZoneBoard);
    assert(
      viaZoneGraph.nodes.some((n) => n.kind === "via"),
      "Expected via node",
    );
    assert(
      viaZoneGraph.edges.some((e) => e.kind === "zone_containment"),
      "Expected zone_containment hyperedge for via inside B.Cu zone",
    );
  });

  it("generates deterministic, verified fault-repair samples across all 4 fault kinds", () => {
    const pcbSrc = fs.readFileSync(path.join(BLINKER_DIR, "blinker.kicad_pcb"), "utf8");
    const baseBoard = parseKiCadBoard(pcbSrc);
    const allKinds: KiCadFaultKind[] = [
      "diff_pair_skew",
      "unpoured_zone",
      "trace_width_violation",
      "crosstalk_aggressor",
    ];

    const runA = generateKiCadFaultRepairDataset(baseBoard, {
      seed: 4242,
      count: 4,
      faultKinds: allKinds,
    });
    const runB = generateKiCadFaultRepairDataset(baseBoard, {
      seed: 4242,
      count: 4,
      faultKinds: allKinds,
    });

    assert.strictEqual(runA.length, 4);
    assert.deepStrictEqual(runA, runB, "Dataset generation must be strictly deterministic for a given seed");

    const seenKinds = new Set<KiCadFaultKind>();
    for (const sample of runA) {
      seenKinds.add(sample.faultKind);
      assert.strictEqual(
        sample.verifiedFault,
        true,
        `Sample ${sample.id} (${sample.faultKind}) failed fault verification; expected ${sample.expectedCodes.join(",")}, observed ${sample.observedCodes.join(",")}`,
      );
      assert.strictEqual(
        sample.verifiedRepair,
        true,
        `Sample ${sample.id} (${sample.faultKind}) failed repair verification`,
      );
      assert.notStrictEqual(sample.brokenSource, sample.fixedSource);
    }
    assert.strictEqual(seenKinds.size, 4);
  });
});
