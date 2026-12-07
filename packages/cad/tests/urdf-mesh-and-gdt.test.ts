// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractObjMtllibNames,
  extractQifGdtOverlay,
  extractStepGdtOverlay,
  formatFeatureControlFrameText,
  parseColladaMesh,
  parseObjMesh,
  parseObjMeshGroups,
} from "../src/index.js";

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

  it("extractQifGdtOverlay extracts QIF 3.0 XML datums, DRFs, Feature Control Frames, and CMM actuals", () => {
    const qifXml = `<?xml version="1.0" encoding="UTF-8"?>
<QIFDocument xmlns="http://qifstandards.org/xsd/qif3" versionQIF="3.0.0" idMax="90">
  <DatumDefinitions n="2">
    <DatumDefinition id="10"><DatumLabel>A</DatumLabel><FeatureNominalId>30</FeatureNominalId></DatumDefinition>
    <DatumDefinition id="11"><DatumLabel>B</DatumLabel><FeatureNominalId>31</FeatureNominalId></DatumDefinition>
  </DatumDefinitions>
  <DatumReferenceFrames n="1">
    <DatumReferenceFrame id="12">
      <Datums n="2">
        <Datum><SimpleDatum id="10"/><MaterialModifier>NONE</MaterialModifier></Datum>
        <Datum><SimpleDatum id="11"/><MaterialModifier>MAXIMUM</MaterialModifier></Datum>
      </Datums>
    </DatumReferenceFrame>
  </DatumReferenceFrames>
  <Features>
    <FeatureNominals n="3">
      <PlaneFeatureNominal id="30">
        <Name>Datum_A_MountingFace</Name>
        <Location>0.0 0.0 18.0</Location>
        <Normal>0.0 0.0 1.0</Normal>
      </PlaneFeatureNominal>
      <CylinderFeatureNominal id="31">
        <Name>Datum_B_PilotBore</Name>
        <Location>0.0 0.0 9.0</Location>
        <Axis>0.0 0.0 1.0</Axis>
      </CylinderFeatureNominal>
      <CylinderFeatureNominal id="32">
        <Name>BoltHole_01_M8</Name>
        <Location>34.0 0.0 9.0</Location>
        <Axis>0.0 0.0 1.0</Axis>
      </CylinderFeatureNominal>
    </FeatureNominals>
  </Features>
  <Characteristics>
    <CharacteristicDefinitions n="3">
      <FlatnessCharacteristicDefinition id="20">
        <Name>Flatness_DatumA</Name>
        <FeatureNominalId>30</FeatureNominalId>
        <ToleranceValue>0.015</ToleranceValue>
      </FlatnessCharacteristicDefinition>
      <CylindricityCharacteristicDefinition id="21">
        <Name>Cylindricity_PilotBore</Name>
        <FeatureNominalId>31</FeatureNominalId>
        <ToleranceValue>0.020</ToleranceValue>
      </CylindricityCharacteristicDefinition>
      <PositionCharacteristicDefinition id="22">
        <Name>TruePosition_BoltCircle</Name>
        <FeatureNominalId>32</FeatureNominalId>
        <ToleranceValue>0.040</ToleranceValue>
        <DatumReferenceFrameId>12</DatumReferenceFrameId>
        <MaterialCondition>MAXIMUM</MaterialCondition>
        <ZoneShape><DiametricalZone/></ZoneShape>
      </PositionCharacteristicDefinition>
    </CharacteristicDefinitions>
  </Characteristics>
  <Results>
    <MeasuredCharacteristics n="6">
      <GeometricCharacteristicActual id="60">
        <CharacteristicNominalId>20</CharacteristicNominalId>
        <PartSerialNumber>SN-001</PartSerialNumber>
        <Value>0.006</Value>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
      <GeometricCharacteristicActual id="61">
        <CharacteristicNominalId>20</CharacteristicNominalId>
        <PartSerialNumber>SN-002</PartSerialNumber>
        <Value>0.008</Value>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
      <GeometricCharacteristicActual id="62">
        <CharacteristicNominalId>21</CharacteristicNominalId>
        <PartSerialNumber>SN-001</PartSerialNumber>
        <Value>0.009</Value>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
      <GeometricCharacteristicActual id="63">
        <CharacteristicNominalId>21</CharacteristicNominalId>
        <PartSerialNumber>SN-002</PartSerialNumber>
        <Value>0.011</Value>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
      <GeometricCharacteristicActual id="64">
        <CharacteristicNominalId>22</CharacteristicNominalId>
        <PartSerialNumber>SN-001</PartSerialNumber>
        <Value>0.018</Value>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
      <GeometricCharacteristicActual id="65">
        <CharacteristicNominalId>22</CharacteristicNominalId>
        <PartSerialNumber>SN-002</PartSerialNumber>
        <Value>0.022</Value>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
    </MeasuredCharacteristics>
  </Results>
</QIFDocument>`;

    const overlay = extractQifGdtOverlay(qifXml);
    assert.strictEqual(overlay.datums.length, 2);
    assert.strictEqual(overlay.datums[0]!.label, "A");
    assert.deepStrictEqual(overlay.datums[0]!.anchor, [0, 0, 18]);
    assert.strictEqual(overlay.datums[1]!.label, "B");
    assert.deepStrictEqual(overlay.datums[1]!.anchor, [0, 0, 9]);

    assert.strictEqual(overlay.callouts.length, 3);
    const flatness = overlay.callouts[0]!;
    assert.strictEqual(flatness.label, "Flatness_DatumA");
    assert.strictEqual(flatness.characteristic, "flatness");
    assert.strictEqual(flatness.measured, 0.008);
    assert.strictEqual(flatness.status, "PASS");
    assert.deepStrictEqual(flatness.anchor, [0, 0, 18]);

    const cyl = overlay.callouts[1]!;
    assert.strictEqual(cyl.label, "Cylindricity_PilotBore");
    assert.strictEqual(cyl.characteristic, "cylindricity");
    assert.strictEqual(cyl.measured, 0.011);
    assert.strictEqual(cyl.status, "PASS");
    assert.deepStrictEqual(cyl.anchor, [0, 0, 9]);

    const pos = overlay.callouts[2]!;
    assert.strictEqual(pos.label, "TruePosition_BoltCircle");
    assert.strictEqual(pos.characteristic, "position");
    assert.strictEqual(pos.diametrical, true);
    assert.strictEqual(pos.materialCondition, "MMC");
    assert.strictEqual(pos.measured, 0.022);
    assert.strictEqual(pos.status, "PASS");
    assert.deepStrictEqual(pos.anchor, [34, 0, 9]);
    assert.deepStrictEqual(pos.datums, [{ label: "A" }, { label: "B", modifier: "MMC" }]);
    assert.strictEqual(formatFeatureControlFrameText(pos), "[⌖ | ⌀0.04 Ⓜ | A | BⓂ]");
  });

  it("parseObjMeshGroups parses single-object OBJ with computed normals", () => {
    const obj = `
o upper_arm
v 0 0 0
v 1 0 0
v 0 1 0
f 1 2 3
`;
    const groups = parseObjMeshGroups(obj, { defaultName: "fallback" });
    assert.strictEqual(groups.length, 1);
    assert.strictEqual(groups[0]!.name, "upper_arm");
    assert.strictEqual(groups[0]!.indices.length, 3);
    assert.strictEqual(groups[0]!.normals[0], 0);
    assert.strictEqual(groups[0]!.normals[1], 0);
    assert.strictEqual(groups[0]!.normals[2], 1);
  });

  it("parseObjMeshGroups splits multi-object OBJ sharing global 1-based vertex indices", () => {
    const obj = `
o part_a
v 0 0 0
v 1 0 0
v 0 1 0
f 1 2 3
o part_b
v 0 0 2
v 1 0 2
v 0 1 2
f 4 5 6
`;
    const groups = parseObjMeshGroups(obj);
    assert.strictEqual(groups.length, 2);
    assert.strictEqual(groups[0]!.name, "part_a");
    assert.strictEqual(groups[0]!.vertices[2], 0);
    assert.strictEqual(groups[1]!.name, "part_b");
    assert.strictEqual(groups[1]!.vertices[2], 2);
  });

  it("parseObjMeshGroups resolves companion MTL diffuse color and alpha", () => {
    const obj = `
mtllib materials.mtl
o link_housing
usemtl anodized_blue
v 0 0 0
v 1 0 0
v 0 1 0
f 1 2 3
`;
    const mtl = `
newmtl anodized_blue
Kd 0.1 0.4 0.9
d 0.8
`;
    assert.deepStrictEqual(extractObjMtllibNames(obj), ["materials.mtl"]);
    const groups = parseObjMeshGroups(obj, { mtlText: mtl });
    assert.strictEqual(groups.length, 1);
    assert.strictEqual(groups[0]!.materialName, "anodized_blue");
    assert.deepStrictEqual(groups[0]!.color, [0.1, 0.4, 0.9, 0.8]);
  });

  it("parseObjMeshGroups returns empty array for empty or MTL-only input", () => {
    assert.deepStrictEqual(parseObjMeshGroups(""), []);
    assert.deepStrictEqual(parseObjMeshGroups("newmtl steel\nKd 0.5 0.5 0.5\n"), []);
  });
});
