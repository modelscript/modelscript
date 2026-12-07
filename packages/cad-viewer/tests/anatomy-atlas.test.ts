// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ANATOMY_SUBSYSTEMS,
  type AnatomicalCoordFrame,
  classifyAnatomyPartSystem,
  createBodyParts3dManifest,
  getAnatomicalFrameMatrix4,
  inferAnatomySubsystemsFromParts,
  mapPhysiologyTelemetryToColor,
  resolveAnatomyMeshUrl,
  transformAnatomicalPoint,
} from "../src/anatomy-atlas";
import { createDefaultAssemblyVisibility, resolvePartPresentation } from "../src/assembly-visibility";

function mat3Determinant(m4: readonly number[]): number {
  const a00 = m4[0],
    a10 = m4[1],
    a20 = m4[2];
  const a01 = m4[4],
    a11 = m4[5],
    a21 = m4[6];
  const a02 = m4[8],
    a12 = m4[9],
    a22 = m4[10];
  return a00 * (a11 * a22 - a12 * a21) - a01 * (a10 * a22 - a12 * a20) + a02 * (a10 * a21 - a11 * a20);
}

describe("anatomy-atlas", () => {
  it("transforms anatomical points cleanly with proper right-handed rotations (det = +1)", () => {
    const frames: AnatomicalCoordFrame[] = ["ras", "lps", "isb_opensim", "threejs"];
    const sample: [number, number, number] = [0.15, -0.08, 0.42];

    for (const from of frames) {
      for (const to of frames) {
        const forward = transformAnatomicalPoint(sample, from, to);
        const back = transformAnatomicalPoint(forward, to, from);
        assert.ok(Math.abs(back[0] - sample[0]) < 1e-12);
        assert.ok(Math.abs(back[1] - sample[1]) < 1e-12);
        assert.ok(Math.abs(back[2] - sample[2]) < 1e-12);

        const m = getAnatomicalFrameMatrix4(from, to);
        assert.equal(m.length, 16);
        assert.equal(mat3Determinant(m), 1, `Expected det=+1 for ${from} -> ${to}`);
      }
    }

    // Verify specific medical conventions: RAS <-> LPS flips X and Y, preserves Z
    const lpsFromRas = transformAnatomicalPoint([10, 20, 30], "ras", "lps", { fromUnit: "mm", toUnit: "m" });
    assert.deepEqual(lpsFromRas, [-0.01, -0.02, 0.03]);

    // Verify OpenSim (ISB): +X Anterior, +Y Superior, +Z Right -> RAS: (+Z, +X, +Y)
    const rasFromOsim = transformAnatomicalPoint([0.1, 0.4, 0.2], "isb_opensim", "ras");
    assert.deepEqual(rasFromOsim, [0.2, 0.1, 0.4]);
  });

  it("integrates all 11 organ-system layers with AssemblyVisibilityState ghost-shell and isolation", () => {
    assert.equal(ANATOMY_SUBSYSTEMS.length, 11);
    const skinDef = ANATOMY_SUBSYSTEMS.find((s) => s.id === "integumentary");
    assert.equal(skinDef?.defaultGhostable, true);

    const ghostVis = createDefaultAssemblyVisibility({ ghostShellEnabled: true });
    const skinPres = resolvePartPresentation("integumentary", ghostVis, {
      isDefaultGhostable: skinDef?.defaultGhostable,
    });
    const heartPres = resolvePartPresentation("cardiovascular", ghostVis, { isDefaultGhostable: false });
    assert.equal(skinPres.visible, true);
    assert.equal(skinPres.ghosted, true);
    assert.ok(skinPres.opacity < 0.5);
    assert.equal(heartPres.visible, true);
    assert.equal(heartPres.ghosted, false);
    assert.equal(heartPres.opacity, 1);

    const isolatedVis = createDefaultAssemblyVisibility({ isolatedSubsystemId: "cardiovascular" });
    assert.equal(resolvePartPresentation("cardiovascular", isolatedVis).visible, true);
    assert.equal(resolvePartPresentation("cardiovascular", isolatedVis).highlighted, true);
    assert.equal(resolvePartPresentation("skeletal", isolatedVis).visible, false);
  });

  it("classifies FMA, OpenSim, FEBio, and DICOM-RT RTSTRUCT names into organ-system summaries", () => {
    const parts = [
      { name: "Skin_Body_Contour", fmaId: "FMA:7163" },
      { name: "pelvis" },
      { name: "femur_r" },
      { name: "rect_fem_r" },
      { name: "Heart" },
      { name: "myocardium" },
      { name: "Lung_L" },
      { name: "SpinalCord" },
      { name: "liver_parenchyma" },
      { name: "Kidney_R" },
      { name: "thyroid" },
      { name: "spleen" },
      { name: "prostate" },
    ];

    assert.equal(classifyAnatomyPartSystem({ name: "FMA7088" }), "cardiovascular");
    assert.equal(classifyAnatomyPartSystem({ name: "quadriceps" }), "muscular");

    const summaries = inferAnatomySubsystemsFromParts(parts);
    const byId = new Map(summaries.map((s) => [s.id, s]));
    assert.equal(byId.get("integumentary")?.partCount, 1);
    assert.equal(byId.get("integumentary")?.defaultGhostable, true);
    assert.equal(byId.get("skeletal")?.partCount, 2);
    assert.equal(byId.get("muscular")?.partCount, 1);
    assert.equal(byId.get("cardiovascular")?.partCount, 2);
    assert.equal(byId.get("respiratory")?.partCount, 1);
    assert.equal(byId.get("nervous")?.partCount, 1);
    assert.equal(byId.get("digestive")?.partCount, 1);
    assert.equal(byId.get("urinary")?.partCount, 1);
    assert.equal(byId.get("endocrine")?.partCount, 1);
    assert.equal(byId.get("lymphatic")?.partCount, 1);
    assert.equal(byId.get("reproductive")?.partCount, 1);
  });

  it("resolves BodyParts3D manifest URIs and clamps physiological telemetry colors", () => {
    const manifest = createBodyParts3dManifest("https://example.org/bp3d");
    assert.equal(resolveAnatomyMeshUrl(manifest, "FMA:7088"), "https://example.org/bp3d/FMA7088.glb");
    assert.equal(resolveAnatomyMeshUrl(manifest, "FMA24474"), "https://example.org/bp3d/FMA24474.glb");
    assert.equal(resolveAnatomyMeshUrl(manifest, "FMA:9999999"), null);

    const lowSpo2 = mapPhysiologyTelemetryToColor("spo2_pct", 70);
    const highSpo2 = mapPhysiologyTelemetryToColor("spo2_pct", 105);
    assert.equal(lowSpo2.normalized, 0);
    assert.equal(highSpo2.normalized, 1);
    assert.ok(highSpo2.rgb[0] > lowSpo2.rgb[0]);
    assert.match(highSpo2.hex, /^#[0-9a-f]{6}$/);

    const bpMid = mapPhysiologyTelemetryToColor("blood_pressure_mmhg", 120);
    assert.equal(bpMid.normalized, 0.5);
    for (const c of bpMid.rgb) {
      assert.ok(c >= 0 && c <= 1);
    }
  });
});
