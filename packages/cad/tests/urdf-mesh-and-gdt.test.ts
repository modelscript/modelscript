// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractStepGdtOverlay, parseColladaMesh, parseObjMesh } from "../src/index.js";

describe("CAD URDF Mesh Loaders (OBJ / COLLADA) & STEP AP242 B-Rep GD&T Anchors", () => {
  it("parseObjMesh resolves negative relative OBJ indices and computes true per-triangle cross-product normals when vn is absent", () => {
    // YZ-plane triangle at x=5 -> CCW normal is (+1, 0, 0), NOT hardcoded (0, 0, 1)
    const obj = `
# Simple YZ-plane quad using negative relative indices and no vn
v 5 0 0
v 5 2 0
v 5 2 3
v 5 0 3
f -4 -3 -2 -1
`;
    const mesh = parseObjMesh(obj);
    assert.strictEqual(mesh.indices.length, 6, "Quad should triangulate into 2 triangles (6 indices)");
    assert.strictEqual(mesh.vertices.length, 18);
    assert.strictEqual(mesh.normals.length, 18);

    // Every vertex should have X == 5 and computed normal (1, 0, 0)
    for (let i = 0; i < 6; i++) {
      assert.strictEqual(mesh.vertices[i * 3], 5);
      assert.ok(Math.abs(mesh.normals[i * 3]! - 1) < 1e-6, `Expected nx=1, got ${mesh.normals[i * 3]}`);
      assert.ok(Math.abs(mesh.normals[i * 3 + 1]!) < 1e-6, `Expected ny=0, got ${mesh.normals[i * 3 + 1]}`);
      assert.ok(Math.abs(mesh.normals[i * 3 + 2]!) < 1e-6, `Expected nz=0, got ${mesh.normals[i * 3 + 2]}`);
    }
  });

  it("parseObjMesh supports explicit negative vn indices alongside negative v indices", () => {
    const obj = `
v 0 0 0
v 1 0 0
v 0 1 0
vn 0 -1 0
f -3//-1 -2//-1 -1//-1
`;
    const mesh = parseObjMesh(obj);
    assert.strictEqual(mesh.indices.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(mesh.normals[i * 3], 0);
      assert.strictEqual(mesh.normals[i * 3 + 1], -1);
      assert.strictEqual(mesh.normals[i * 3 + 2], 0);
    }
  });

  it("parseColladaMesh parses <triangles> with explicit POSITION and NORMAL sources into indexed buffers", () => {
    const dae = `<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
  <library_geometries>
    <geometry id="tri-geom">
      <mesh>
        <source id="tri-pos">
          <float_array id="tri-pos-array" count="12">0 0 0 2 0 0 2 2 0 0 2 0</float_array>
          <technique_common>
            <accessor source="#tri-pos-array" count="4" stride="3">
              <param name="X" type="float"/>
              <param name="Y" type="float"/>
              <param name="Z" type="float"/>
            </accessor>
          </technique_common>
        </source>
        <source id="tri-norm">
          <float_array id="tri-norm-array" count="3">0 0 1</float_array>
          <technique_common>
            <accessor source="#tri-norm-array" count="1" stride="3">
              <param name="X" type="float"/>
              <param name="Y" type="float"/>
              <param name="Z" type="float"/>
            </accessor>
          </technique_common>
        </source>
        <vertices id="tri-verts">
          <input semantic="POSITION" source="#tri-pos"/>
        </vertices>
        <triangles count="2">
          <input semantic="VERTEX" source="#tri-verts" offset="0"/>
          <input semantic="NORMAL" source="#tri-norm" offset="1"/>
          <p>0 0 1 0 2 0 0 0 2 0 3 0</p>
        </triangles>
      </mesh>
    </geometry>
  </library_geometries>
</COLLADA>`;

    const mesh = parseColladaMesh(dae);
    assert.strictEqual(mesh.indices.length, 6, "Expected 2 triangles (6 indices)");
    assert.strictEqual(mesh.vertices.length, 12, "Expected 4 deduplicated vertices (12 floats)");
    assert.strictEqual(mesh.normals.length, 12);
    assert.deepStrictEqual(Array.from(mesh.indices), [0, 1, 2, 0, 2, 3]);
    assert.strictEqual(mesh.normals[2], 1);
  });

  it("parseColladaMesh parses <polylist> quads and computes cross-product normals when NORMAL is absent", () => {
    // Quad lying on plane y = 4 with CCW vertices producing normal (0, -1, 0)
    const dae = `<?xml version="1.0" encoding="utf-8"?>
<COLLADA version="1.4.1">
  <library_geometries>
    <geometry id="quad-geom">
      <mesh>
        <source id="q-pos">
          <float_array id="q-pos-arr" count="12">0 4 0 3 4 0 3 4 2 0 4 2</float_array>
          <technique_common>
            <accessor source="#q-pos-arr" count="4" stride="3"/>
          </technique_common>
        </source>
        <vertices id="q-verts">
          <input semantic="POSITION" source="#q-pos"/>
        </vertices>
        <polylist count="1">
          <input offset="0" semantic="VERTEX" source="#q-verts"/>
          <vcount>4</vcount>
          <p>0 1 2 3</p>
        </polylist>
      </mesh>
    </geometry>
  </library_geometries>
</COLLADA>`;

    const mesh = parseColladaMesh(dae);
    assert.strictEqual(mesh.indices.length, 6, "Quad polylist should fan-triangulate into 6 indices");
    assert.strictEqual(mesh.vertices.length, 12, "4 unique shared vertices");
    // Edge (3,0,0) x (3,0,2) = (0, -6, 0) -> normalized (0, -1, 0)
    for (let i = 0; i < 4; i++) {
      assert.ok(Math.abs(mesh.normals[i * 3]!) < 1e-6);
      assert.ok(Math.abs(mesh.normals[i * 3 + 1]! - -1) < 1e-6);
      assert.ok(Math.abs(mesh.normals[i * 3 + 2]!) < 1e-6);
    }
  });

  it("extractStepGdtOverlay traces SHAPE_ASPECT -> ADVANCED_FACE -> FACE_OUTER_BOUND -> EDGE_LOOP -> ORIENTED_EDGE -> EDGE_CURVE -> VERTEX_POINT -> CARTESIAN_POINT for exact B-Rep centroid", () => {
    // Rectangular top face at z = 12 with corners (10,20,12), (30,20,12), (30,40,12), (10,40,12)
    // Exact B-Rep face centroid = (20, 30, 12)
    const step = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('B-Rep PMI Test'),'2;1');
FILE_NAME('brep_pmi.step','2026-11-29T00:00:00Z',('A'),('B'),'C','D','');
FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));
ENDSEC;
DATA;
#10=PRODUCT_DEFINITION_SHAPE('','',#9);
#11=SHAPE_REPRESENTATION('MainRep',(#50),#12);
#20=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT($,.MILLI.,.METRE.));
#21=CARTESIAN_POINT('P1',(10.0,20.0,12.0));
#22=CARTESIAN_POINT('P2',(30.0,20.0,12.0));
#23=CARTESIAN_POINT('P3',(30.0,40.0,12.0));
#24=CARTESIAN_POINT('P4',(10.0,40.0,12.0));
#31=VERTEX_POINT('V1',#21);
#32=VERTEX_POINT('V2',#22);
#33=VERTEX_POINT('V3',#23);
#34=VERTEX_POINT('V4',#24);
#41=EDGE_CURVE('E1',#31,#32,#100,.T.);
#42=EDGE_CURVE('E2',#32,#33,#101,.T.);
#43=EDGE_CURVE('E3',#33,#34,#102,.T.);
#44=EDGE_CURVE('E4',#34,#31,#103,.T.);
#45=ORIENTED_EDGE('',*,*,#41,.T.);
#46=ORIENTED_EDGE('',*,*,#42,.T.);
#47=ORIENTED_EDGE('',*,*,#43,.T.);
#48=ORIENTED_EDGE('',*,*,#44,.T.);
#49=EDGE_LOOP('TopLoop',(#45,#46,#47,#48));
#51=FACE_OUTER_BOUND('TopOuter',#49,.T.);
#50=ADVANCED_FACE('TopFace',(#51),#52,.T.);
#60=SHAPE_ASPECT('TopDatumAspect','Top mounting face',#10,.T.);
#61=GEOMETRIC_ITEM_SPECIFIC_USAGE('','',#60,#11,#50);
#70=DATUM_FEATURE('A','Primary Plane A',#60,.T.);
#75=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.02),#20);
#80=FLATNESS_TOLERANCE('Top_Flatness','Top face flatness',#75,#60);
#81=SHAPE_ASPECT('DirectFaceAspect','',#50,.T.);
#82=PARALLELISM_TOLERANCE('Top_Parallelism','Parallel to A',#75,#81,(#70));
ENDSEC;
END-ISO-10303-21;`;

    const overlay = extractStepGdtOverlay(step);
    assert.strictEqual(overlay.datums.length, 1);
    assert.deepStrictEqual(overlay.datums[0]!.anchor, [20, 30, 12]);

    assert.strictEqual(overlay.callouts.length, 2);
    assert.deepStrictEqual(overlay.callouts[0]!.anchor, [20, 30, 12]);
    assert.deepStrictEqual(overlay.callouts[1]!.anchor, [20, 30, 12]);
  });
});
