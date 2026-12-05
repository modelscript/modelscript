// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_DESIGN_RULES, runDRC } from "../src/ecad/engine/drc.js";
import { PcbEditorController, type ECADPoint, type PcbEditorEvent } from "../src/ecad/engine/pcb-editor-controller.js";
import type { RenderPad, RenderTrace, RenderVia } from "../src/ecad/engine/renderer.js";
import { DEFAULT_ROUTING_RULES, PCBRouter, type RoutingRules } from "../src/ecad/engine/router.js";
import type { PCBLayout } from "../src/ecad/gerber.js";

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

function makeBaseLayout(): PCBLayout {
  return {
    traces: [],
    pads: [
      {
        center: [0, 0],
        shape: "circle",
        width: 1.4,
        height: 1.4,
        drill: 0,
        layer: "TopCopper",
        net: "NET_A",
        component: "R1",
      },
      {
        center: [2.5, 0],
        shape: "circle",
        width: 1.4,
        height: 1.4,
        drill: 0,
        layer: "TopCopper",
        net: "NET_B",
        component: "R1",
      },
      {
        center: [10, 0],
        shape: "circle",
        width: 1.4,
        height: 1.4,
        drill: 0,
        layer: "TopCopper",
        net: "NET_A",
        component: "R2",
      },
      {
        center: [12.5, 0],
        shape: "circle",
        width: 1.4,
        height: 1.4,
        drill: 0,
        layer: "TopCopper",
        net: "NET_C",
        component: "R2",
      },
      {
        center: [5, 6],
        shape: "circle",
        width: 1.4,
        height: 1.4,
        drill: 0,
        layer: "TopCopper",
        net: "NET_A",
        component: "R3",
      },
    ],
    vias: [],
    outline: {
      vertices: [
        [-5, -5],
        [20, -5],
        [20, 15],
        [-5, 15],
      ],
    },
    netlist: {
      components: [
        {
          name: "R1",
          pins: ["1", "2"],
          placement: { footprint: "R_0805", layer: "TopCopper", x: 1.25, y: 0, angle: 0 },
        },
        {
          name: "R2",
          pins: ["1", "2"],
          placement: { footprint: "R_0805", layer: "TopCopper", x: 11.25, y: 0, angle: 0 },
        },
        { name: "R3", pins: ["1"], placement: { footprint: "TP", layer: "TopCopper", x: 5, y: 6, angle: 0 } },
      ],
      nets: [
        {
          id: "NET_A",
          pins: [
            { name: "R1.1", component: "R1", localName: "1" },
            { name: "R2.1", component: "R2", localName: "1" },
            { name: "R3.1", component: "R3", localName: "1" },
          ],
        },
        {
          id: "NET_B",
          pins: [{ name: "R1.2", component: "R1", localName: "2" }],
        },
        {
          id: "NET_C",
          pins: [{ name: "R2.2", component: "R2", localName: "2" }],
        },
      ],
      totalPins: 5,
      totalConnections: 3,
    },
  };
}

