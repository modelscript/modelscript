// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateSnFatigueLife,
  gmshToGltf2,
  parseCodeAsterComm,
  parseExodusDescriptor,
  parseFluentJournal,
  parseMatMl,
  parseMooseHit,
  parseVtkLegacy,
  parseVtuXml,
  serializeMatMl,
  serializeVtkLegacy,
  type GmshMesh,
} from "../src/index.js";

describe("Mechanical & Multiphysics Extended Formats", () => {
  it("parses/serializes VTK Legacy, VTU XML, and Exodus II descriptors", () => {
    const vtk = `# vtk DataFile Version 3.0
Test Grid
ASCII
DATASET UNSTRUCTURED_GRID
POINTS 3 double
0 0 0
1 0 0
0 1 0
CELLS 1 4
3 0 1 2
CELL_TYPES 1
5
POINT_DATA 3
SCALARS pressure double 1
LOOKUP_TABLE default
100.0
101.0
102.0
`;
    const parsed = parseVtkLegacy(vtk);
    assert.equal(parsed.points.length, 3);
    assert.equal(parsed.cells.length, 1);
    assert.deepEqual(parsed.pointData["pressure"]!.values, [100, 101, 102]);
    const rt = parseVtkLegacy(serializeVtkLegacy(parsed));
    assert.equal(rt.cells.length, 1);

    const vtu = parseVtuXml(`
      <VTKFile type="UnstructuredGrid"><UnstructuredGrid><Piece NumberOfPoints="3" NumberOfCells="1">
        <Points><DataArray Name="Points" NumberOfComponents="3">0 0 0 1 0 0 0 1 0</DataArray></Points>
        <Cells>
          <DataArray Name="connectivity">0 1 2</DataArray>
          <DataArray Name="offsets">3</DataArray>
          <DataArray Name="types">5</DataArray>
        </Cells>
        <PointData><DataArray Name="temp" NumberOfComponents="1">300 310 320</DataArray></PointData>
      </Piece></UnstructuredGrid></VTKFile>
    `);
    assert.equal(vtu.points.length, 3);
    assert.deepEqual(vtu.pointData["temp"]!.values, [300, 310, 320]);

    const exo = parseExodusDescriptor(
      JSON.stringify({
        title: "Bracket",
        numDim: 3,
        numNodes: 120,
        numElements: 400,
        blocks: [{ id: 1, elemType: "TETRA4", numElems: 400, nodesPerElem: 4 }],
        sideSets: [{ id: 10, name: "FixedFace", numSides: 24 }],
      }),
    );
    assert.equal(exo.blocks[0]!.elemType, "TETRA4");
  });

  it("parses Fluent (.jou), MOOSE (.i HIT), Code_Aster (.comm), MatML, S-N fatigue, and glTF 2.0", () => {
    const fluent = parseFluentJournal(`
      define/models/viscous/ke-realizable yes
      define/boundary-conditions/velocity-inlet inlet_air 10
      solve/iterate 250
    `);
    assert.equal(fluent.turbulenceModel, "ke-realizable");
    assert.equal(fluent.iterations, 250);

    const moose = parseMooseHit(`
      [Mesh]
        type = GeneratedMesh
        nx = 20
      []
      [Kernels]
        [./diff]
          type = Diffusion
          variable = u
        [../]
      []
    `);
    assert.equal(moose.length, 2);
    assert.equal(moose[1]!.children[0]!.params["type"], "Diffusion");

    const aster = parseCodeAsterComm(`
      MAIL = LIRE_MAILLAGE(FORMAT='MED')
      RESU = MECA_STATIQUE(MODELE=MO)
    `);
    assert.deepEqual(
      aster.operators.map((o) => o.operator),
      ["LIRE_MAILLAGE", "MECA_STATIQUE"],
    );

    const matXml = serializeMatMl([
      { name: "Ti-6Al-4V", elasticModulusPa: 114e9, poissonRatio: 0.34, yieldStrengthPa: 880e6, densityKgM3: 4430 },
    ]);
    const mats = parseMatMl(matXml);
    assert.equal(mats[0]!.name, "Ti-6Al-4V");
    assert.equal(mats[0]!.elasticModulusPa, 114e9);

    const life = evaluateSnFatigueLife(
      [
        { cycles: 1e3, stressAmplitudePa: 600e6 },
        { cycles: 1e6, stressAmplitudePa: 300e6 },
      ],
      424.264e6,
    );
    assert.ok(life > 1e4 && life < 1e5);

    const gmsh: GmshMesh = {
      version: "4.1",
      physicalNames: [],
      nodes: [
        { tag: 1, x: 0, y: 0, z: 0 },
        { tag: 2, x: 1, y: 0, z: 0 },
        { tag: 3, x: 0, y: 1, z: 0 },
      ],
      elements: [{ tag: 1, type: 2, physicalTag: 1, entityTag: 1, nodeTags: [1, 2, 3] }],
    };
    const gltf = gmshToGltf2(gmsh);
    assert.equal(gltf.asset.version, "2.0");
    assert.equal(gltf.accessors[1]!.count, 3);
    assert.ok(gltf.buffers[0]!.uri.startsWith("data:application/octet-stream;base64,"));
  });
});
