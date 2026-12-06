// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildLandXmlAlignmentSvg, buildOpenSeesFrameSvg, buildUpfPowerDomainSvg } from "../src/index.js";

describe("Engineering Domain SVG Builders", () => {
  it("renders OpenSees structural frame SVG with deformed overlay", () => {
    const svg = buildOpenSeesFrameSvg(
      {
        nodes: [
          { tag: 1, coords: [0, 0] },
          { tag: 2, coords: [4, 0] },
          { tag: 3, coords: [4, 3] },
        ],
        fixes: [
          { nodeTag: 1, dofs: [1, 1] },
          { nodeTag: 2, dofs: [1, 1] },
        ],
        elements: [
          { tag: 1, type: "truss", nodes: [1, 3] },
          { tag: 2, type: "truss", nodes: [2, 3] },
        ],
        patterns: [{ loads: [{ nodeTag: 3, forces: [10000, 0] }] }],
      },
      {
        displacements: { 1: [0, 0], 2: [0, 0], 3: [0.005, -0.002] },
        elementForces: [
          { elementTag: 1, axialForce: 12500 },
          { elementTag: 2, axialForce: -7500 },
        ],
        maxDisplacement: 0.005,
      },
    );
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.includes("OpenSees Structural Model"));
    assert.ok(svg.includes("<polygon"));
  });

  it("renders LandXML alignment SVG and UPF power domain SVG", () => {
    const alignSvg = buildLandXmlAlignmentSvg({
      name: "Highway1",
      staStart: 100,
      coordGeom: [
        { kind: "Line", start: [0, 0], end: [0, 100] },
        { kind: "Curve", start: [0, 100], end: [50, 150], radius: 50, rot: "ccw" },
      ],
    });
    assert.ok(alignSvg.includes("Highway1"));
    assert.ok(alignSvg.includes("<path d="));

    const upfSvg = buildUpfPowerDomainSvg(
      {
        domains: [
          { name: "PD_AON", primaryPowerNet: "VDD_AON", nominalVoltage: 1.8 },
          { name: "PD_CORE", primaryPowerNet: "VDD_SW", switchable: true, nominalVoltage: 0.9 },
        ],
        isolations: [{ name: "ISO1", domain: "PD_CORE" }],
        levelShifters: [],
      },
      [{ sourceDomain: "PD_CORE", sinkDomain: "PD_AON", signal: "req_out" }],
    );
    assert.ok(upfSvg.includes("PD_CORE"));
    assert.ok(upfSvg.includes("req_out"));
  });
});
