// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_DESIGN_RULES, runDRC } from "../src/ecad/engine/drc.js";
import { FootprintEditorController, SymbolEditorController } from "../src/ecad/engine/library-editor.js";
import type { Point2D, RenderPad, RenderTrace, RenderVia } from "../src/ecad/engine/renderer.js";
import { DEFAULT_ROUTING_RULES, PCBRouter, smoothPolylineArcs, type RoutingRules } from "../src/ecad/engine/router.js";

function makePad(
  component: string,
  pinName: string,
  netId: string,
  x: number,
  y: number,
  width = 1.4,
  height = 1.4,
  layer = "TopCopper",
): RenderPad {
  return {
    center: { x, y },
    width,
    height,
    shape: "circle",
    layer,
    netId,
    component,
    pinName,
    selected: false,
  };
}

function assertBalancedSexp(sexp: string): void {
  let depth = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < sexp.length; i++) {
    const ch = sexp[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuotes) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      assert.ok(depth >= 0, "Unexpected closing parenthesis in S-expression");
    }
  }
  assert.equal(inQuotes, false, "Unterminated string literal in S-expression");
  assert.equal(depth, 0, "Unbalanced parentheses in S-expression");
}

function segmentsIntersect(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): boolean {
  const ccw = (p1: Point2D, p2: Point2D, p3: Point2D) => (p3.y - p1.y) * (p2.x - p1.x) - (p2.y - p1.y) * (p3.x - p1.x);
  const d1 = ccw(b1, b2, a1);
  const d2 = ccw(b1, b2, a2);
  const d3 = ccw(a1, a2, b1);
  const d4 = ccw(a1, a2, b2);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function hasSelfIntersection(pts: readonly Point2D[]): boolean {
  for (let i = 0; i < pts.length - 3; i++) {
    for (let j = i + 2; j < pts.length - 1; j++) {
      if (segmentsIntersect(pts[i]!, pts[i + 1]!, pts[j]!, pts[j + 1]!)) {
        return true;
      }
    }
  }
  return false;
}

describe("PCBRouter — Via Shoving, Arc Corner Smoothing & Differential Pairs", () => {
  it("shoves a movable foreign via and attached trace endpoint with 0 DRC/pad collisions, and rolls back on cancelRoute", () => {
    const pads: RenderPad[] = [
      makePad("U1", "1", "NET_A", 0, 0),
      makePad("U2", "1", "NET_A", 10, 0),
      // Immovable pad far enough away at y = 4.5 so via has room to shove upward
      makePad("U3", "1", "NET_PAD", 5, 4.5, 1.4, 1.4),
    ];
    const foreignVia: RenderVia = {
      center: { x: 5, y: 0.2 },
      outerRadius: 0.5,
      drillRadius: 0.25,
      netId: "NET_OTHER",
      selected: false,
    };
    const attachedTrace: RenderTrace = {
      points: [
        { x: 5, y: 0.2 },
        { x: 5, y: 3.0 },
      ],
      width: 0.25,
      layer: "TopCopper",
      netId: "NET_OTHER",
      selected: false,
    };
    const rules: RoutingRules = {
      ...DEFAULT_ROUTING_RULES,
      traceWidth: 0.25,
      clearance: 0.2,
      obstacleMode: "shove",
      shoveVias: true,
    };

    const router = new PCBRouter(pads, [attachedTrace], rules, [foreignVia]);
    router.setMode("manhattan");

    // 1. Test cancelRoute rollback first
    router.startRoute("TopCopper", { x: 0, y: 0 }, "NET_A");
    router.addWaypoint({ x: 10, y: 0 });
    assert.ok(foreignVia.center.y >= 0.825, `Expected via shoved to y >= 0.825, got ${foreignVia.center.y}`);
    assert.ok(
      Math.hypot(attachedTrace.points[0]!.x - foreignVia.center.x, attachedTrace.points[0]!.y - foreignVia.center.y) <
        1e-6,
      "Attached trace endpoint must follow shoved via center",
    );

    router.cancelRoute();
    assert.deepEqual(foreignVia.center, { x: 5, y: 0.2 });
    assert.deepEqual(attachedTrace.points[0], { x: 5, y: 0.2 });
    assert.deepEqual(attachedTrace.points[1], { x: 5, y: 3.0 });

    // 2. Test full commit + DRC verification
    let viaShoveEvents = 0;
    router.onEvent((ev) => {
      if (ev.type === "vias-shoved") viaShoveEvents++;
    });

    router.startRoute("TopCopper", { x: 0, y: 0 }, "NET_A");
    router.addWaypoint({ x: 10, y: 0 });
    const committed = router.commitRoute();
    assert.ok(committed !== null);
    assert.equal(viaShoveEvents, 1);

    const shovedVias = router.getLastShovedVias();
    assert.equal(shovedVias.length, 1);
    assert.equal(shovedVias[0]!.viaIndex, 0);
    assert.equal(shovedVias[0]!.netId, "NET_OTHER");
    assert.deepEqual(shovedVias[0]!.beforeCenter, { x: 5, y: 0.2 });
    assert.ok(shovedVias[0]!.afterCenter.y >= 0.825);
    assert.deepEqual(attachedTrace.points[0], shovedVias[0]!.afterCenter);

    const drc = runDRC({
      traces: [committed, attachedTrace],
      pads,
      vias: [foreignVia],
      boardOutline: [],
      rules: {
        ...DEFAULT_DESIGN_RULES,
        minClearance: rules.clearance,
        minTraceWidth: rules.traceWidth,
        minViaDrill: 0.3,
        minAnnularRing: 0.15,
      },
      expectedNets: new Map(),
    });
    assert.equal(
      drc.violations.filter((v) => v.rule === "copper-clearance").length,
      0,
      `Expected zero DRC clearance violations after via shove, got: ${JSON.stringify(drc.violations)}`,
    );
  });

  it("refuses via shove when blocked on both sides by immovable pads and falls back to walkaround", () => {
    const pads: RenderPad[] = [
      makePad("U1", "1", "NET_A", 0, 0),
      makePad("U2", "1", "NET_A", 10, 0),
      makePad("BLK_TOP", "1", "NET_BLK1", 5, 1.5, 1.4, 1.4),
      makePad("BLK_BOT", "1", "NET_BLK2", 5, -1.5, 1.4, 1.4),
    ];
    const foreignVia: RenderVia = {
      center: { x: 5, y: 0.1 },
      outerRadius: 0.5,
      drillRadius: 0.25,
      netId: "NET_OTHER",
      selected: false,
    };
    const router = new PCBRouter(
      pads,
      [],
      {
        ...DEFAULT_ROUTING_RULES,
        traceWidth: 0.25,
        clearance: 0.2,
        obstacleMode: "shove",
        shoveVias: true,
      },
      [foreignVia],
    );
    router.setMode("diagonal45");
    router.startRoute("TopCopper", { x: 0, y: 0 }, "NET_A");
    const preview = router.updateRoute({ x: 10, y: 0 });
    assert.ok(preview.length >= 3, "Expected walkaround fallback when via shove is blocked by pads");
    assert.deepEqual(foreignVia.center, { x: 5, y: 0.1 });
  });

  it("smoothPolylineArcs rounds sharp bends while preserving endpoints and PCBRouter applies cornerStyle: 'arc'", () => {
    const sharp: Point2D[] = [
      { x: 0, y: 0 },
      { x: 5, y: 0 },
      { x: 5, y: 5 },
    ];
    const smoothed = smoothPolylineArcs(sharp, 1.0);
    assert.ok(smoothed.length > 5, `Expected multi-segment arc vertices, got ${smoothed.length}`);
    assert.deepEqual(smoothed[0], sharp[0]);
    assert.deepEqual(smoothed[smoothed.length - 1], sharp[sharp.length - 1]);

    // Interior arc vertices should sit at radius 1.0 from center (4, 1)
    for (let i = 1; i < smoothed.length - 1; i++) {
      const distToCenter = Math.hypot(smoothed[i]!.x - 4, smoothed[i]!.y - 1);
      assert.ok(Math.abs(distToCenter - 1.0) < 1e-6, `Expected arc radius 1.0, got ${distToCenter}`);
    }

    // Now test PCBRouter automatic application with cornerStyle: "arc" and a nearby obstacle
    const pads: RenderPad[] = [
      makePad("U1", "1", "NET_A", 0, 0),
      makePad("U2", "1", "NET_A", 6, 6),
      makePad("U3", "1", "NET_B", 3.5, 2.5, 1.2, 1.2),
    ];
    const router = new PCBRouter(pads, [], {
      ...DEFAULT_ROUTING_RULES,
      traceWidth: 0.25,
      clearance: 0.2,
      obstacleMode: "walkaround",
      cornerStyle: "arc",
      arcRadiusMm: 0.75,
    });
    router.setMode("manhattan");
    router.startRoute("TopCopper", { x: 0, y: 0 }, "NET_A");
    const preview = router.updateRoute({ x: 6, y: 6 });
    assert.ok(preview.length >= 6, `Expected arc-smoothed preview, got ${preview.length} pts`);
    assert.deepEqual(preview[0], { x: 0, y: 0 });
    assert.deepEqual(preview[preview.length - 1], { x: 6, y: 6 });

    router.addWaypoint({ x: 6, y: 6 });
    const committed = router.commitRoute();
    assert.ok(committed !== null);
    assert.ok(committed.points.length >= 6);

    const drc = runDRC({
      traces: [committed],
      pads,
      vias: [],
      boardOutline: [],
      rules: { ...DEFAULT_DESIGN_RULES, minClearance: 0.2, minTraceWidth: 0.25 },
      expectedNets: new Map(),
    });
    assert.equal(drc.violations.filter((v) => v.rule === "copper-clearance").length, 0);
  });

  it("routes differential pairs with ±(width + spacing)/2 offset and clean corner trimming without self-intersections", () => {
    const router = new PCBRouter([], [], {
      ...DEFAULT_ROUTING_RULES,
      traceWidth: 0.2,
      clearance: 0.15,
    });
    router.setMode("diagonal45");

    const spacing = 0.2;
    const expectedHalfOffset = (0.2 + spacing) / 2; // 0.2mm from centerline, 0.4mm center-to-center

    router.startDiffPairRoute({ x: 0, y: 0 }, "USB_DP", "USB_DM", spacing, "TopCopper");
    const preview1 = router.updateDiffPairCursor({ x: 6, y: 4 });
    assert.equal(preview1.posPoints.length, 3);
    assert.equal(preview1.negPoints.length, 3);
    assert.equal(hasSelfIntersection(preview1.posPoints), false);
    assert.equal(hasSelfIntersection(preview1.negPoints), false);

    // Add a waypoint to create a multi-bend Z-turn and ensure clean trimming
    router.addWaypoint({ x: 6, y: 4 });
    const preview2 = router.updateDiffPairCursor({ x: 10, y: 2 });
    assert.ok(preview2.posPoints.length >= 4, `Expected >= 4 Z-bend points, got ${preview2.posPoints.length}`);
    assert.equal(hasSelfIntersection(preview2.posPoints), false);
    assert.equal(hasSelfIntersection(preview2.negPoints), false);

    // Start points should be offset ±expectedHalfOffset perpendicular to the initial 45° diagonal segment
    const startCenterDistP = Math.hypot(preview2.posPoints[0]!.x - 0, preview2.posPoints[0]!.y - 0);
    const startCenterDistN = Math.hypot(preview2.negPoints[0]!.x - 0, preview2.negPoints[0]!.y - 0);
    assert.ok(Math.abs(startCenterDistP - expectedHalfOffset) < 1e-6);
    assert.ok(Math.abs(startCenterDistN - expectedHalfOffset) < 1e-6);

    // End points on horizontal final segment should be at y = 2 ± expectedHalfOffset
    const lastP = preview2.posPoints[preview2.posPoints.length - 1]!;
    const lastN = preview2.negPoints[preview2.negPoints.length - 1]!;
    assert.ok(Math.abs(lastP.y - (2 + expectedHalfOffset)) < 1e-6);
    assert.ok(Math.abs(lastN.y - (2 - expectedHalfOffset)) < 1e-6);

    const committed = router.commitDiffPairRoute();
    assert.ok(committed !== null);
    assert.equal(committed.width, 0.2);
    assert.equal(committed.spacing, spacing);
    assert.equal(committed.layer, "TopCopper");
    assert.equal(committed.netP, "USB_DP");
    assert.equal(committed.netN, "USB_DM");
    assert.equal(router.getTraces().length, 2);

    const drc = runDRC({
      traces: router.getTraces(),
      pads: [],
      vias: [],
      boardOutline: [],
      rules: { ...DEFAULT_DESIGN_RULES, minClearance: spacing - 1e-4, minTraceWidth: 0.2 },
      expectedNets: new Map(),
    });
    assert.equal(drc.violations.filter((v) => v.rule === "copper-clearance").length, 0);
  });
});

describe("FootprintEditorController — Presets, Courtyard, Undo/Redo & .kicad_mod Export", () => {
  it("generates SOIC-8 and BGA-16 pad arrays, computes courtyard, supports undo/redo, and exports valid .kicad_mod", () => {
    const fp = new FootprintEditorController({ name: "SOIC-8_3.9x4.9mm_P1.27mm", description: "Standard SOIC-8" });
    assert.equal(fp.canUndo(), false);
    assert.equal(fp.canRedo(), false);

    // SOIC-8 preset
    const soicPads = fp.generatePadArray("SOIC", { count: 8, pitchMm: 1.27, bodyWidthMm: 3.9 });
    assert.equal(soicPads.length, 8);
    assert.equal(fp.canUndo(), true);
    assert.equal(soicPads[0]!.name, "1");
    assert.equal(soicPads[7]!.name, "8");
    // Pin 1 (top-left) and Pin 8 (top-right) share same y and opposite x
    assert.ok(Math.abs(soicPads[0]!.y - soicPads[7]!.y) < 1e-6);
    assert.ok(Math.abs(soicPads[0]!.x + soicPads[7]!.x) < 1e-6);

    const courtyard = fp.autoGenerateCourtyard(0.25);
    assert.ok(courtyard.minX < soicPads[0]!.x - soicPads[0]!.width / 2);
    assert.ok(courtyard.maxX > soicPads[7]!.x + soicPads[7]!.width / 2);

    const modText = fp.exportToKiCadMod();
    assertBalancedSexp(modText);
    assert.ok(modText.startsWith('(footprint "SOIC-8_3.9x4.9mm_P1.27mm"'));
    assert.ok(modText.includes('(layer "F.Cu")'));
    assert.ok(modText.includes('(layer "F.CrtYd")'));
    assert.ok(modText.includes('(pad "1" smd rect'));
    assert.ok(modText.includes('(pad "8" smd roundrect'));

    // Undo courtyard, then redo courtyard
    assert.equal(fp.undo(), true);
    assert.equal(fp.getState().courtyard, null);
    assert.equal(fp.canRedo(), true);
    assert.equal(fp.redo(), true);
    assert.deepEqual(fp.getState().courtyard, courtyard);

    // Pad CRUD
    fp.addPad({ name: "EP", x: 0, y: 0, width: 2.2, height: 3.0, shape: "rect" });
    assert.equal(fp.getState().pads.length, 9);
    assert.equal(fp.updatePad("EP", { width: 2.4 }), true);
    assert.equal(fp.getState().pads.find((p) => p.name === "EP")!.width, 2.4);
    assert.equal(fp.removePad("EP"), true);
    assert.equal(fp.getState().pads.length, 8);

    // BGA-16 preset
    const bgaPads = fp.generatePadArray("BGA", { count: 16, pitchMm: 0.8 });
    assert.equal(bgaPads.length, 16);
    assert.equal(bgaPads[0]!.name, "A1");
    assert.equal(bgaPads[3]!.name, "A4");
    assert.equal(bgaPads[15]!.name, "D4");
    assert.ok(bgaPads.every((p) => p.shape === "circle"));
    fp.autoGenerateCourtyard(0.5);
    const bgaMod = fp.exportToKiCadMod();
    assertBalancedSexp(bgaMod);
    assert.ok(bgaMod.includes('(pad "D4" smd circle'));
  });
});

describe("SymbolEditorController — Multi-Unit Pins, Undo/Redo & .kicad_sym Export", () => {
  it("manages multi-pin multi-unit symbols with undo/redo and exports valid .kicad_sym", () => {
    const sym = new SymbolEditorController({
      libId: "TL072",
      referencePrefix: "U",
      value: "TL072",
      description: "Dual Low-Noise JFET Op-Amp",
      unitCount: 2,
    });

    sym.addBodyRect({ x: -5.08, y: -5.08, width: 10.16, height: 10.16, unit: 0, fill: "background" });
    sym.addPin({
      number: "3",
      name: "IN+",
      x: -7.62,
      y: 2.54,
      orientation: 0,
      electricalType: "input",
      unit: 1,
    });
    sym.addPin({
      number: "2",
      name: "IN-",
      x: -7.62,
      y: -2.54,
      orientation: 0,
      electricalType: "input",
      unit: 1,
    });
    sym.addPin({
      number: "1",
      name: "OUT",
      x: 7.62,
      y: 0,
      orientation: 180,
      electricalType: "output",
      unit: 1,
    });
    sym.addPin({
      number: "5",
      name: "IN+",
      x: -7.62,
      y: 2.54,
      orientation: 0,
      electricalType: "input",
      unit: 2,
    });
    sym.addPin({
      number: "7",
      name: "OUT",
      x: 7.62,
      y: 0,
      orientation: 180,
      electricalType: "output",
      unit: 2,
    });

    assert.equal(sym.getState().unitCount, 2);
    assert.equal(sym.getState().pins.length, 5);
    assert.equal(sym.updatePin("7", { name: "OUT_B" }), true);
    assert.equal(sym.getState().pins.find((p) => p.number === "7")!.name, "OUT_B");

    // Undo / Redo check
    assert.equal(sym.undo(), true);
    assert.equal(sym.getState().pins.find((p) => p.number === "7")!.name, "OUT");
    assert.equal(sym.redo(), true);
    assert.equal(sym.getState().pins.find((p) => p.number === "7")!.name, "OUT_B");

    // Remove and undo restore
    assert.equal(sym.removePin("2"), true);
    assert.equal(sym.getState().pins.length, 4);
    assert.equal(sym.undo(), true);
    assert.equal(sym.getState().pins.length, 5);

    const kicadSym = sym.exportToKiCadSym();
    assertBalancedSexp(kicadSym);
    assert.ok(kicadSym.startsWith("(kicad_symbol_lib"));
    assert.ok(kicadSym.includes('(symbol "TL072"'));
    assert.ok(kicadSym.includes('(symbol "TL072_0_1"'));
    assert.ok(kicadSym.includes('(symbol "TL072_1_1"'));
    assert.ok(kicadSym.includes('(symbol "TL072_2_1"'));
    assert.ok(kicadSym.includes('(pin output line (at 7.62 0 180) (length 2.54) (name "OUT_B"'));

    // Unit count reduction clamps pins
    sym.setUnitCount(1);
    assert.equal(sym.getState().unitCount, 1);
    assert.ok(sym.getState().pins.every((p) => p.unit === 1));
  });
});
