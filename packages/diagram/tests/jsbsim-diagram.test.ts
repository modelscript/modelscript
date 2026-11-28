// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { buildJsbsimDiagram, renderJsbsimSvg, type JsbsimFdmLike } from "../src/jsbsim-diagram-builder.js";

const sampleFdm: JsbsimFdmLike = {
  name: "C172P",
  metrics: {
    wingspan: 36.0,
    chord: 4.9,
    wingarea: 174.0,
    htailarea: 21.9,
    vtailarea: 16.5,
    aerorp: { x: 43.1, y: 0.0, z: 0.0 },
  },
  massBalance: {
    emptywt: 1500.0,
    cg: { x: 41.0, y: 0.0, z: 0.0 },
  },
};

test("JSBSim Diagram: Builds X6 graph cells for fuselage, main wing, horizontal tail, and reference points", () => {
  const diag = buildJsbsimDiagram(sampleFdm);
  assert.equal(diag.title, "C172P 6-DOF Airframe Geometry");
  assert.ok(diag.cells.length >= 5);

  const fuselage = diag.cells.find((c) => c.id === "fuselage");
  assert.ok(fuselage);
  assert.equal(fuselage.shape, "rect");

  const wing = diag.cells.find((c) => c.id === "wing_main");
  assert.ok(wing);
  assert.equal((wing.data as any)?.span, 36.0);

  const cg = diag.cells.find((c) => c.id === "marker_cg");
  assert.ok(cg);
  assert.equal(cg.shape, "circle");

  const aerorp = diag.cells.find((c) => c.id === "marker_aerorp");
  assert.ok(aerorp);
});

test("JSBSim SVG: Renders standalone blueprint planform with wing span callout and CG/AERORP markers", () => {
  const svg = renderJsbsimSvg(sampleFdm);
  assert.ok(svg.startsWith("<svg"));
  assert.ok(svg.includes("C172P"));
  assert.ok(svg.includes("b = 36 ft"));
  assert.ok(svg.includes('CG (Station: 41")'));
  assert.ok(svg.includes('AERORP (43.1")'));
  assert.ok(svg.includes("THRUST VECTOR"));
  assert.ok(svg.endsWith("</svg>\n"));
});

test("JSBSim Diagram & SVG: Normalizes JsbsimDocument/JsbsimModel with SI units, engines, gear, and FCS channels", () => {
  const parsedDocLike = {
    model: {
      name: "MediumAltitudeUAV",
      version: "2.0",
      metrics: {
        wingArea: 6.4,
        wingspan: 8.5,
        chord: 0.75,
        lengthUnit: "m",
        areaUnit: "m2",
        locationUnit: "m",
        aeroCenter: { x: 2.2, y: 0, z: 0 },
      },
      massBalance: {
        emptyWeight: 185,
        cgLocation: { x: 2.12, y: 0, z: 0 },
        weightUnit: "kg",
        locationUnit: "m",
      },
      groundReactions: [
        { name: "NOSE", type: "BOGEY", location: { x: 0.65, y: 0, z: -0.68 } },
        { name: "MAIN_LEFT", type: "BOGEY", location: { x: 2.38, y: -0.82, z: -0.68 } },
      ],
      engines: [{ name: "UAV_Turboprop", type: "TURBINE", location: { x: 0.4, y: 0, z: 0 }, maxThrust: 220 }],
      fcsChannels: [
        {
          name: "Pitch",
          type: "PITCH",
          inputs: ["ap/theta-cmd-rad", "-attitude/theta-rad", "fcs/pitch-error"],
          output: "fcs/pitch-pos-rad",
        },
      ],
    },
  };

  const diag = buildJsbsimDiagram(parsedDocLike as unknown as JsbsimFdmLike);
  assert.equal(diag.title, "MediumAltitudeUAV 6-DOF Airframe Geometry");
  const fuselage = diag.cells.find((c) => c.id === "fuselage");
  assert.equal(fuselage?.label, "MediumAltitudeUAV");
  const wing = diag.cells.find((c) => c.id === "wing_main");
  assert.equal(wing?.label, "Main Wing (Span: 8.5 m, Chord: 0.75 m)");
  assert.ok(diag.cells.some((c) => c.id === "gear_NOSE"));
  assert.ok(diag.cells.some((c) => c.id === "engine_0_UAV_Turboprop"));
  assert.ok(diag.cells.some((c) => c.id === "fcs_Pitch"));
  assert.ok(diag.cells.some((c) => c.shape === "edge" && c.source?.cell === "fcs_Pitch"));

  const svg = renderJsbsimSvg(parsedDocLike as unknown as JsbsimFdmLike);
  assert.ok(svg.includes("MediumAltitudeUAV"));
  assert.ok(svg.includes("b = 8.5 m, c̄ = 0.75 m"));
  assert.ok(svg.includes("2.1 m") || svg.includes("2.12 m"));
  assert.ok(svg.includes("AERORP (2.2 m)"));
});
