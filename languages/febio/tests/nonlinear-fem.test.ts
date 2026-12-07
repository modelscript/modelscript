// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFebio } from "../src/parser/index.js";
import { evaluateHyperelasticStress, type Mat3, solveFebioNonlinearFem } from "../src/solver/index.js";
import type { FebioMaterial } from "../src/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DUMMY_RANGE = { startOffset: 0, endOffset: 1, startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 };

const FIVE_TET_PATCH_FEB = `<?xml version="1.0" encoding="ISO-8859-1"?>
<febio_spec version="4.0">
  <Module type="solid"/>
  <Material>
    <material id="1" name="TissueMR" type="Mooney-Rivlin">
      <c1>2.0</c1>
      <c2>0.5</c2>
      <k>50.0</k>
    </material>
  </Material>
  <Mesh>
    <Nodes name="CubeNodes">
      <node id="1">0, 0, 0</node>
      <node id="2">1, 0, 0</node>
      <node id="3">1, 1, 0</node>
      <node id="4">0, 1, 0</node>
      <node id="5">0, 0, 1</node>
      <node id="6">1, 0, 1</node>
      <node id="7">1, 1, 1</node>
      <node id="8">0, 1, 1</node>
    </Nodes>
    <Elements type="tet4" name="CubeDomain">
      <elem id="1">1, 2, 3, 6</elem>
      <elem id="2">1, 3, 4, 8</elem>
      <elem id="3">1, 6, 8, 5</elem>
      <elem id="4">3, 6, 7, 8</elem>
      <elem id="5">1, 3, 6, 8</elem>
    </Elements>
    <NodeSet name="BottomZ"><node id="1"/><node id="2"/><node id="3"/><node id="4"/></NodeSet>
    <NodeSet name="PinOrigin"><node id="1"/></NodeSet>
    <NodeSet name="PinXAxis"><node id="2"/></NodeSet>
    <NodeSet name="TopZ"><node id="5"/><node id="6"/><node id="7"/><node id="8"/></NodeSet>
  </Mesh>
  <MeshDomains>
    <SolidDomain name="CubeDomain" mat="1"/>
  </MeshDomains>
  <Boundary>
    <bc name="FixBottomZ" type="zero displacement" node_set="BottomZ"><z_dof>1</z_dof></bc>
    <bc name="FixOriginXY" type="zero displacement" node_set="PinOrigin"><x_dof>1</x_dof><y_dof>1</y_dof></bc>
    <bc name="FixPinY" type="zero displacement" node_set="PinXAxis"><y_dof>1</y_dof></bc>
    <bc name="StretchTop" type="prescribed displacement" node_set="TopZ">
      <dof>z</dof>
      <value>0.1</value>
    </bc>
  </Boundary>
</febio_spec>`;

describe("FEBio Nonlinear Total-Lagrangian tet4 FEM & Biological Constitutive Models", () => {
  it("evaluates stress-free reference F=I across Neo-Hookean, Mooney-Rivlin, Ogden, and anisotropic HGO", () => {
    const I: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const mats: FebioMaterial[] = [
      { id: "1", name: "NH", type: "neo-Hookean", c1: 1.5, k: 40, range: DUMMY_RANGE },
      { id: "2", name: "MR", type: "Mooney-Rivlin", c1: 1.5, c2: 0.4, k: 40, range: DUMMY_RANGE },
      { id: "3", name: "OG", type: "Ogden", ogdenMu: 3.0, ogdenAlpha: 4.0, k: 40, range: DUMMY_RANGE },
      {
        id: "4",
        name: "HGO",
        type: "HGO",
        c1: 1.0,
        k: 40,
        k1: 10.0,
        k2: 3.0,
        fiberDirection: [1, 0, 0],
        range: DUMMY_RANGE,
      },
    ];

    for (const mat of mats) {
      const ref = evaluateHyperelasticStress(I, mat);
      assert.ok(Math.abs(ref.W) < 1e-12, `${mat.type} reference W must be 0`);
      assert.ok(ref.vonMises < 1e-10, `${mat.type} reference vonMises must be 0`);
    }

    // HGO anisotropic test: stretch along fiber [1,0,0] must produce higher axial stress than transverse [0,1,0]
    const hgo = mats[3]!;
    const F_along: Mat3 = [1.2, 0, 0, 0, 1.0, 0, 0, 0, 1.0];
    const F_trans: Mat3 = [1.0, 0, 0, 0, 1.2, 0, 0, 0, 1.0];
    const sAlong = evaluateHyperelasticStress(F_along, hgo);
    const sTrans = evaluateHyperelasticStress(F_trans, hgo);
    assert.ok(sAlong.sigma[0] > sTrans.sigma[4] * 1.5, "HGO fiber direction must be significantly stiffer");
  });

  it("passes 5-tet unit-cube uniaxial tension patch test with uniform stress matching analytical Mooney-Rivlin", () => {
    const doc = parseFebio(FIVE_TET_PATCH_FEB);
    const res = solveFebioNonlinearFem(doc, { loadSteps: 5, maxNewtonIter: 20, residualTol: 1e-8 });

    assert.equal(res.converged, true);
    assert.ok(res.residualNorm < 1e-7, `Expected residual < 1e-7, got ${res.residualNorm}`);
    assert.equal(res.elementStates.length, 5);

    // Every element in the 5-tet cube must share identical uniform stress sigma_zz
    const sigZ0 = res.elementStates[0]!.cauchyStress[8];
    assert.ok(sigZ0 > 0.5);
    for (const st of res.elementStates) {
      assert.ok(
        Math.abs(st.cauchyStress[8] - sigZ0) < 1e-5,
        `Patch test non-uniformity: ${st.cauchyStress[8]} vs ${sigZ0}`,
      );
    }

    // Lateral contraction ux at node 2 (1,0,0) gives uniform lateral stretch lambda_t = 1 + ux
    const n2Disp = res.nodalDisplacements.find((d) => d.nodeId === "2")!;
    assert.ok(n2Disp.ux < 0, "Expected Poisson lateral contraction ux < 0 under axial tension");
    const lambdaT = 1.0 + n2Disp.ux;
    const analytical = evaluateHyperelasticStress([lambdaT, 0, 0, 0, lambdaT, 0, 0, 0, 1.1], doc.materials[0]!);
    assert.ok(Math.abs(sigZ0 - analytical.sigma[8]) < 1e-5);
  });

  it("solves pressurized myocardium tet4 finite-element model from human-anatomy-digital-twin", () => {
    const heartFebPath = join(__dirname, "../../../packages/examples/human-anatomy-digital-twin/heart_myocardium.feb");
    const febXml = readFileSync(heartFebPath, "utf8");
    const doc = parseFebio(febXml);

    const res = solveFebioNonlinearFem(doc, { loadSteps: 4, maxNewtonIter: 25, residualTol: 1e-7 });
    assert.equal(res.converged, true);
    assert.ok(res.residualNorm < 1e-6);

    // ValveRingBase (nodes 1,2,3) fixed; apex node 4 deforms with positive strain energy & stress
    for (const fixedId of ["1", "2", "3"]) {
      assert.equal(res.nodalDisplacements.find((d) => d.nodeId === fixedId)?.magnitude, 0);
    }
    const apex = res.nodalDisplacements.find((d) => d.nodeId === "4")!;
    assert.ok(apex.magnitude > 0, "Expected apex displacement > 0 under intraventricular pressure");
    assert.ok(res.maxVonMisesStress > 0);
    assert.ok(res.totalStrainEnergy > 0);
  });
});
