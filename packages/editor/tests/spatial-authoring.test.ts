// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseKiCadBoard } from "@modelscript/kicad/parser";
import {
  CadGizmoSpatialAdapter,
  DiagramSpatialAdapter,
  SpatialAuthoringHost,
} from "@modelscript/rotunda/spatial-authoring";
import {
  computeVrAuthoringHitZones,
  executeVrAuthoringHit,
  hitTestVrAuthoringPanel,
  hitTestVrDiffCard,
  stepEngineeringParameterValue,
} from "@modelscript/rotunda/spatial-authoring-3d-logic";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createSpatialAuthoringHostForDialect,
  KiCadPcbSpatialAdapter,
} from "../src/workbench/panels/visualizer/spatial-authoring-adapters.js";

const SAMPLE_KICAD_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts") (width 0.1))
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 10 15)
    (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS"))
    (property "Value" "10k" (at 0 1 0) (layer "F.SilkS"))
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "VCC"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 24 15)
    (property "Reference" "R2" (at 0 0 0) (layer "F.SilkS"))
    (property "Value" "4.7k" (at 0 1 0) (layer "F.SilkS"))
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "VCC"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
  )
)`;

describe("Universal Polyglot VR-Native Spatial Authoring Protocol (Phase A)", () => {
  it("supports Modelica & SysML v2 diagram blocks with plane-xz grab constraints, connectPorts, spawn, params & undo/redo", () => {
    const adapter = new DiagramSpatialAdapter({
      languageId: "modelica",
      nodes: [
        {
          id: "res1",
          x: 100,
          y: 100,
          width: 80,
          height: 60,
          properties: { name: "res1", className: "Modelica.Electrical.Analog.Basic.Resistor" },
          ports: [
            { id: "p", group: "electrical" },
            { id: "n", group: "electrical" },
          ],
          data: { parameters: { R: 100 } },
        },
        {
          id: "cap1",
          x: 200,
          y: 100,
          width: 80,
          height: 60,
          properties: { name: "cap1", className: "Modelica.Electrical.Analog.Basic.Capacitor" },
          ports: [
            { id: "p", group: "electrical" },
            { id: "n", group: "electrical" },
          ],
          data: { parameters: { C: "1e-6" } },
        },
        {
          id: "thermal1",
          x: 200,
          y: 220,
          width: 80,
          height: 60,
          properties: { name: "thermal1", className: "Modelica.Thermal.HeatTransfer.Components.HeatCapacitor" },
          ports: [{ id: "port", group: "thermal" }],
        },
      ],
      edges: [],
      diagnostics: [
        {
          id: "diag-1",
          severity: "warning",
          title: "Unconnected Pin",
          detail: "res1.n is floating",
          position: [0, 0.2, 0],
          entityId: "res1",
          color: "#f59e0b",
        },
      ],
    });

    const host = new SpatialAuthoringHost(adapter);
    assert.strictEqual(host.getState().entities.length, 3);
    assert.strictEqual(host.getState().capabilities.move, "plane-xz");

    // Grab res1 and try moving in Y as well -> plane-xz must clamp Y delta to 0
    const res1Start = host.getState().entities[0]!.position;
    host.beginGrab("res1", res1Start);
    const mid = host.updateGrab([res1Start[0] + 0.5, res1Start[1] + 99, res1Start[2] - 0.25]);
    const res1Moved = mid.entities.find((e) => e.id === "res1")!;
    assert.strictEqual(res1Moved.position[1], res1Start[1]);
    assert.ok(Math.abs(res1Moved.position[0] - (res1Start[0] + 0.5)) < 1e-4);

    const moveDiff = host.commitGrab();
    assert.ok(moveDiff?.changed);
    assert.strictEqual(moveDiff.diagramActions?.[0]?.type, "move");

    // Reject incompatible domain connection (electrical -> thermal)
    const badConnect = host.connectPorts({ entityId: "res1", portId: "n" }, { entityId: "thermal1", portId: "port" });
    assert.strictEqual(badConnect.changed, false);
    assert.match(badConnect.summary, /Incompatible domains/i);

    // Accept compatible domain connection (electrical -> electrical)
    const goodConnect = host.connectPorts({ entityId: "res1", portId: "n" }, { entityId: "cap1", portId: "p" });
    assert.strictEqual(goodConnect.changed, true);
    assert.strictEqual(goodConnect.diagramActions?.[0]?.type, "connect");
    assert.strictEqual(host.getState().constraints.length, 1);

    // Spawn from glass library & set parameter
    const spawnDiff = host.spawnFromCatalog("Modelica.Electrical.Analog.Basic.Ground", [0.4, 0, 0.4]);
    assert.strictEqual(spawnDiff.changed, true);
    assert.strictEqual(spawnDiff.diagramActions?.[0]?.type, "addComponent");

    const paramDiff = host.setParameter("res1", "R", 4700);
    assert.strictEqual(paramDiff.changed, true);
    assert.strictEqual(paramDiff.diagramActions?.[0]?.type, "updateParameter");

    // Focus next diagnostic
    const pin = host.focusNextDiagnostic();
    assert.strictEqual(pin?.entityId, "res1");

    // Undo / Redo
    const undoParam = host.undo();
    assert.strictEqual(undoParam.changed, true);
    const redoParam = host.redo();
    assert.strictEqual(redoParam.changed, true);
  });

  it("supports 3D CAD / URDF / OpenSCAD assemblies via CadGizmoSpatialAdapter with free-3d grab, cancel & GizmoCommitPayload", () => {
    const adapter = new CadGizmoSpatialAdapter({
      languageId: "urdf",
      components: [
        { name: "base_link", position: [0, 0, 0], shapeType: "mesh" },
        { name: "arm_link", position: [1, 2, 0.5], rotation: [0, 0, 0], shapeType: "cylinder" },
      ],
    });
    const host = new SpatialAuthoringHost(adapter);
    assert.strictEqual(host.getState().capabilities.move, "free-3d");

    // Cancel grab rolls back cleanly without creating undo entry
    host.beginGrab("arm_link", [1, 2, 0.5]);
    host.updateGrab([3, 4, 2]);
    const cancelled = host.cancelGrab();
    assert.deepStrictEqual(cancelled.entities.find((e) => e.id === "arm_link")?.position, [1, 2, 0.5]);
    assert.strictEqual(cancelled.validation.canUndo, false);

    // Commit grab emits GizmoCommitPayload and supports undo/redo
    host.beginGrab("arm_link", [1, 2, 0.5]);
    host.updateGrab([1.5, 2.5, 0.75]);
    const commitDiff = host.commitGrab();
    assert.strictEqual(commitDiff?.changed, true);
    assert.strictEqual(commitDiff.gizmoCommit?.componentName, "arm_link");
    assert.deepStrictEqual(commitDiff.gizmoCommit?.newPosition, [1.5, 2.5, 0.75]);

    const rotDiff = host.rotateSelected(45);
    assert.strictEqual(rotDiff?.gizmoCommit?.newRotation?.[1], 45);

    const undone = host.undo();
    assert.strictEqual(undone.changed, true);
    assert.deepStrictEqual(undone.gizmoCommit?.newRotation, [0, 0, 0]);
  });

  it("supports KiCad PCB via KiCadPcbSpatialAdapter with ratsnest constraints, live DRC, undo/redo & .kicad_pcb writeback", () => {
    const adapter = new KiCadPcbSpatialAdapter(SAMPLE_KICAD_PCB);
    const host = new SpatialAuthoringHost(adapter);

    const initialState = host.getState();
    assert.strictEqual(initialState.entities.length, 2);
    assert.ok(initialState.constraints.length >= 2);
    assert.ok(initialState.validation.diagnosticCount >= 0);

    const r2Before = initialState.entities.find((e) => e.id === "R2")!;
    host.beginGrab("R2", r2Before.position);
    host.updateGrab([r2Before.position[0] - 2.4, r2Before.position[1], r2Before.position[2]]);
    const diff = host.commitGrab();
    assert.strictEqual(diff?.changed, true);
    assert.ok(diff.nextSource?.includes("(kicad_pcb"));

    // Verify parametric X/Y/Rotation edits serialize accurately back to .kicad_pcb
    const setX = host.setParameter("R2", "xMm", 16);
    const setRot = host.setParameter("R2", "rotationDeg", 90);
    assert.strictEqual(setX.changed, true);
    assert.strictEqual(setRot.changed, true);
    assert.ok(setRot.nextSource);

    const reparsed = parseKiCadBoard(setRot.nextSource);
    const r2Parsed = reparsed.footprints.find((fp) => fp.refDes === "R2");
    assert.ok(r2Parsed);
    assert.strictEqual(r2Parsed.at[0], 16);
    assert.strictEqual(r2Parsed.rotation, 90);
  });

  it("routes any dialect cleanly via createSpatialAuthoringHostForDialect", () => {
    const kicadHost = createSpatialAuthoringHostForDialect({
      dialect: "kicad",
      source: SAMPLE_KICAD_PCB,
    });
    assert.strictEqual(kicadHost.getState().languageId, "kicad");
    assert.strictEqual(kicadHost.getState().capabilities.rotate, "step-90");

    const sysmlHost = createSpatialAuthoringHostForDialect({
      dialect: "sysml2",
      source: "package DroneSys {}",
      diagramNodes: [{ id: "FlightController", x: 10, y: 20, width: 100, height: 60 }],
      diagramEdges: [],
    });
    assert.strictEqual(sysmlHost.getState().languageId, "sysml2");
    assert.strictEqual(sysmlHost.getState().capabilities.connectPorts, true);

    const scadHost = createSpatialAuthoringHostForDialect({
      dialect: "scad",
      source: "cube([10,10,10]);",
      cadComponents: [{ name: "Housing", position: [0, 0, 0] }],
    });
    assert.strictEqual(scadHost.getState().languageId, "scad");
    assert.strictEqual(scadHost.getState().capabilities.move, "free-3d");
  });

  it("Phase B: supports pure-3D stereo-native VR panel UV hit-testing, parameter stepping & diff card actions", () => {
    // Parameter stepping across engineering kinds
    assert.strictEqual(
      stepEngineeringParameterValue({ key: "en", label: "Enabled", value: false, kind: "boolean" }, 1),
      true,
    );
    assert.strictEqual(
      stepEngineeringParameterValue({ key: "R", label: "R", value: 100, unit: "Ohm", kind: "number" }, 1),
      110,
    );
    assert.strictEqual(
      stepEngineeringParameterValue({ key: "rot", label: "Rot", value: 270, unit: "deg", kind: "number" }, 1),
      0,
    );
    assert.strictEqual(
      stepEngineeringParameterValue(
        { key: "mode", label: "Mode", value: "buck", kind: "enum", options: ["buck", "boost", "ldo"] },
        -1,
      ),
      "ldo",
    );

    // Hit-testing & executing against KiCad PCB host in pure 3D UV space
    const kicadHost = createSpatialAuthoringHostForDialect({
      dialect: "kicad",
      source: SAMPLE_KICAD_PCB,
    });
    const state0 = kicadHost.getState();
    const zones = computeVrAuthoringHitZones(state0);
    const nextZone = zones.find((z) => z.id === "entity-next");
    const rotZone = zones.find((z) => z.id === "rotate-cw");
    const incXZone = zones.find((z) => z.id === "param-inc-xMm");
    assert.ok(nextZone && rotZone && incXZone);

    // Convert normalized top-left rect center into Three.js bottom-left UV
    const centerUv = (r: { x: number; y: number; w: number; h: number }): [number, number] => [
      r.x + r.w * 0.5,
      1 - (r.y + r.h * 0.5),
    ];

    const [nx, ny] = centerUv(nextZone.rect);
    const hitNext = hitTestVrAuthoringPanel(nx, ny, kicadHost.getState());
    assert.strictEqual(hitNext?.id, "entity-next");
    executeVrAuthoringHit(hitNext!, kicadHost);
    assert.strictEqual(kicadHost.getState().validation.selectedEntityId, "R2");

    const [px, py] = centerUv(incXZone.rect);
    const hitIncX = hitTestVrAuthoringPanel(px, py, kicadHost.getState());
    assert.strictEqual(hitIncX?.id, "param-inc-xMm");
    const stepDiff = executeVrAuthoringHit(hitIncX!, kicadHost);
    assert.strictEqual(stepDiff?.changed, true);
    assert.ok(stepDiff?.nextSource?.includes("24.5"));

    const [rx, ry] = centerUv(rotZone.rect);
    const hitRot = hitTestVrAuthoringPanel(rx, ry, kicadHost.getState());
    assert.strictEqual(hitRot?.id, "rotate-cw");
    const rotDiff = executeVrAuthoringHit(hitRot!, kicadHost);
    assert.strictEqual(rotDiff?.changed, true);

    // Undo button via UV hit
    const undoZone = computeVrAuthoringHitZones(kicadHost.getState()).find((z) => z.id === "undo")!;
    assert.strictEqual(undoZone.disabled, false);
    const [ux, uy] = centerUv(undoZone.rect);
    const hitUndo = hitTestVrAuthoringPanel(ux, uy, kicadHost.getState());
    assert.strictEqual(hitUndo?.id, "undo");
    const undoDiff = executeVrAuthoringHit(hitUndo!, kicadHost);
    assert.strictEqual(undoDiff?.changed, true);

    // Diff card hit-testing (Accept vs Revert)
    assert.strictEqual(hitTestVrDiffCard(0.65, 1 - 0.76), "accept");
    assert.strictEqual(hitTestVrDiffCard(0.86, 1 - 0.76), "revert");
    assert.strictEqual(hitTestVrDiffCard(0.1, 0.9), null);
  });

  it("Phase C: supports library spawning across KiCad/CAD/Diagram and group pattern capture & stamping", () => {
    // 1. KiCad PCB footprint spawn + undo/redo + writeback
    const pcbHost = createSpatialAuthoringHostForDialect({
      dialect: "kicad",
      source: SAMPLE_KICAD_PCB,
    });
    assert.strictEqual(pcbHost.getState().capabilities.instantiateFromLibrary, true);
    const pcbSpawnDiff = pcbHost.spawnFromCatalog("Capacitor_SMD:C_0603_1608Metric", [0, 0, 0]);
    assert.strictEqual(pcbSpawnDiff.changed, true);
    assert.strictEqual(pcbHost.getState().entities.length, 3);
    const spawnedBoard = parseKiCadBoard(pcbSpawnDiff.nextSource ?? "");
    assert.strictEqual(spawnedBoard.footprints.length, 3);

    const pcbUndo = pcbHost.undo();
    assert.strictEqual(pcbUndo.changed, true);
    assert.strictEqual(pcbHost.getState().entities.length, 2);
    const pcbRedo = pcbHost.redo();
    assert.strictEqual(pcbRedo.changed, true);
    assert.strictEqual(pcbHost.getState().entities.length, 3);

    // 2. Pure-3D UV hit-testing of Copy (capture-pattern) & Stamp (stamp-pattern) on KiCad host
    const zonesBeforeCopy = computeVrAuthoringHitZones(pcbHost.getState());
    const copyZone = zonesBeforeCopy.find((z) => z.id === "capture-pattern")!;
    assert.strictEqual(copyZone.disabled, false);
    const stampDisabledZone = zonesBeforeCopy.find((z) => z.id === "stamp-pattern")!;
    assert.strictEqual(stampDisabledZone.disabled, true);

    const centerUv = (r: { x: number; y: number; w: number; h: number }): [number, number] => [
      r.x + r.w * 0.5,
      1 - (r.y + r.h * 0.5),
    ];
    const [cx, cy] = centerUv(copyZone.rect);
    const hitCopy = hitTestVrAuthoringPanel(cx, cy, pcbHost.getState());
    assert.strictEqual(hitCopy?.id, "capture-pattern");
    executeVrAuthoringHit(hitCopy!, pcbHost);
    assert.ok(pcbHost.getState().capturedPatternLabel);

    const stampZone = computeVrAuthoringHitZones(pcbHost.getState()).find((z) => z.id === "stamp-pattern")!;
    assert.strictEqual(stampZone.disabled, false);
    const [sx, sy] = centerUv(stampZone.rect);
    const hitStamp = hitTestVrAuthoringPanel(sx, sy, pcbHost.getState());
    assert.strictEqual(hitStamp?.id, "stamp-pattern");
    const stampPcbDiff = executeVrAuthoringHit(hitStamp!, pcbHost);
    assert.strictEqual(stampPcbDiff?.changed, true);
    assert.strictEqual(pcbHost.getState().entities.length, 4);

    // 3. CAD 3D assembly spawning & undo
    const cadHost = new SpatialAuthoringHost(
      new CadGizmoSpatialAdapter({
        languageId: "scad",
        components: [{ name: "base_plate", position: [0, 0, 0] }],
      }),
    );
    const cadSpawn = cadHost.spawnFromCatalog("Cylinder", [1, 2, 3]);
    assert.strictEqual(cadSpawn.changed, true);
    assert.strictEqual(cadHost.getState().entities.length, 2);
    cadHost.undo();
    assert.strictEqual(cadHost.getState().entities.length, 1);

    // 4. Multi-component Diagram cluster capturePattern + stampPattern
    const diagHost = new SpatialAuthoringHost(
      new DiagramSpatialAdapter({
        languageId: "modelica",
        nodes: [
          {
            id: "res1",
            x: 100,
            y: 100,
            width: 80,
            height: 60,
            properties: { name: "res1", className: "Modelica.Electrical.Analog.Basic.Resistor" },
          },
          {
            id: "cap1",
            x: 200,
            y: 100,
            width: 80,
            height: 60,
            properties: { name: "cap1", className: "Modelica.Electrical.Analog.Basic.Capacitor" },
          },
        ],
        edges: [],
      }),
    );
    const pattern = diagHost.capturePattern(["res1", "cap1"], "RC Filter Stage");
    assert.strictEqual(pattern?.items.length, 2);
    const clusterDiff = diagHost.stampPattern([2.0, 0, 1.0]);
    assert.strictEqual(clusterDiff.changed, true);
    assert.strictEqual(clusterDiff.diagramActions?.length, 2);
    assert.strictEqual(diagHost.getState().entities.length, 4);
  });
});
