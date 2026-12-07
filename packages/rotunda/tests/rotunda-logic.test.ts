// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GALLERY_COMPONENTS } from "../src/componentGalleryCatalog.js";
import {
  computeInfiniteWireControlPoints,
  evaluateMagneticPortSnap,
  evaluatePortCompatibility,
  makePortKey,
  makeUndirectedConnectionKey,
  type WorldPortCandidate,
} from "../src/magnetic-port-solver.js";
import {
  computeCoordFrame2DTo3D,
  diagram2DToStage3D,
  extractNodePorts3D,
  inferDomainFromText,
  inferDomainLayerIndex,
  stage3DToDiagram2D,
  type SpatialDiagramPort3D,
} from "../src/spatial-diagram-state.js";
import { VerletCableSim } from "../src/verlet-cable.js";
import {
  computeSeriesYBounds,
  extractVrSimulationDataset,
  formatEngineeringValue,
  getSimulationVariableColor,
  hitTestVrSimulationPanel,
  sampleSeriesAtTime,
} from "../src/vr-simulation-logic.js";
import {
  LIBRARY_PAGE_SIZE,
  buildLibraryPanelLayout,
  evaluateMaterializeTransition,
  evaluateWristPalmVisibility,
  filterLibraryCatalog,
  hitTestLibraryPanel,
} from "../src/wrist-palette-logic.js";

