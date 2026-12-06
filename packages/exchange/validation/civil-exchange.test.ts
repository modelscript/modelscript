// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildTinSpatialIndex,
  evaluateAlignmentAtStation,
  interpolateTinElevation,
  parseLandXml,
  parseOpenSeesTcl,
  serializeLandXml,
  serializeOpenSeesTcl,
  solveOpenSeesStatic,
  solveOpenSeesTimeHistory,
  validateLandXml,
  validateOpenSeesModel,
  validatePipeNetwork,
} from "../src/civil/index.js";

describe("Civil Engineering Exchange: OpenSees & LandXML", () => {
  it("parses, serializes, and analytically solves a 2D OpenSees truss", () => {
    const tcl = `
      model BasicBuilder -ndm 2 -ndf 2
      set E 200e9
      set A 0.01
      node 1 0.0 0.0
      node 2 4.0 0.0
      node 3 4.0 3.0
      fix 1 1 1
      fix 2 1 1
      uniaxialMaterial Elastic 1 $E
      element truss 1 1 3 $A 1
      element truss 2 2 3 $A 1
      timeSeries Linear 1
      pattern Plain 1 1 {
        load 3 10000.0 0.0
      }
    `;
    const parsed = parseOpenSeesTcl(tcl);
    assert.equal(parsed.ndm, 2);
    assert.equal(parsed.ndf, 2);
    assert.equal(parsed.nodes.length, 3);
    assert.equal(parsed.elements.length, 2);
    assert.equal(validateOpenSeesModel(parsed).valid, true);

    const res = solveOpenSeesStatic(parsed);
    // Element 2 is vertical (no horizontal stiffness), so horizontal force 10kN is carried by diagonal 1->3:
    // F_diag = 10000 / (4/5) = 12500 N tension, vertical reaction at node 2 = -7500 N
    const f1 = res.elementForces.find((e) => e.elementTag === 1)!;
    assert.ok(Math.abs(f1.axialForce - 12500) < 1e-4, `Expected 12500 N, got ${f1.axialForce}`);
    assert.ok(Math.abs(res.reactions[1]![0]! + 10000) < 1e-4);

    // Roundtrip serialization preserves solve result
    const roundtrip = parseOpenSeesTcl(serializeOpenSeesTcl(parsed));
    const res2 = solveOpenSeesStatic(roundtrip);
    assert.ok(Math.abs(res2.displacements[3]![0]! - res.displacements[3]![0]!) < 1e-12);
  });

  it("solves 2D elasticBeamColumn cantilever beam tip deflection PL^3/(3EI)", () => {
    const P = -1000;
    const L = 5;
    const E = 200e9;
    const Iz = 1e-4;
    const tcl = `
      model BasicBuilder -ndm 2 -ndf 3
      node 1 0.0 0.0
      node 2 ${L} 0.0
      fix 1 1 1 1
      geomTransf Linear 1
      element elasticBeamColumn 1 1 2 0.02 ${E} ${Iz} 1
      timeSeries Linear 1
      pattern Plain 1 1 {
        load 2 0.0 ${P} 0.0
      }
    `;
    const model = parseOpenSeesTcl(tcl);
    const res = solveOpenSeesStatic(model);
    const expectedV = (P * L * L * L) / (3 * E * Iz);
    assert.ok(Math.abs(res.displacements[2]![1]! - expectedV) < 1e-9);
    assert.ok(Math.abs(res.reactions[1]![2]! - -P * L) < 1e-6);
  });

  it("validates broken OpenSees references and solves Newmark-beta SDOF time-history", () => {
    const bad = parseOpenSeesTcl(`
      model BasicBuilder -ndm 2 -ndf 2
      node 1 0 0
      element truss 1 1 99 0.01 5
    `);
    const v = validateOpenSeesModel(bad);
    assert.equal(v.valid, false);
    assert.ok(v.issues.some((i) => i.code === "OPENSEES_ELEM_NODE"));
    assert.ok(v.issues.some((i) => i.code === "OPENSEES_ELEM_MAT"));

    const sdof = parseOpenSeesTcl(`
      model BasicBuilder -ndm 2 -ndf 2
      node 1 0.0 0.0
      node 2 0.0 1.0 -mass 100.0 100.0
      fix 1 1 1
      fix 2 0 1
      uniaxialMaterial Elastic 1 1000.0
      element truss 1 1 2 1.0 1
    `);
    const gm = Array.from({ length: 40 }, (_, i) => (i < 10 ? 2.0 * Math.sin(0.3 * i) : 0));
    const th = solveOpenSeesTimeHistory(sdof, gm, 0.02, { rayleighAlpha: 0.05 });
    assert.equal(th.steps, 40);
    assert.ok(th.peakDisplacements[2]![0]! > 0);
  });

  it("parses LandXML, interpolates TIN surface, evaluates alignment, and checks pipe slopes", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <LandXML xmlns="http://www.landxml.org/schema/LandXML-1.2" version="1.2">
      <Units><Metric linearUnit="meter" /></Units>
      <Project name="Highway Interchange" />
      <Surfaces>
        <Surface name="EG">
          <Definition surfType="TIN">
            <Pnts>
              <P id="1">0 0 10.0</P>
              <P id="2">0 100 20.0</P>
              <P id="3">100 0 10.0</P>
            </Pnts>
            <Faces>
              <F>1 2 3</F>
            </Faces>
          </Definition>
        </Surface>
      </Surfaces>
      <Alignments>
        <Alignment name="Mainline" staStart="100">
          <CoordGeom>
            <Line length="100"><Start>0 0</Start><End>0 100</End></Line>
            <Curve rot="ccw" radius="50" length="78.5398163397"><Start>0 100</Start><Center>50 100</Center><End>50 150</End></Curve>
          </CoordGeom>
        </Alignment>
      </Alignments>
      <PipeNetworks>
        <PipeNetwork name="Storm" pipeNetType="storm">
          <Structs>
            <Struct name="MH-1" elevRim="102.0" elevSump="100.0"><Center>10 10</Center></Struct>
            <Struct name="MH-2" elevRim="101.5" elevSump="99.5"><Center>10 60</Center></Struct>
            <Struct name="MH-3" elevRim="101.0" elevSump="100.2"><Center>10 110</Center></Struct>
          </Structs>
          <Pipes>
            <Pipe name="P-1" refStart="MH-1" refEnd="MH-2" length="50"><CircPipe diameter="0.45" material="RCP" /></Pipe>
            <Pipe name="P-2" refStart="MH-2" refEnd="MH-3" length="50"><CircPipe diameter="0.45" material="RCP" /></Pipe>
          </Pipes>
        </PipeNetwork>
      </PipeNetworks>
    </LandXML>`;

    const doc = parseLandXml(xml);
    assert.equal(doc.projectName, "Highway Interchange");
    assert.equal(doc.surfaces.length, 1);

    // Barycentric elevation at (E=25, N=25): z = 10 + 0.1 * E = 12.5
    const tinIdx = buildTinSpatialIndex(doc.surfaces[0]!);
    assert.deepEqual(tinIdx.queryPoint(25, 25), [0]);
    assert.deepEqual(tinIdx.queryPoint(150, 150), []);
    const elev = interpolateTinElevation(doc.surfaces[0]!, 25, 25);
    assert.ok(elev !== null && Math.abs(elev - 12.5) < 1e-9);
    assert.equal(interpolateTinElevation(doc.surfaces[0]!, 150, 150), null);

    // Alignment evaluation on line (sta 150 -> E=50, N=0) and curve (sta 200 -> theta=0)
    const ptLine = evaluateAlignmentAtStation(doc.alignments[0]!, 150);
    assert.ok(Math.abs(ptLine.easting - 50) < 1e-6);
    assert.ok(Math.abs(ptLine.northing - 0) < 1e-6);

    const ptCurveEnd = evaluateAlignmentAtStation(doc.alignments[0]!, 200 + 50 * (Math.PI / 2));
    assert.ok(Math.abs(ptCurveEnd.northing - 50) < 1e-3);
    assert.ok(Math.abs(ptCurveEnd.easting - 150) < 1e-3);

    // Pipe network detects adverse slope on P-2
    const pipeIssues = validatePipeNetwork(doc.pipeNetworks[0]!);
    assert.ok(pipeIssues.some((i) => i.code === "LANDXML_PIPE_NEGATIVE_SLOPE" && i.pipeName === "P-2"));
    assert.equal(validateLandXml(doc).valid, false);

    // Roundtrip XML serialization
    const rt = parseLandXml(serializeLandXml(doc));
    assert.equal(rt.alignments[0]!.coordGeom.length, 2);
    assert.equal(rt.pipeNetworks[0]!.pipes.length, 2);
  });
});