describe("PCBRouter — Highlight, Walkaround, and Push-and-Shove", () => {
  it("highlight mode routes through obstacle without detouring and reports collisions", () => {
    const pads: RenderPad[] = [
      makePad("U1", "1", "NET_A", 0, 0),
      makePad("U2", "1", "NET_A", 10, 0),
      makePad("U3", "1", "NET_BLOCK", 5, 0, 2.0, 2.0),
    ];
    const rules: RoutingRules = { ...DEFAULT_ROUTING_RULES, obstacleMode: "highlight" };
    const router = new PCBRouter(pads, [], rules);
    let highlighted = false;
    router.onEvent((ev) => {
      if (ev.type === "collision-highlighted") highlighted = true;
    });

    router.startRoute("TopCopper", { x: 0, y: 0 }, "NET_A");
    const preview = router.updateRoute({ x: 10, y: 0 });
    assert.equal(preview.length, 2, "Highlight mode must not insert walkaround detour waypoints");
    assert.equal(highlighted, true);
    assert.ok(router.getCollisions().some((c) => c.kind === "pad" && c.netId === "NET_BLOCK"));
  });

  it("walkaround mode detours cleanly around a blocking foreign pad, trace, and via without DRC errors", () => {
    const pads: RenderPad[] = [
      makePad("U1", "1", "NET_A", 0, 0),
      makePad("U2", "1", "NET_A", 14, 0),
      makePad("U3", "1", "NET_PAD_BLK", 4, 0, 1.8, 1.8),
    ];
    const traces: RenderTrace[] = [
      {
        points: [
          { x: 8, y: -1.5 },
          { x: 8, y: 1.5 },
        ],
        width: 0.3,
        layer: "TopCopper",
        netId: "NET_TRK_BLK",
        selected: false,
      },
    ];
    const vias: RenderVia[] = [
      { center: { x: 11, y: 0 }, outerRadius: 0.6, drillRadius: 0.3, netId: "NET_VIA_BLK", selected: false },
    ];
    const rules: RoutingRules = {
      ...DEFAULT_ROUTING_RULES,
      traceWidth: 0.25,
      clearance: 0.2,
      obstacleMode: "walkaround",
    };

    const router = new PCBRouter(pads, traces, rules, vias);
    router.setMode("diagonal45");
    router.startRoute("TopCopper", { x: 0, y: 0 }, "NET_A");
    const preview = router.updateRoute({ x: 14, y: 0 });

    assert.ok(preview.length >= 4, `Expected multi-waypoint walkaround around obstacles, got ${preview.length}`);
    router.addWaypoint({ x: 14, y: 0 });
    const committed = router.commitRoute();
    assert.ok(committed !== null);

    const drc = runDRC({
      traces: [committed, ...traces],
      pads,
      vias,
      boardOutline: [],
      rules: { ...DEFAULT_DESIGN_RULES, minClearance: rules.clearance, minTraceWidth: rules.traceWidth },
      expectedNets: new Map(),
    });
    const clearanceViolations = drc.violations.filter((v) => v.rule === "copper-clearance");
    assert.equal(
      clearanceViolations.length,
      0,
      `Expected DRC-clean walkaround, got: ${JSON.stringify(clearanceViolations)}`,
    );
  });

  it("walkaround mode picks the shorter side around an asymmetric obstacle", () => {
    const pads: RenderPad[] = [makePad("U1", "1", "NET_A", 0, 0), makePad("U2", "1", "NET_A", 10, 0)];
    // Vertical trace extending mostly downward (-6..+1) -> going over the top (+y) is much shorter
    const traces: RenderTrace[] = [
      {
        points: [
          { x: 5, y: -6 },
          { x: 5, y: 1 },
        ],
        width: 0.25,
        layer: "TopCopper",
        netId: "NET_WALL",
        selected: false,
      },
    ];
    const router = new PCBRouter(pads, traces, {
      ...DEFAULT_ROUTING_RULES,
      clearance: 0.2,
      obstacleMode: "walkaround",
    });
    router.setMode("manhattan");
    router.startRoute("TopCopper", { x: 0, y: 0 }, "NET_A");
    const preview = router.updateRoute({ x: 10, y: 0 });
    assert.ok(preview.length >= 4);
    assert.ok(
      preview.every((p) => p.y >= -0.01),
      `Expected shorter top-side detour (y >= 0), got ${JSON.stringify(preview)}`,
    );
  });

  it("shove mode laterally displaces a movable foreign track and produces DRC-clean copper", () => {
    const pads: RenderPad[] = [makePad("U1", "1", "NET_A", 0, 0), makePad("U2", "1", "NET_A", 10, 0)];
    const foreignTrace: RenderTrace = {
      points: [
        { x: 2, y: 0.2 },
        { x: 8, y: 0.2 },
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
    };
    const router = new PCBRouter(pads, [foreignTrace], rules);
    router.setMode("manhattan");

    let shovedEvents = 0;
    router.onEvent((ev) => {
      if (ev.type === "traces-shoved") shovedEvents++;
    });

    router.startRoute("TopCopper", { x: 0, y: 0 }, "NET_A");
    router.addWaypoint({ x: 10, y: 0 });
    const committed = router.commitRoute();

    assert.ok(committed !== null);
    assert.equal(shovedEvents, 1);
    const deltas = router.getLastShovedTraces();
    assert.equal(deltas.length, 1);
    // Min center-to-center spacing = 0.25/2 + 0.25/2 + 0.2 = 0.45mm
    assert.ok(
      foreignTrace.points[0]!.y >= 0.45,
      `Expected foreign trace shoved to y >= 0.45, got ${foreignTrace.points[0]!.y}`,
    );
    assert.ok(foreignTrace.points[1]!.y >= 0.45);

    const drc = runDRC({
      traces: [foreignTrace, committed],
      pads,
      vias: [],
      boardOutline: [],
      rules: { ...DEFAULT_DESIGN_RULES, minClearance: 0.2, minTraceWidth: 0.25 },
      expectedNets: new Map(),
    });
    assert.equal(drc.violations.filter((v) => v.rule === "copper-clearance").length, 0);
  });

  it("shove mode falls back cleanly to walkaround when blocked by an immovable pad or locked trace", () => {
    const pads: RenderPad[] = [
      makePad("U1", "1", "NET_A", 0, 0),
      makePad("U2", "1", "NET_A", 10, 0),
      // Immovable pad behind the foreign trace: clean at y=0.2 (dist 1.15 >= 1.025), but blocks shoving to y>=0.45 (dist < 1.025)
      makePad("U_PIN", "1", "NET_PIN", 5, 1.35, 1.4, 1.4),
    ];
    const foreignTrace: RenderTrace = {
      points: [
        { x: 2, y: 0.2 },
        { x: 8, y: 0.2 },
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
    };
    const router = new PCBRouter(pads, [foreignTrace], rules);
    router.setMode("diagonal45");

    router.startRoute("TopCopper", { x: 0, y: 0 }, "NET_A");
    const preview = router.updateRoute({ x: 10, y: 0 });
    assert.ok(preview.length >= 3, "Should fall back to walkaround detour when shove is blocked by pad");
    // Foreign trace must remain untouched
    assert.equal(foreignTrace.points[0]!.y, 0.2);
    assert.equal(foreignTrace.points[1]!.y, 0.2);

    router.addWaypoint({ x: 10, y: 0 });
    const committed = router.commitRoute();
    assert.ok(committed !== null);
    assert.equal(router.getLastShovedTraces().length, 0);

    const drc = runDRC({
      traces: [foreignTrace, committed],
      pads,
      vias: [],
      boardOutline: [],
      rules: { ...DEFAULT_DESIGN_RULES, minClearance: 0.2, minTraceWidth: 0.25 },
      expectedNets: new Map(),
    });
    assert.equal(drc.violations.filter((v) => v.rule === "copper-clearance").length, 0);

    // Locked trace must never be shoved either
    const lockedTrace: RenderTrace & { locked?: boolean } = {
      points: [
        { x: 2, y: 0.2 },
        { x: 8, y: 0.2 },
      ],
      width: 0.25,
      layer: "TopCopper",
      netId: "NET_OTHER",
      selected: false,
      locked: true,
    };
    const lockedRouter = new PCBRouter(
      [makePad("U1", "1", "NET_A", 0, 0), makePad("U2", "1", "NET_A", 10, 0)],
      [lockedTrace],
      rules,
    );
    lockedRouter.setMode("diagonal45");
    lockedRouter.startRoute("TopCopper", { x: 0, y: 0 }, "NET_A");
    const lockedPreview = lockedRouter.updateRoute({ x: 10, y: 0 });
    assert.ok(lockedPreview.length >= 3, "Locked foreign trace must trigger walkaround fallback");
    assert.equal(lockedTrace.points[0]!.y, 0.2);
  });

  it("cancelRoute rolls back session shoves made via addWaypoint", () => {
    const pads: RenderPad[] = [makePad("U1", "1", "NET_A", 0, 0)];
    const foreignTrace: RenderTrace = {
      points: [
        { x: 2, y: 0.2 },
        { x: 8, y: 0.2 },
      ],
      width: 0.25,
      layer: "TopCopper",
      netId: "NET_OTHER",
      selected: false,
    };
    const router = new PCBRouter(pads, [foreignTrace], {
      ...DEFAULT_ROUTING_RULES,
      traceWidth: 0.25,
      clearance: 0.2,
      obstacleMode: "shove",
    });
    router.setMode("manhattan");
    router.startRoute("TopCopper", { x: 0, y: 0 }, "NET_A");
    router.addWaypoint({ x: 10, y: 0 });
    assert.ok(foreignTrace.points[0]!.y >= 0.45);

    router.cancelRoute();
    assert.equal(foreignTrace.points[0]!.y, 0.2);
    assert.equal(foreignTrace.points[1]!.y, 0.2);
  });
});

describe("PcbEditorController — Placement, Ratsnest MST, Live DRC, Routing & Undo/Redo", () => {
  it("moves and rotates components with grid snap and updates pad coordinates", () => {
    const controller = new PcbEditorController(makeBaseLayout(), { gridMm: 0.5, snapToGrid: true });

    // Move R3 from (5, 6) to (6.23, 8.74) -> snaps to (6.0, 8.5)
    const moved = controller.moveComponent("R3", { x: 6.23, y: 8.74 });
    assert.equal(moved, true);

    const layoutAfterMove = controller.getLayout();
    const r3Comp = layoutAfterMove.netlist.components.find((c) => c.name === "R3")!;
    const r3Pad = layoutAfterMove.pads.find((p) => p.component === "R3")!;
    assert.deepEqual({ x: r3Comp.placement!.x, y: r3Comp.placement!.y }, { x: 6, y: 8.5 });
    assert.deepEqual(r3Pad.center, [6, 8.5]);

    // Rotate R1 (origin 1.25, 0; pads at [0,0] and [2.5,0]) by +90 degrees -> pads at [1.25, -1.25] and [1.25, 1.25]
    const rotated = controller.rotateComponent("R1", 90);
    assert.equal(rotated, true);
    const r1Pads = controller.getLayout().pads.filter((p) => p.component === "R1");
    assert.ok(Math.abs(r1Pads[0]!.center[0] - 1.25) < 1e-5);
    assert.ok(Math.abs(r1Pads[0]!.center[1] - -1.25) < 1e-5);
    assert.ok(Math.abs(r1Pads[1]!.center[0] - 1.25) < 1e-5);
    assert.ok(Math.abs(r1Pads[1]!.center[1] - 1.25) < 1e-5);
  });

  it("computes Prim's MST ratsnest, removes edges on connected tracks, and updates length on pad move", () => {
    const controller = new PcbEditorController(makeBaseLayout(), { gridMm: 0.5, snapToGrid: true });

    // Initial NET_A has 3 pads: R1.1 (0,0), R3.1 (5,6), R2.1 (10,0)
    // MST connects (0,0)-(5,6) [len ~7.81] and (5,6)-(10,0) [len ~7.81] (both < 10)
    const initialRats = controller.getRatsnest().filter((e) => e.netName === "NET_A");
    assert.equal(initialRats.length, 2);

    // Move disconnected R3 from (5, 6) to (5, 3) -> MST edges shorten accordingly
    controller.moveComponent("R3", { x: 5, y: 3 });
    const movedRats = controller.getRatsnest().filter((e) => e.netName === "NET_A");
    assert.equal(movedRats.length, 2);
    const expectedLen = Math.hypot(5, 3);
    assert.ok(Math.abs(movedRats[0]!.lengthMm - expectedLen) < 1e-4);

    // Connect R1.1 (0,0) to R3.1 (5,3) with a track -> only 1 ratsnest edge should remain!
    const trk = controller.addTrack({
      start: [0, 0],
      end: [5, 3],
      width: 0.25,
      layer: "TopCopper",
      net: "NET_A",
    });
    const afterOneTrack = controller.getRatsnest().filter((e) => e.netName === "NET_A");
    assert.equal(afterOneTrack.length, 1);
    assert.ok(Math.abs(afterOneTrack[0]!.lengthMm - Math.hypot(5, 3)) < 1e-4);

    // Connect R3.1 (5,3) to R2.1 (10,0) -> all 3 pads are in 1 cluster -> 0 ratsnest edges!
    controller.addTrack({
      start: [5, 3],
      end: [10, 0],
      width: 0.25,
      layer: "TopCopper",
      net: "NET_A",
    });
    assert.equal(controller.getRatsnest().filter((e) => e.netName === "NET_A").length, 0);

    // Remove first track -> edge reappears
    controller.removeTrack(trk.id);
    assert.equal(controller.getRatsnest().filter((e) => e.netName === "NET_A").length, 1);
  });

  it("detects live DRC copper clearance violations on component collision and clears on undo", () => {
    const controller = new PcbEditorController(makeBaseLayout(), { gridMm: 0.5, snapToGrid: true });
    const baselineClearanceErrors = controller.getDrcViolations().filter((v) => v.rule === "copper-clearance");
    assert.equal(baselineClearanceErrors.length, 0);

    // Move R3 (NET_A) directly onto R1.2 (2.5, 0, NET_B) -> causes copper-clearance error
    controller.moveComponent("R3", { x: 2.5, y: 0 });
    const collisionErrors = controller.getDrcViolations().filter((v) => v.rule === "copper-clearance");
    assert.ok(collisionErrors.length > 0, "Expected live DRC copper-clearance violation on pad overlap");

    // Undo restores non-colliding placement and clears DRC violation
    assert.equal(controller.undo(), true);
    assert.equal(controller.getDrcViolations().filter((v) => v.rule === "copper-clearance").length, 0);
  });

  it("records undoable layout diff for interactive walkaround and shove routing with exact undo/redo parity", () => {
    const layout: PCBLayout = {
      traces: [
        {
          start: [2, 0.2],
          end: [8, 0.2],
          width: 0.25,
          layer: "TopCopper",
          net: "NET_OTHER",
        },
      ],
      pads: [
        {
          center: [0, 0],
          shape: "circle",
          width: 1.2,
          height: 1.2,
          drill: 0,
          layer: "TopCopper",
          net: "NET_A",
          component: "J1",
        },
        {
          center: [10, 0],
          shape: "circle",
          width: 1.2,
          height: 1.2,
          drill: 0,
          layer: "TopCopper",
          net: "NET_A",
          component: "J2",
        },
      ],
      vias: [],
      outline: null,
      netlist: {
        components: [
          { name: "J1", pins: ["1"], placement: { footprint: "TP", layer: "TopCopper", x: 0, y: 0, angle: 0 } },
          { name: "J2", pins: ["1"], placement: { footprint: "TP", layer: "TopCopper", x: 10, y: 0, angle: 0 } },
        ],
        nets: [
          {
            id: "NET_A",
            pins: [
              { name: "J1.1", component: "J1", localName: "1" },
              { name: "J2.1", component: "J2", localName: "1" },
            ],
          },
        ],
        totalPins: 2,
        totalConnections: 1,
      },
    };

    const controller = new PcbEditorController(layout, {
      gridMm: 0.1,
      snapToGrid: false,
      routingMode: "manhattan",
      obstacleMode: "shove",
      routingRules: { traceWidth: 0.25, clearance: 0.2 },
      drcRules: { minClearance: 0.2, minTraceWidth: 0.2 },
    });

    const events: PcbEditorEvent["type"][] = [];
    const unsubscribe = controller.subscribe((ev) => events.push(ev.type));

    assert.equal(controller.getRatsnest().length, 1);

    controller.startRoute({ x: 0, y: 0 }, "NET_A", "TopCopper");
    const preview: ECADPoint[] = controller.updateRouteCursor({ x: 10, y: 0 });
    assert.ok(preview.length >= 2);

    const committed = controller.commitRoute();
    assert.ok(committed.length >= 1);
    assert.equal(controller.getRatsnest().length, 0, "Committed route should eliminate NET_A ratsnest");
    assert.equal(controller.getDrcViolations().filter((v) => v.rule === "copper-clearance").length, 0);

    // Foreign track should have been shoved upward
    const shovedTracks = controller.getTracks().filter((t) => t.net === "NET_OTHER");
    assert.equal(shovedTracks.length, 1);
    assert.ok(shovedTracks[0]!.start[1] >= 0.45);
    const afterCommitJson = JSON.stringify(controller.getLayout());

    // Undo must restore BOTH removed new route AND original unshoved foreign track
    assert.equal(controller.canUndo(), true);
    assert.equal(controller.undo(), true);
    assert.equal(controller.getRatsnest().length, 1);
    const restoredForeign = controller.getTracks().filter((t) => t.net === "NET_OTHER");
    assert.equal(restoredForeign.length, 1);
    assert.equal(restoredForeign[0]!.start[1], 0.2);
    assert.equal(controller.getTracks().filter((t) => t.net === "NET_A").length, 0);

    // Redo must restore exact post-commit layout
    assert.equal(controller.canRedo(), true);
    assert.equal(controller.redo(), true);
    assert.equal(JSON.stringify(controller.getLayout()), afterCommitJson);
    assert.ok(events.includes("route-committed"));
    unsubscribe();
  });

  it("supports explicit transactions, rubber-banding, vias, ECO netlist update, and rollback", () => {
    const controller = new PcbEditorController(makeBaseLayout(), { gridMm: 0.5, snapToGrid: true });

    // Rubber-band track connected to R3
    controller.addTrack({
      start: [0, 0],
      end: [5, 6],
      width: 0.25,
      layer: "TopCopper",
      net: "NET_A",
    });
    controller.moveComponent("R3", { x: 7, y: 6 }, undefined, { moveAttachedTracks: true });
    const stretchedTrack = controller.getTracks()[0]!;
    assert.deepEqual(stretchedTrack.end, [7, 6]);

    // Rollback transaction discards intermediate changes
    controller.beginTransaction("Temp edit");
    const v = controller.addVia({ center: [3, 3], drill: 0.3, annularRing: 0.15, net: "NET_A" });
    assert.equal(controller.getVias().length, 1);
    controller.rollbackTransaction();
    assert.equal(controller.getVias().length, 0);
    assert.equal(v.net, "NET_A");

    // Committed transaction bundles multiple edits into 1 undo step
    const undoBefore = controller.getState().undoStack.length;
    controller.beginTransaction("Batch via + move");
    controller.addVia({ center: [4, 4], drill: 0.3, annularRing: 0.15, net: "NET_A" });
    controller.moveComponent("R3", { x: 8, y: 6 });
    controller.commitTransaction();
    assert.equal(controller.getState().undoStack.length, undoBefore + 1);
    assert.equal(controller.getVias().length, 1);
    controller.undo();
    assert.equal(controller.getVias().length, 0);
    assert.deepEqual(controller.getLayout().pads.find((p) => p.component === "R3")!.center, [7, 6]);

    // ECO update reassigns nets while preserving component placements
    const ecoNetlist = controller.getLayout().netlist;
    ecoNetlist.nets = [
      {
        id: "NET_ECO",
        pins: [
          { name: "R1.1", component: "R1", localName: "1" },
          { name: "R3.1", component: "R3", localName: "1" },
        ],
      },
    ];
    controller.applyEcoNetlistUpdate(ecoNetlist, { removeOrphanTracks: true });
    assert.ok(controller.getRatsnest().some((e) => e.netName === "NET_ECO"));
    assert.equal(controller.getTracks().length, 0);
  });
});