describe("@modelscript/rotunda pure logic suite", () => {
  describe("VerletCableSim", () => {
    it("pins endpoints, relaxes interior nodes with gravity sag, and computes unit tip tangent", () => {
      const sim = new VerletCableSim(16);
      assert.strictEqual(sim.nodeCount, 16);
      assert.strictEqual(sim.positions.length, 48);

      const start: readonly [number, number, number] = [0, 1.2, -0.5];
      const startNormal: readonly [number, number, number] = [1, 0, 0];
      const end: readonly [number, number, number] = [0.6, 1.2, -0.5];
      const endNormal: readonly [number, number, number] = [-1, 0, 0];

      for (let i = 0; i < 15; i++) {
        sim.step(start, startNormal, end, endNormal, 1 / 90);
      }

      assert.strictEqual(sim.positions[0], Math.fround(start[0]));
      assert.strictEqual(sim.positions[1], Math.fround(start[1]));
      assert.strictEqual(sim.positions[2], Math.fround(start[2]));

      const last = (sim.nodeCount - 1) * 3;
      assert.strictEqual(sim.positions[last], Math.fround(end[0]));
      assert.strictEqual(sim.positions[last + 1], Math.fround(end[1]));
      assert.strictEqual(sim.positions[last + 2], Math.fround(end[2]));

      for (let i = 0; i < sim.positions.length; i++) {
        assert.ok(Number.isFinite(sim.positions[i]), `Position component ${i} must be finite`);
      }

      const midY = sim.positions[Math.floor(sim.nodeCount / 2) * 3 + 1]!;
      assert.ok(midY < start[1], "Interior cable midpoint should sag below horizontal endpoints under gravity");

      const tangent: [number, number, number] = [0, 0, 0];
      sim.getTipTangent(tangent);
      const mag = Math.hypot(tangent[0], tangent[1], tangent[2]);
      assert.ok(Math.abs(mag - 1) < 1e-4, `Tip tangent must be unit length, got ${mag}`);

      sim.invalidate();
      const shiftedEnd: readonly [number, number, number] = [0.3, 1.5, -0.2];
      sim.step(start, startNormal, shiftedEnd, null, 1 / 90);
      assert.strictEqual(sim.positions[last], Math.fround(shiftedEnd[0]));
      assert.strictEqual(sim.positions[last + 1], Math.fround(shiftedEnd[1]));
      assert.strictEqual(sim.positions[last + 2], Math.fround(shiftedEnd[2]));
    });
  });

  describe("magnetic-port-solver", () => {
    const makePort = (
      nodeId: string,
      portId: string,
      domain: SpatialDiagramPort3D["domain"],
      polarity: SpatialDiagramPort3D["polarity"],
    ): SpatialDiagramPort3D => ({
      nodeId,
      portId,
      label: portId,
      localPosition: [0, 0, 0],
      localNormal: [1, 0, 0],
      domain,
      polarity,
      color: "#2563eb",
    });

    it("produces symmetric undirected connection keys and enforces port compatibility", () => {
      assert.strictEqual(makePortKey("R1", "p"), "R1::p");
      assert.strictEqual(
        makeUndirectedConnectionKey("R1", "p", "C1", "n"),
        makeUndirectedConnectionKey("C1", "n", "R1", "p"),
      );

      const src = makePort("R1", "p", "electrical", "positive");
      const compatTarget = makePort("C1", "n", "electrical", "negative");
      const sameNodeTarget = makePort("R1", "n", "electrical", "negative");
      const thermalTarget = makePort("H1", "port_a", "thermal", "inout");

      assert.strictEqual(evaluatePortCompatibility(src, compatTarget).compatible, true);
      assert.strictEqual(evaluatePortCompatibility(src, sameNodeTarget, false).compatible, false);
      assert.strictEqual(evaluatePortCompatibility(src, thermalTarget).compatible, false);
    });

    it("applies two-zone Schmitt hysteresis and computes infinite wire spline control points", () => {
      const src = makePort("R1", "p", "electrical", "positive");
      const goodPort = makePort("C1", "n", "electrical", "negative");
      const badPort = makePort("H1", "a", "thermal", "inout");

      const candidates: WorldPortCandidate[] = [
        { port: goodPort, worldPosition: [0.5, 1.0, 0], worldNormal: [-1, 0, 0] },
        { port: badPort, worldPosition: [0.8, 1.0, 0], worldNormal: [-1, 0, 0] },
      ];

      // Inside snapEngageMeters (0.078m) -> engages snap
      const engaged = evaluateMagneticPortSnap(src, [0.53, 1.0, 0], candidates);
      assert.strictEqual(engaged.snappedTarget?.port.nodeId, "C1");
      assert.strictEqual(engaged.justSnapped, true);
      assert.strictEqual(engaged.rejectedTarget, null);
      assert.ok(engaged.approachCandidates.length >= 1);

      // Between engage (0.078m) and release (0.108m) -> holds snap with hysteresis
      const held = evaluateMagneticPortSnap(src, [0.59, 1.0, 0], candidates, {
        currentlySnappedKey: makePortKey("C1", "n"),
      });
      assert.strictEqual(held.snappedTarget?.port.nodeId, "C1");
      assert.strictEqual(held.justSnapped, false);

      // Near incompatible thermal port -> rejectedTarget populated
      const rejected = evaluateMagneticPortSnap(src, [0.82, 1.0, 0], candidates);
      assert.strictEqual(rejected.snappedTarget, null);
      assert.strictEqual(rejected.rejectedTarget?.candidate.port.nodeId, "H1");
      assert.strictEqual(rejected.justRejected, true);

      const spline = computeInfiniteWireControlPoints([0, 1, 0], [1, 0, 0], [0.5, 1, 0], [-1, 0, 0]);
      assert.deepStrictEqual(spline.p0, [0, 1, 0]);
      assert.deepStrictEqual(spline.p3, [0.5, 1, 0]);
      assert.ok(Math.abs(spline.chordLength - 0.5) < 1e-6);
      assert.ok(spline.p1[0] > spline.p0[0]);
      assert.ok(spline.p2[0] < spline.p3[0]);
    });
  });

  describe("vr-simulation-logic", () => {
    it("formats engineering numbers, extracts/downsamples datasets, interpolates, and hit-tests controls", () => {
      assert.strictEqual(formatEngineeringValue(0), "0");
      assert.strictEqual(formatEngineeringValue(Number.NaN), "—");
      assert.strictEqual(formatEngineeringValue(12500), "12.5k");
      assert.strictEqual(formatEngineeringValue(3.14159), "3.14");

      const vars = ["v1", "i1", "p1"];
      assert.strictEqual(getSimulationVariableColor("i1", vars), getSimulationVariableColor("i1", vars));

      // Build 900 rows to verify downsampling caps <= 601 points and preserves final sample
      const rows = Array.from({ length: 900 }, (_, i) => ({
        time: i * 0.01,
        v1: i * 0.1,
        i1: 5.0,
      }));
      const ds = extractVrSimulationDataset(rows);
      assert.ok(ds.times.length <= 601);
      assert.strictEqual(ds.tMin, 0);
      assert.ok(Math.abs(ds.tMax - 8.99) < 1e-6);
      assert.deepStrictEqual(ds.allVariables, ["v1", "i1"]);
      assert.strictEqual(ds.series.length, 2);

      const vMid = sampleSeriesAtTime([0, 2, 4], [0, 10, 20], 1);
      assert.ok(Math.abs(vMid - 5) < 1e-6);
      assert.strictEqual(sampleSeriesAtTime([0, 2], [1, 5], -1), 1);
      assert.strictEqual(sampleSeriesAtTime([0, 2], [1, 5], 10), 5);

      const flatBounds = computeSeriesYBounds([{ name: "const", color: "#fff", values: [3, 3], min: 3, max: 3 }]);
      assert.ok(flatBounds.yMin < 3 && flatBounds.yMax > 3);

      assert.deepStrictEqual(hitTestVrSimulationPanel(800, 50, vars, 0), { kind: "run" });
      assert.deepStrictEqual(hitTestVrSimulationPanel(1350, 50, vars, 0), { kind: "close" });
      assert.deepStrictEqual(hitTestVrSimulationPanel(1000, 200, vars, 0), {
        kind: "toggle-var",
        variable: "v1",
      });
      const scrub = hitTestVrSimulationPanel(84 + 440, 200, vars, 0);
      assert.strictEqual(scrub?.kind, "scrub-plot");
    });
  });

  describe("wrist-palette-logic", () => {
    it("evaluates pull-to-materialize transitions, palm-gaze hysteresis, and 4x3 library layout hit-testing", () => {
      const peel = evaluateMaterializeTransition(0.002, false);
      assert.strictEqual(peel.phase, "peeling");
      assert.strictEqual(peel.morphProgress, 0);

      const morph = evaluateMaterializeTransition(0.025, false);
      assert.strictEqual(morph.phase, "morphing");
      assert.ok(morph.morphProgress > 0 && morph.morphProgress < 1);

      const mat = evaluateMaterializeTransition(0.05, false);
      assert.strictEqual(mat.phase, "materialized");
      assert.strictEqual(mat.justMaterialized, true);

      const ret = evaluateMaterializeTransition(0.01, true);
      assert.strictEqual(ret.phase, "cancel-return");
      assert.strictEqual(ret.shouldCancelOnRelease, true);

      // Palm visibility hysteresis
      assert.strictEqual(evaluateWristPalmVisibility([0, 1, 0], [0, 0.5, 0], false).visible, false);
      assert.strictEqual(evaluateWristPalmVisibility([0, 1, 0], [0, 0.6, 0], false).visible, true);
      assert.strictEqual(evaluateWristPalmVisibility([0, 1, 0], [0, 0.4, 0], true).visible, true);
      assert.strictEqual(evaluateWristPalmVisibility([0, 1, 0], [0, 0.2, 0], true).visible, false);

      const filtered = filterLibraryCatalog(GALLERY_COMPONENTS, "electrical", "all", "");
      assert.ok(filtered.length > 0);

      const layout = buildLibraryPanelLayout(GALLERY_COMPONENTS, "all", "all", 0, "");
      assert.ok(layout.cards.length > 0 && layout.cards.length <= LIBRARY_PAGE_SIZE);

      const firstCard = layout.cards[0]!;
      const cardHit = hitTestLibraryPanel(layout, firstCard.x + 10, firstCard.y + 10);
      assert.strictEqual(cardHit?.kind, "card");
      if (cardHit?.kind === "card") {
        assert.strictEqual(cardHit.card.item.id, firstCard.item.id);
      }

      const closeHit = hitTestLibraryPanel(layout, layout.closeBtnRect.x + 5, layout.closeBtnRect.y + 5);
      assert.deepStrictEqual(closeHit, { kind: "close" });
    });
  });

  describe("spatial-diagram-state", () => {
    it("infers engineering domains, maps 2D<->3D coordinates round-trip, and extracts 3D node ports", () => {
      assert.strictEqual(inferDomainFromText("Modelica.Electrical.Analog.Basic.Resistor"), "electrical");
      assert.strictEqual(inferDomainFromText("Modelica.Thermal.HeatTransfer.Components.HeatCapacitor"), "thermal");
      assert.strictEqual(inferDomainLayerIndex("signal"), 0);
      assert.strictEqual(inferDomainLayerIndex("electrical"), 1);
      assert.strictEqual(inferDomainLayerIndex("mechanical"), 2);
      assert.strictEqual(inferDomainLayerIndex("thermal"), 3);

      const frame = computeCoordFrame2DTo3D([
        { id: "R1", x: 100, y: 100, width: 80, height: 50 },
        { id: "C1", x: 300, y: 200, width: 80, height: 50 },
      ]);
      const p3d = diagram2DToStage3D(140, 125, frame, 0);
      const back2d = stage3DToDiagram2D(p3d, frame);
      assert.ok(Math.abs(back2d.x - 140) < 0.2);
      assert.ok(Math.abs(back2d.y - 125) < 0.2);

      const ports = extractNodePorts3D(
        {
          id: "R1",
          width: 80,
          height: 50,
          properties: { className: "Modelica.Electrical.Analog.Basic.Resistor" },
          ports: [
            { id: "p", group: "left", direction: "inout" },
            { id: "n", group: "right", direction: "inout" },
          ],
        },
        0.16,
        0.1,
      );
      assert.strictEqual(ports.length, 2);
      assert.strictEqual(ports[0]!.domain, "electrical");
      assert.ok(ports[0]!.localPosition[0] < 0);
      assert.ok(ports[1]!.localPosition[0] > 0);
    });
  });
});
