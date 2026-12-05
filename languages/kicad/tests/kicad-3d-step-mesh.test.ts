// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildPcb3dScene } from "@modelscript/eda/ecad";
import { parseStepAsWrlShapes, resolveModelAssetText } from "@modelscript/eda/ecad/vrml-loader";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { kicadBoardToPcbLayout, loadKiCadBoardModelAssets } from "../src/cad-bridge.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const tempDirs: string[] = [];

function makeWorkspaceTempDir(): string {
  const dir = fs.mkdtempSync(path.join(__dirname, ".tmp-step-mesh-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Closed rectangular prism [0..4] x [-1..1] x [0..2] mm with multi-line entities,
 * ORIENTED_EDGE .T./.F., ADVANCED_FACE .T./.F., PLANE normals, and COLOUR_RGB.
 */
const STEP_BOX_SOLID = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Box solid'),'2;1');
FILE_NAME('box.step','2026-01-01T00:00:00',(''),(''),'','','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
/* 8 corner points */
#10 = CARTESIAN_POINT('', (0.0, -1.0, 0.0));
#11 = CARTESIAN_POINT('', (4.0, -1.0, 0.0));
#12 = CARTESIAN_POINT('', (4.0, 1.0, 0.0));
#13 = CARTESIAN_POINT('', (0.0, 1.0, 0.0));
#14 = CARTESIAN_POINT('', (0.0, -1.0, 2.0));
#15 = CARTESIAN_POINT('', (4.0, -1.0, 2.0));
#16 = CARTESIAN_POINT('', (4.0, 1.0, 2.0));
#17 = CARTESIAN_POINT('', (0.0, 1.0, 2.0));

#20 = VERTEX_POINT('', #10);
#21 = VERTEX_POINT('', #11);
#22 = VERTEX_POINT('', #12);
#23 = VERTEX_POINT('', #13);
#24 = VERTEX_POINT('', #14);
#25 = VERTEX_POINT('', #15);
#26 = VERTEX_POINT('', #16);
#27 = VERTEX_POINT('', #17);

/* 12 edge curves */
#30 = EDGE_CURVE('', #20, #21, #99, .T.);
#31 = EDGE_CURVE('', #21, #22, #99, .T.);
#32 = EDGE_CURVE('', #22, #23, #99, .T.);
#33 = EDGE_CURVE('', #23, #20, #99, .T.);
#34 = EDGE_CURVE('', #24, #25, #99, .T.);
#35 = EDGE_CURVE('', #25, #26, #99, .T.);
#36 = EDGE_CURVE('', #26, #27, #99, .T.);
#37 = EDGE_CURVE('', #27, #24, #99, .T.);
#38 = EDGE_CURVE('', #20, #24, #99, .T.);
#39 = EDGE_CURVE('', #21, #25, #99, .T.);
#40 = EDGE_CURVE('', #22, #26, #99, .T.);
#41 = EDGE_CURVE('', #23, #27, #99, .T.);

/* Plane normals */
#50 = DIRECTION('', (0.0, 0.0, 1.0));
#51 = DIRECTION('', (0.0, -1.0, 0.0));
#52 = DIRECTION('', (1.0, 0.0, 0.0));
#53 = DIRECTION('', (0.0, 1.0, 0.0));
#54 = DIRECTION('', (-1.0, 0.0, 0.0));

#60 = AXIS2_PLACEMENT_3D('', #14, #50, $);
#61 = AXIS2_PLACEMENT_3D('', #10, #50, $);
#62 = AXIS2_PLACEMENT_3D('', #10, #51, $);
#63 = AXIS2_PLACEMENT_3D('', #11, #52, $);
#64 = AXIS2_PLACEMENT_3D('', #12, #53, $);
#65 = AXIS2_PLACEMENT_3D('', #13, #54, $);

#70 = PLANE('', #60);
#71 = PLANE('', #61);
#72 = PLANE('', #62);
#73 = PLANE('', #63);
#74 = PLANE('', #64);
#75 = PLANE('', #65);

/* Top face (+Z, .T.) */
#100 = ORIENTED_EDGE('', *, *, #34, .T.);
#101 = ORIENTED_EDGE('', *, *, #35, .T.);
#102 = ORIENTED_EDGE('', *, *, #36, .T.);
#103 = ORIENTED_EDGE('', *, *, #37, .T.);
#104 = EDGE_LOOP('', (#100, #101, #102, #103));
#105 = FACE_OUTER_BOUND('', #104, .T.);
#106 = ADVANCED_FACE('', (#105), #70, .T.);

/* Bottom face (-Z via .F. on +Z plane) */
#110 = ORIENTED_EDGE('', *, *, #33, .F.);
#111 = ORIENTED_EDGE('', *, *, #32, .F.);
#112 = ORIENTED_EDGE('', *, *, #31, .F.);
#113 = ORIENTED_EDGE('', *, *, #30, .F.);
#114 = EDGE_LOOP('', (#110, #111, #112, #113));
#115 = FACE_OUTER_BOUND('', #114, .T.);
#116 = ADVANCED_FACE('', (#115), #71, .F.);

/* Front face (-Y) */
#120 = ORIENTED_EDGE('', *, *, #30, .T.);
#121 = ORIENTED_EDGE('', *, *, #39, .T.);
#122 = ORIENTED_EDGE('', *, *, #34, .F.);
#123 = ORIENTED_EDGE('', *, *, #38, .F.);
#124 = EDGE_LOOP('', (
  #120,
  #121,
  #122,
  #123
));
#125 = FACE_OUTER_BOUND('', #124, .T.);
#126 = ADVANCED_FACE('', (#125), #72, .T.);

/* Right face (+X) */
#130 = ORIENTED_EDGE('', *, *, #31, .T.);
#131 = ORIENTED_EDGE('', *, *, #40, .T.);
#132 = ORIENTED_EDGE('', *, *, #35, .F.);
#133 = ORIENTED_EDGE('', *, *, #39, .F.);
#134 = EDGE_LOOP('', (#130, #131, #132, #133));
#135 = FACE_OUTER_BOUND('', #134, .T.);
#136 = ADVANCED_FACE('', (#135), #73, .T.);

/* Back face (+Y) */
#140 = ORIENTED_EDGE('', *, *, #32, .T.);
#141 = ORIENTED_EDGE('', *, *, #41, .T.);
#142 = ORIENTED_EDGE('', *, *, #36, .F.);
#143 = ORIENTED_EDGE('', *, *, #40, .F.);
#144 = EDGE_LOOP('', (#140, #141, #142, #143));
#145 = FACE_OUTER_BOUND('', #144, .T.);
#146 = ADVANCED_FACE('', (#145), #74, .T.);

/* Left face (-X) */
#150 = ORIENTED_EDGE('', *, *, #33, .T.);
#151 = ORIENTED_EDGE('', *, *, #38, .T.);
#152 = ORIENTED_EDGE('', *, *, #37, .F.);
#153 = ORIENTED_EDGE('', *, *, #41, .F.);
#154 = EDGE_LOOP('', (#150, #151, #152, #153));
#155 = FACE_OUTER_BOUND('', #154, .T.);
#156 = ADVANCED_FACE('', (#155), #75, .T.);

#200 = COLOUR_RGB('', 0.15, 0.25, 0.35);
ENDSEC;
END-ISO-10303-21;
`;

const STEP_POINT_CLOUD_ONLY = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('NURBS/Point fallback'),'2;1');
ENDSEC;
DATA;
#1 = CARTESIAN_POINT('', (-2.0, -1.5, 0.0));
#2 = CARTESIAN_POINT('', (2.0, 1.5, 3.0));
#3 = CARTESIAN_POINT('', (0.0, 0.0, 1.5));
ENDSEC;
END-ISO-10303-21;
`;

describe("@modelscript/kicad — STEP 3D Mesh Loader & Bridge", () => {
  it("triangulates planar ADVANCED_FACE solid into KiCad local space with COLOUR_RGB", () => {
    const shapes = parseStepAsWrlShapes(STEP_BOX_SOLID);
    assert.strictEqual(shapes.length, 1);
    const shape = shapes[0]!;

    // 6 quad faces -> 12 triangles -> 36 vertices & indices
    assert.strictEqual(shape.indices.length, 36);
    assert.strictEqual(shape.verticesMm.length, 36 * 3);
    assert.strictEqual(shape.normals.length, 36 * 3);

    assert.ok(Math.abs(shape.diffuseColor[0] - 0.15) < 1e-6);
    assert.ok(Math.abs(shape.diffuseColor[1] - 0.25) < 1e-6);
    assert.ok(Math.abs(shape.diffuseColor[2] - 0.35) < 1e-6);

    let minX = Infinity;
    let maxX = -Infinity;
    let minYDown = Infinity;
    let maxYDown = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < shape.verticesMm.length; i += 3) {
      const x = shape.verticesMm[i]!;
      const yDown = shape.verticesMm[i + 1]!;
      const z = shape.verticesMm[i + 2]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (yDown < minYDown) minYDown = yDown;
      if (yDown > maxYDown) maxYDown = yDown;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;

      const nx = shape.normals[i]!;
      const ny = shape.normals[i + 1]!;
      const nz = shape.normals[i + 2]!;
      assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 1e-5, "Normal must be unit length");
    }

    assert.ok(Math.abs(minX - 0) < 1e-6 && Math.abs(maxX - 4) < 1e-6);
    assert.ok(Math.abs(minYDown - -1) < 1e-6 && Math.abs(maxYDown - 1) < 1e-6);
    assert.ok(Math.abs(minZ - 0) < 1e-6 && Math.abs(maxZ - 2) < 1e-6);
  });

  it("falls back to a closed 12-triangle bounding box when no planar ADVANCED_FACE loops exist", () => {
    const shapes = parseStepAsWrlShapes(STEP_POINT_CLOUD_ONLY);
    assert.strictEqual(shapes.length, 1);
    const shape = shapes[0]!;
    assert.strictEqual(shape.indices.length, 36);
    assert.strictEqual(shape.verticesMm.length, 36 * 3);
    assert.deepStrictEqual(shape.diffuseColor, [0.22, 0.24, 0.28]);

    let minX = Infinity;
    let maxX = -Infinity;
    let minYDown = Infinity;
    let maxYDown = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < shape.verticesMm.length; i += 3) {
      const x = shape.verticesMm[i]!;
      const yDown = shape.verticesMm[i + 1]!;
      const z = shape.verticesMm[i + 2]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (yDown < minYDown) minYDown = yDown;
      if (yDown > maxYDown) maxYDown = yDown;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }

    assert.ok(Math.abs(minX - -2) < 1e-6 && Math.abs(maxX - 2) < 1e-6);
    assert.ok(Math.abs(minYDown - -1.5) < 1e-6 && Math.abs(maxYDown - 1.5) < 1e-6);
    assert.ok(Math.abs(minZ - 0) < 1e-6 && Math.abs(maxZ - 3) < 1e-6);
  });

  it("resolves .step and .stp paths in resolveModelAssetText", () => {
    const assets = {
      "models/Part.STEP": STEP_BOX_SOLID,
      "/abs/Connector.stp": STEP_POINT_CLOUD_ONLY,
    };
    const r1 = resolveModelAssetText("${KICAD8_3DMODEL_DIR}/Package/Part.STEP", assets);
    assert.ok(r1 !== null);
    assert.strictEqual(r1.ext, "step");
    assert.strictEqual(r1.text, STEP_BOX_SOLID);

    const r2 = resolveModelAssetText("/abs/Connector.stp", assets);
    assert.ok(r2 !== null);
    assert.strictEqual(r2.ext, "step");
    assert.strictEqual(r2.text, STEP_POINT_CLOUD_ONLY);
  });

  it("loads board STEP model assets and renders external STEP triangles in buildPcb3dScene", () => {
    const tmpDir = makeWorkspaceTempDir();
    const modelsDir = path.join(tmpDir, "models");
    fs.mkdirSync(modelsDir, { recursive: true });
    const stepFile = path.join(modelsDir, "CustomChip.step");
    fs.writeFileSync(stepFile, STEP_BOX_SOLID, "utf8");

    const kicadPcb = `(kicad_pcb (version 20240108) (generator "pcbnew")
      (general (thickness 1.6))
      (layers
        (0 "F.Cu" signal)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (net 0 "")
      (net 1 "VCC")
      (gr_rect (start 90 90) (end 110 110) (layer "Edge.Cuts") (width 0.1))
      (footprint "Custom:Chip_4x2" (layer "F.Cu") (at 100 100)
        (property "Reference" "U1")
        (property "Value" "CUSTOM_CHIP")
        (pad "1" smd rect (at -1.5 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "VCC"))
        (pad "2" smd rect (at 1.5 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "VCC"))
        (model "\${KIPRJMOD}/models/CustomChip.step"
          (offset (xyz 0 0 0))
          (scale (xyz 1 1 1))
          (rotate (xyz 0 0 0))
        )
      )
    )`;

    const board = parseKiCadBoard(kicadPcb);
    const modelAssets = loadKiCadBoardModelAssets(board, { KIPRJMOD: tmpDir });

    const rawKey = "${KIPRJMOD}/models/CustomChip.step";
    assert.strictEqual(modelAssets[rawKey], STEP_BOX_SOLID);
    assert.strictEqual(modelAssets[stepFile], STEP_BOX_SOLID);

    const layout = kicadBoardToPcbLayout(board, { modelVars: { KIPRJMOD: tmpDir } });
    const scene = buildPcb3dScene(layout, { modelAssets });

    const externalComps = scene.components.filter((c) => c.name.startsWith("External_CAD_Model_"));
    assert.strictEqual(externalComps.length, 1);
    const extMesh = externalComps[0]!.proceduralMesh;
    assert.strictEqual(extMesh.indices.length, 36);
    assert.strictEqual(extMesh.vertices.length, 36 * 3);
    assert.strictEqual(extMesh.normals.length, 36 * 3);

    // Also verify raw unexpanded model path in layout resolves against modelAssets
    const layoutRaw = kicadBoardToPcbLayout(board);
    const sceneRaw = buildPcb3dScene(layoutRaw, { modelAssets });
    const externalCompsRaw = sceneRaw.components.filter((c) => c.name.startsWith("External_CAD_Model_"));
    assert.strictEqual(externalCompsRaw.length, 1);
    assert.strictEqual(externalCompsRaw[0]!.proceduralMesh.indices.length, 36);
  });
});
