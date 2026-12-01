// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { buildJsbsimDiagram, renderJsbsimSvg, type JsbsimFdmLike } from "../src/jsbsim-diagram-builder.js";
import { renderCellsSvg, type RawGraphCell } from "../src/svg-renderer.js";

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

function rectsOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
  margin = 0,
): boolean {
  return !(
    a.x + a.width + margin <= b.x ||
    b.x + b.width + margin <= a.x ||
    a.y + a.height + margin <= b.y ||
    b.y + b.height + margin <= a.y
  );
}

test("JSBSim Diagram: Multi-channel FCS nodes use concise labels, clean bounds, and do not overlap airframe nodes", () => {
  const c172Like: JsbsimFdmLike = {
    name: "c172",
    metrics: {
      wingarea: 174,
      wingspan: 35.8,
      chord: 4.9,
      htailarea: 21.9,
      vtailarea: 16.5,
      aerorp: { x: 43.1, y: 0, z: 0 },
      lengthUnit: "ft",
      locationUnit: "in",
    },
    massBalance: {
      emptywt: 1500,
      cg: { x: 41.0, y: 0, z: 0 },
      locationUnit: "in",
    },
    groundReactions: [
      { name: "NOSE", type: "BOGEY", x: -6.8, y: 0, z: -20 },
      { name: "LEFT_TIP", type: "STRUCTURE", x: 43.1, y: -215, z: 0 },
      { name: "RIGHT_TIP", type: "STRUCTURE", x: 43.1, y: 215, z: 0 },
    ],
    propulsion: [{ name: "eng_io320", x: -19.7, y: 0, z: 26.6 }],
    fcsChannels: [
      {
        name: "Pitch",
        inputs: ["fcs/elevator-cmd-norm", "fcs/pitch-trim-cmd-norm", "fcs/pitch-trim-sum", "fcs/elevator-pos-deg"],
        output: "fcs/pitch-pos-rad",
      },
      {
        name: "Roll",
        inputs: [
          "fcs/aileron-cmd-norm",
          "fcs/roll-trim-cmd-norm",
          "fcs/roll-trim-sum",
          "fcs/left-aileron-pos-deg",
          "fcs/roll-trim-sum",
          "fcs/right-aileron-pos-deg",
        ],
        output: "fcs/roll-pos-rad",
      },
      {
        name: "Yaw",
        inputs: ["fcs/rudder-cmd-norm", "fcs/yaw-trim-cmd-norm", "fcs/yaw-trim-sum", "fcs/rudder-pos-deg"],
        output: "fcs/yaw-pos-rad",
      },
      {
        name: "Flaps",
        inputs: ["fcs/flap-cmd-norm", "fcs/flap-pos-deg"],
        output: "fcs/flaps-pos-rad",
      },
    ],
  };

  const diag = buildJsbsimDiagram(c172Like);
  const fcsNodes = diag.cells.filter((c) => c.id.startsWith("fcs_") && c.x !== undefined);
  const airframeNodes = diag.cells.filter(
    (c) =>
      c.x !== undefined &&
      !c.id.startsWith("fcs_") &&
      (c.id === "fuselage" ||
        c.id === "wing_main" ||
        c.id === "tail_horizontal" ||
        c.id.startsWith("gear_") ||
        c.id.startsWith("engine_")),
  );

  assert.equal(fcsNodes.length, 4);
  assert.ok(airframeNodes.length >= 6);

  for (const fcs of fcsNodes) {
    assert.ok(fcs.label && !fcs.label.includes("\n"), "FCS label should be concise single-line summary");
    assert.ok(fcs.label.length <= 32, `FCS label '${fcs.label}' should stay compact`);
    assert.ok((fcs.width ?? 0) >= 176 && (fcs.width ?? 0) <= 240, "FCS width should be cleanly bounded");
    assert.ok(Array.isArray(fcs.data?.["inputs"]) && (fcs.data["inputs"] as string[]).length >= 2);

    const fcsBox = { x: fcs.x!, y: fcs.y!, width: fcs.width!, height: fcs.height! };
    for (const af of airframeNodes) {
      const afBox = { x: af.x!, y: af.y!, width: af.width!, height: af.height! };
      assert.equal(
        rectsOverlap(fcsBox, afBox, 12),
        false,
        `FCS node '${fcs.id}' must not overlap airframe node '${af.id}'`,
      );
    }
  }

  for (let i = 0; i < fcsNodes.length; i++) {
    for (let j = i + 1; j < fcsNodes.length; j++) {
      const a = fcsNodes[i]!;
      const b = fcsNodes[j]!;
      assert.equal(
        rectsOverlap(
          { x: a.x!, y: a.y!, width: a.width!, height: a.height! },
          { x: b.x!, y: b.y!, width: b.width!, height: b.height! },
          10,
        ),
        false,
        `FCS nodes '${a.id}' and '${b.id}' must have clean vertical separation`,
      );
    }
  }

  const fcsEdges = diag.cells.filter((c) => c.shape === "edge" && c.id.startsWith("edge_fcs_"));
  assert.equal(fcsEdges.length, 4);
  const labelMidYs = fcsEdges.map((e) => e.vertices?.[1]?.y ?? 0).sort((a, b) => a - b);
  for (let i = 1; i < labelMidYs.length; i++) {
    assert.ok(labelMidYs[i]! - labelMidYs[i - 1]! >= 18, "FCS edge label lanes must not overlap");
  }

  const cellsSvg = renderCellsSvg({ cells: diag.cells as unknown as RawGraphCell[] }, { theme: "light" });
  assert.ok(!cellsSvg.includes("fcs/aileron-cmd-norm"), "Verbose input lists must not overflow into SVG");
  assert.ok(cellsSvg.includes("FCS: Roll (6 in)"));
});
