// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeSceneBounds, type CadComponent } from "../src/cad-viewer-helpers";
import {
  buildGenericCameraTour,
  getCameraTourStopArrivalTime,
  getCameraTourTotalDuration,
  remapCameraTourToPlinth,
  sampleCameraTour,
  type CameraTour,
} from "../src/camera-tour";

describe("@modelscript/cad-viewer camera-tour", () => {
  it("samples multi-stop Catmull-Rom tours smoothly and respects loop/non-loop modes", () => {
    const tour: CameraTour = {
      id: "test-tour",
      title: "Test Tour",
      loop: false,
      stops: [
        { id: "s0", label: "Overview", position: [10, 8, 10], target: [0, 0, 0], durationSec: 2, holdSec: 1 },
        { id: "s1", label: "Detail A", position: [4, 3, 2], target: [1, 0, 0], durationSec: 2, holdSec: 1 },
        { id: "s2", label: "Detail B", position: [-4, 5, -3], target: [-1, 1, 0], durationSec: 2, holdSec: 1 },
      ],
    };

    const total = getCameraTourTotalDuration(tour);
    assert.equal(total, 7);

    const tStart = sampleCameraTour(tour, 0);
    assert.ok(tStart);
    assert.equal(tStart.activeStopIndex, 0);
    assert.deepEqual(tStart.position, [10, 8, 10]);

    const tArrive1 = getCameraTourStopArrivalTime(tour, 1);
    assert.equal(tArrive1, 3);
    const s1 = sampleCameraTour(tour, tArrive1);
    assert.ok(s1);
    assert.equal(s1.activeStopIndex, 1);
    assert.deepEqual(s1.position, [4, 3, 2]);
    assert.deepEqual(s1.target, [1, 0, 0]);

    const sMid = sampleCameraTour(tour, 2.0);
    assert.ok(sMid);
    assert.equal(sMid.activeStopIndex, 1);
    for (const v of [...sMid.position, ...sMid.target]) {
      assert.ok(Number.isFinite(v));
    }

    const sEnd = sampleCameraTour(tour, 99);
    assert.ok(sEnd);
    assert.equal(sEnd.finished, true);
    assert.equal(sEnd.activeStopIndex, 2);
    assert.deepEqual(sEnd.position, [-4, 5, -3]);

    const sLoop = sampleCameraTour({ ...tour, loop: true }, getCameraTourTotalDuration(tour, true) + 0.1);
    assert.ok(sLoop);
    assert.equal(sLoop.finished, false);
  });

  it("builds a generic component-bounds tour for arbitrary 3D assemblies", () => {
    const components: CadComponent[] = [
      {
        name: "chassis",
        cad: { uri: "inline://chassis", position: [0, 0, 0] },
        proceduralMesh: {
          vertices: [-5, 0, -3, 5, 0, -3, 5, 2, 3, -5, 2, 3],
          indices: [0, 1, 2],
          normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
        },
      },
      {
        name: "rotor_arm",
        cad: { uri: "inline://rotor", position: [3, 2, 1] },
        proceduralMesh: {
          vertices: [-1, 0, -1, 1, 0, -1, 1, 3, 1, -1, 3, 1],
          indices: [0, 1, 2],
          normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
        },
      },
    ];
    const bounds = computeSceneBounds(components);
    const tour = buildGenericCameraTour(components, bounds);
    assert.ok(tour);
    assert.ok(tour.stops.length >= 3);
    assert.equal(tour.stops[0]!.id, "overview");
    assert.ok(tour.stops.some((s) => s.highlightComponent === "chassis"));
  });

  it("enriches generic tours with GD&T callouts (prioritizing FAIL), CADPort stops, and subsystem grouping", () => {
    const hierarchicalComps: CadComponent[] = [
      {
        name: "propulsion.turbine",
        cad: { uri: "inline://t", position: [0, 0, 0] },
        ports: [{ name: "outlet", port: { feature: "flange_out", offsetPosition: [1, 0, 0] } }],
        proceduralMesh: { vertices: [0, 0, 0, 2, 1, 1], indices: [0, 1, 0], normals: [0, 1, 0, 0, 1, 0] },
      },
      {
        name: "propulsion.nozzle",
        cad: { uri: "inline://n", position: [2, 0, 0] },
        proceduralMesh: { vertices: [0, 0, 0, 1, 1, 1], indices: [0, 1, 0], normals: [0, 1, 0, 0, 1, 0] },
      },
      {
        name: "avionics.imu",
        cad: { uri: "inline://i", position: [-2, 1, 0] },
        proceduralMesh: { vertices: [0, 0, 0, 1, 1, 1], indices: [0, 1, 0], normals: [0, 1, 0, 0, 1, 0] },
      },
    ];
    const bounds = computeSceneBounds(hierarchicalComps);

    // Without GD&T -> subsystem grouping + CADPort stop
    const portTour = buildGenericCameraTour(hierarchicalComps, bounds);
    assert.ok(portTour);
    assert.ok(portTour.stops.some((s) => s.label.startsWith("Subsystem: propulsion")));
    assert.ok(portTour.stops.some((s) => s.id.startsWith("port-")));

    // With GD&T -> prioritizes FAIL callout over PASS
    const gdtTour = buildGenericCameraTour(hierarchicalComps, bounds, {
      showGdt: true,
      gdtOverlay: {
        datums: [{ label: "A", name: "Primary Flange", anchor: [0, 0, 0] }],
        callouts: [
          {
            id: "c-pass",
            label: "Flatness Pass",
            characteristic: "flatness",
            symbol: "⏥",
            tolerance: 0.05,
            unit: "mm",
            datums: [],
            anchor: [0, 1, 0],
            status: "PASS",
          },
          {
            id: "c-fail",
            label: "Runout Breach",
            characteristic: "total_runout",
            symbol: "⌰",
            tolerance: 0.02,
            unit: "mm",
            datums: [{ label: "A" }],
            anchor: [2, 0.5, 0],
            status: "FAIL",
          },
        ],
      },
    });
    assert.ok(gdtTour);
    const gdtStops = gdtTour.stops.filter((s) => s.id.startsWith("gdt-") && !s.id.startsWith("gdt-datum-"));
    assert.equal(gdtStops.length, 2);
    assert.ok(gdtStops[0]!.label.includes("Runout Breach"));
    assert.ok(gdtTour.stops.some((s) => s.id === "gdt-datum-A"));
  });

  it("snaps directly between stops when reducedMotion is true and preserves sectionPlane metadata", () => {
    const tour: CameraTour = {
      id: "reduced-test",
      title: "Reduced Motion Tour",
      loop: false,
      stops: [
        { id: "s0", label: "Start", position: [10, 5, 10], target: [0, 0, 0], durationSec: 2, holdSec: 1 },
        {
          id: "s1",
          label: "Cutaway",
          position: [4, 2, 4],
          target: [0, 1, 0],
          durationSec: 2,
          holdSec: 1,
          sectionPlane: { axis: "y", offset: 0, autoSweep: true },
        },
      ],
    };

    // During travel segment (t = 1.5s, between hold0 [0..1] and arrival1 [3]), reducedMotion snaps to target stop s1
    const snapped = sampleCameraTour(tour, 1.5, false, true);
    assert.ok(snapped);
    assert.equal(snapped.activeStopIndex, 1);
    assert.deepEqual(snapped.position, [4, 2, 4]);
    assert.deepEqual(snapped.activeStop.sectionPlane, { axis: "y", offset: 0, autoSweep: true });
  });

  it("remaps a model-space tour into the 1:1 VR plinth stage frame with safe bounds", () => {
    const modelTour: CameraTour = {
      id: "gdsii:sram",
      title: "SRAM Flythrough",
      sourceFormat: "gdsii",
      loop: true,
      stops: [
        { id: "s0", label: "Die Overview", position: [20, 14, 20], target: [0, 0, 0], durationSec: 2, holdSec: 1 },
        { id: "s1", label: "Stack Pass", position: [4, 1.5, 4], target: [2, 0.4, -2], durationSec: 2, holdSec: 1 },
      ],
    };

    const plinthCenter: [number, number, number] = [0, 0.85, -1.65];
    const remapped = remapCameraTourToPlinth(modelTour, plinthCenter, 1.4);
    assert.equal(remapped.stops.length, 2);
    for (const stop of remapped.stops) {
      assert.ok(stop.position[1] >= 0.45, `Camera Y ${stop.position[1]} below floor safety`);
      const horizDist = Math.hypot(stop.position[0] - stop.target[0], stop.position[2] - stop.target[2]);
      assert.ok(horizDist >= 0.77 && horizDist <= 6.21, `Unexpected horizDist ${horizDist}`);
      for (const v of [...stop.position, ...stop.target]) {
        assert.ok(Number.isFinite(v));
      }
    }
  });

  it("samples interior collinear holdSec:0 waypoints with constant linear velocity and preserves partVisibility", () => {
    const corridorTour: CameraTour = {
      id: "corridor-linear",
      title: "Corridor Linear Flight",
      loop: false,
      stops: [
        { id: "lead", label: "Lead-In", position: [-20, 1, 0], target: [-14, 0, 0], durationSec: 2, holdSec: 0 },
        {
          id: "c0",
          label: "Entry",
          position: [-10, 1, 0],
          target: [-4, 0, 0],
          durationSec: 2,
          holdSec: 0,
          partVisibility: { L5_METAL1: "hidden", L7_METAL2: "hidden" },
        },
        {
          id: "c1",
          label: "Mid",
          position: [0, 1, 0],
          target: [6, 0, 0],
          durationSec: 2,
          holdSec: 0,
          partVisibility: { L5_METAL1: "hidden", L7_METAL2: "hidden" },
        },
        {
          id: "c2",
          label: "Exit",
          position: [10, 1, 0],
          target: [16, 0, 0],
          durationSec: 2,
          holdSec: 0,
          partVisibility: { L5_METAL1: "hidden", L7_METAL2: "hidden" },
        },
      ],
    };

    // With auto easing + holdSec:0 across interior segment c0->c1 (t=[2..4]), speed is constant 5 units/s
    const q1 = sampleCameraTour(corridorTour, 2.5, false);
    const q2 = sampleCameraTour(corridorTour, 3.0, false);
    const q3 = sampleCameraTour(corridorTour, 3.5, false);
    assert.ok(q1 && q2 && q3);
    assert.ok(Math.abs(q1.position[0] - -7.5) < 1e-4, `Expected x=-7.5 at t=2.5, got ${q1.position[0]}`);
    assert.ok(Math.abs(q2.position[0] - -5.0) < 1e-4, `Expected x=-5.0 at t=3.0, got ${q2.position[0]}`);
    assert.ok(Math.abs(q3.position[0] - -2.5) < 1e-4, `Expected x=-2.5 at t=3.5, got ${q3.position[0]}`);
    assert.deepEqual(q2.activeStop.partVisibility, { L5_METAL1: "hidden", L7_METAL2: "hidden" });

    const remapped = remapCameraTourToPlinth(corridorTour, [0, 0.9, -1.5], 1.2);
    assert.deepEqual(remapped.stops[1]!.partVisibility, { L5_METAL1: "hidden", L7_METAL2: "hidden" });
  });
});
