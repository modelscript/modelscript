// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  createUsdzArchive,
  extractUsdCadComponents,
  extractUsdzArchive,
  isCrateBuffer,
  isUsdzBuffer,
  parseUsd,
  parseUsdcHeader,
  readUsdcCrate,
  resolveUsdComposition,
} from "../src/index.js";

// ── Binary Crate Test Builder ────────────────────────────────────────────────

const enum CrateValType {
  Int = 3,
  Double = 9,
  Token = 11,
  Vec3f = 24,
  Specifier = 42,
}

function buildTestUsdcBuffer(options?: { compressedTokens?: boolean }): Uint8Array {
  const encoder = new TextEncoder();
  const tokens = [
    "", // 0: empty / root
    "World", // 1
    "Box", // 2
    "Triangle", // 3
    "specifier", // 4
    "typeName", // 5
    "Xform", // 6
    "Cube", // 7
    "Mesh", // 8
    "size", // 9
    "points", // 10
    "faceVertexCounts", // 11
    "faceVertexIndices", // 12
    "default", // 13
    "upAxis", // 14
    "Y", // 15
    "defaultPrim", // 16
  ];

  // Build null-terminated token payload
  const tokParts = tokens.map((t) => encoder.encode(`${t}\0`));
  const tokTotalLen = tokParts.reduce((s, p) => s + p.length, 0);
  const tokRaw = new Uint8Array(tokTotalLen);
  let tp = 0;
  for (const p of tokParts) {
    tokRaw.set(p, tp);
    tp += p.length;
  }

  // Out-of-line data area starts right after 88-byte bootstrap
  const dataChunks: Uint8Array[] = [];
  let dataCursor = 88;

  const allocData = (bytes: Uint8Array): number => {
    const off = dataCursor;
    dataChunks.push(bytes);
    dataCursor += bytes.length;
    return off;
  };

  // Out-of-line double size = 3.0
  const sizeBuf = new Uint8Array(8);
  new DataView(sizeBuf.buffer).setFloat64(0, 3.0, true);
  const sizeOffset = allocData(sizeBuf);

  // Out-of-line Vec3f[3] points
  const ptsBuf = new Uint8Array(8 + 3 * 12);
  const ptsView = new DataView(ptsBuf.buffer);
  ptsView.setBigUint64(0, 3n, true);
  const ptsData = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
  ];
  for (let i = 0; i < 3; i++) {
    ptsView.setFloat32(8 + i * 12, ptsData[i]![0]!, true);
    ptsView.setFloat32(8 + i * 12 + 4, ptsData[i]![1]!, true);
    ptsView.setFloat32(8 + i * 12 + 8, ptsData[i]![2]!, true);
  }
  const ptsOffset = allocData(ptsBuf);

  // Out-of-line Int[1] faceVertexCounts = [3]
  const countsBuf = new Uint8Array(8 + 4);
  const countsView = new DataView(countsBuf.buffer);
  countsView.setBigUint64(0, 1n, true);
  countsView.setInt32(8, 3, true);
  const countsOffset = allocData(countsBuf);

  // Out-of-line Int[3] faceVertexIndices = [0, 1, 2]
  const idxBuf = new Uint8Array(8 + 3 * 4);
  const idxView = new DataView(idxBuf.buffer);
  idxView.setBigUint64(0, 3n, true);
  idxView.setInt32(8, 0, true);
  idxView.setInt32(12, 1, true);
  idxView.setInt32(16, 2, true);
  const idxOffset = allocData(idxBuf);

  const makeRep = (typeId: number, opts: { inlined?: boolean; array?: boolean; payload: number }): bigint => {
    let rep = BigInt(opts.payload) & 0xffffffffffffn;
    rep |= BigInt(typeId & 0xff) << 48n;
    if (opts.inlined) rep |= 1n << 62n;
    if (opts.array) rep |= 1n << 63n;
    return rep;
  };

  // Fields
  const fieldDefs: Array<{ tok: number; rep: bigint }> = [
    // 0, 1: PseudoRoot metadata
    { tok: 14, rep: makeRep(CrateValType.Token, { inlined: true, payload: 15 }) }, // upAxis = "Y"
    { tok: 16, rep: makeRep(CrateValType.Token, { inlined: true, payload: 1 }) }, // defaultPrim = "World"
    // 2, 3: World Prim
    { tok: 4, rep: makeRep(CrateValType.Specifier, { inlined: true, payload: 0 }) }, // def
    { tok: 5, rep: makeRep(CrateValType.Token, { inlined: true, payload: 6 }) }, // Xform
    // 4, 5: Box Prim
    { tok: 4, rep: makeRep(CrateValType.Specifier, { inlined: true, payload: 0 }) }, // def
    { tok: 5, rep: makeRep(CrateValType.Token, { inlined: true, payload: 7 }) }, // Cube
    // 6: Box.size
    { tok: 13, rep: makeRep(CrateValType.Double, { payload: sizeOffset }) }, // default = 3.0
    // 7, 8: Triangle Prim
    { tok: 4, rep: makeRep(CrateValType.Specifier, { inlined: true, payload: 0 }) }, // def
    { tok: 5, rep: makeRep(CrateValType.Token, { inlined: true, payload: 8 }) }, // Mesh
    // 9: Triangle.points
    { tok: 13, rep: makeRep(CrateValType.Vec3f, { array: true, payload: ptsOffset }) },
    // 10: Triangle.faceVertexCounts
    { tok: 13, rep: makeRep(CrateValType.Int, { array: true, payload: countsOffset }) },
    // 11: Triangle.faceVertexIndices
    { tok: 13, rep: makeRep(CrateValType.Int, { array: true, payload: idxOffset }) },
  ];

  // Fieldsets (-1 terminated)
  const fieldsetInts = [
    0,
    1,
    -1, // 0: PseudoRoot
    2,
    3,
    -1, // 3: World
    4,
    5,
    -1, // 6: Box
    6,
    -1, // 9: Box.size
    7,
    8,
    -1, // 11: Triangle
    9,
    -1, // 14: Triangle.points
    10,
    -1, // 16: Triangle.faceVertexCounts
    11,
    -1, // 18: Triangle.faceVertexIndices
  ];

  // Path tree (DFS pre-order):
  // 0: / (tok=0, jump=-1 -> child World)
  // 1: /World (tok=1, jump=-1 -> child Box)
  // 2: /World/Box (tok=2, jump=2 -> child Box.size at 3, sibling Triangle at 4)
  // 3: /World/Box.size (tok=-9, jump=0)
  // 4: /World/Triangle (tok=3, jump=-1 -> child points at 5)
  // 5: /World/Triangle.points (tok=-10, jump=-2 -> sibling faceVertexCounts at 6)
  // 6: /World/Triangle.faceVertexCounts (tok=-11, jump=-2 -> sibling faceVertexIndices at 7)
  // 7: /World/Triangle.faceVertexIndices (tok=-12, jump=0)
  const pathNodes = [
    { pathIndex: 0, elemTok: 0, jump: -1 },
    { pathIndex: 1, elemTok: 1, jump: -1 },
    { pathIndex: 2, elemTok: 2, jump: 2 },
    { pathIndex: 3, elemTok: -9, jump: 0 },
    { pathIndex: 4, elemTok: 3, jump: -1 },
    { pathIndex: 5, elemTok: -10, jump: -2 },
    { pathIndex: 6, elemTok: -11, jump: -2 },
    { pathIndex: 7, elemTok: -12, jump: 0 },
  ];

  const specs = [
    { pathIndex: 0, fieldsetIndex: 0, specType: 7 }, // PseudoRoot
    { pathIndex: 1, fieldsetIndex: 3, specType: 6 }, // Prim /World
    { pathIndex: 2, fieldsetIndex: 6, specType: 6 }, // Prim /World/Box
    { pathIndex: 3, fieldsetIndex: 9, specType: 1 }, // Attribute /World/Box.size
    { pathIndex: 4, fieldsetIndex: 11, specType: 6 }, // Prim /World/Triangle
    { pathIndex: 5, fieldsetIndex: 14, specType: 1 }, // Attribute /World/Triangle.points
    { pathIndex: 6, fieldsetIndex: 16, specType: 1 }, // Attribute /World/Triangle.faceVertexCounts
    { pathIndex: 7, fieldsetIndex: 18, specType: 1 }, // Attribute /World/Triangle.faceVertexIndices
  ];

  // Build section buffers
  let tokensSection: Uint8Array;
  if (options?.compressedTokens) {
    // 0.8.0 compressed token header with opaque compressed payload to test graceful fallback
    const fakeCompressed = new Uint8Array([0x00, 0xff, 0xff, 0xff]);
    tokensSection = new Uint8Array(24 + fakeCompressed.length);
    const tv = new DataView(tokensSection.buffer);
    tv.setBigUint64(0, BigInt(tokens.length), true);
    tv.setBigUint64(8, BigInt(tokRaw.length), true);
    tv.setBigUint64(16, BigInt(fakeCompressed.length), true);
    tokensSection.set(fakeCompressed, 24);
  } else {
    tokensSection = new Uint8Array(8 + tokRaw.length);
    new DataView(tokensSection.buffer).setBigUint64(0, BigInt(tokens.length), true);
    tokensSection.set(tokRaw, 8);
  }

  const stringsSection = new Uint8Array(8);
  new DataView(stringsSection.buffer).setBigUint64(0, 0n, true);

  const fieldsSection = new Uint8Array(8 + fieldDefs.length * 12);
  const fv = new DataView(fieldsSection.buffer);
  fv.setBigUint64(0, BigInt(fieldDefs.length), true);
  for (let i = 0; i < fieldDefs.length; i++) {
    fv.setUint32(8 + i * 12, fieldDefs[i]!.tok, true);
    fv.setBigUint64(8 + i * 12 + 4, fieldDefs[i]!.rep, true);
  }

  const fieldsetsSection = new Uint8Array(8 + fieldsetInts.length * 4);
  const fsv = new DataView(fieldsetsSection.buffer);
  fsv.setBigUint64(0, BigInt(fieldsetInts.length), true);
  for (let i = 0; i < fieldsetInts.length; i++) {
    fsv.setInt32(8 + i * 4, fieldsetInts[i]!, true);
  }

  const pathsSection = new Uint8Array(8 + pathNodes.length * 12);
  const pv = new DataView(pathsSection.buffer);
  pv.setBigUint64(0, BigInt(pathNodes.length), true);
  for (let i = 0; i < pathNodes.length; i++) {
    pv.setUint32(8 + i * 12, pathNodes[i]!.pathIndex, true);
    pv.setInt32(8 + i * 12 + 4, pathNodes[i]!.elemTok, true);
    pv.setInt32(8 + i * 12 + 8, pathNodes[i]!.jump, true);
  }

  const specsSection = new Uint8Array(8 + specs.length * 12);
  const sv = new DataView(specsSection.buffer);
  sv.setBigUint64(0, BigInt(specs.length), true);
  for (let i = 0; i < specs.length; i++) {
    sv.setUint32(8 + i * 12, specs[i]!.pathIndex, true);
    sv.setUint32(8 + i * 12 + 4, specs[i]!.fieldsetIndex, true);
    sv.setUint32(8 + i * 12 + 8, specs[i]!.specType, true);
  }

  const sections: Array<{ name: string; bytes: Uint8Array }> = [
    { name: "TOKENS", bytes: tokensSection },
    { name: "STRINGS", bytes: stringsSection },
    { name: "FIELDS", bytes: fieldsSection },
    { name: "FIELDSETS", bytes: fieldsetsSection },
    { name: "PATHS", bytes: pathsSection },
    { name: "SPECS", bytes: specsSection },
  ];

  const sectionRecords: Array<{ name: string; start: number; size: number; bytes: Uint8Array }> = [];
  let cursor = dataCursor;
  for (const s of sections) {
    sectionRecords.push({ name: s.name, start: cursor, size: s.bytes.length, bytes: s.bytes });
    cursor += s.bytes.length;
  }

  const tocOffset = cursor;
  const tocSize = 8 + sectionRecords.length * 32;
  const totalSize = tocOffset + tocSize;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // Bootstrap header (88 bytes)
  out.set(encoder.encode("PXR-USDC"), 0);
  out[8] = 0;
  out[9] = options?.compressedTokens ? 8 : 3;
  out[10] = 0;
  view.setBigUint64(16, BigInt(tocOffset), true);

  let wp = 88;
  for (const chunk of dataChunks) {
    out.set(chunk, wp);
    wp += chunk.length;
  }
  for (const rec of sectionRecords) {
    out.set(rec.bytes, rec.start);
  }

  // TOC
  view.setBigUint64(tocOffset, BigInt(sectionRecords.length), true);
  let tocPos = tocOffset + 8;
  for (const rec of sectionRecords) {
    out.set(encoder.encode(rec.name), tocPos);
    view.setBigUint64(tocPos + 16, BigInt(rec.start), true);
    view.setBigUint64(tocPos + 24, BigInt(rec.size), true);
    tocPos += 32;
  }

  return out;
}

// ── Tests ────────────────────────────────────────────────────────────────────

test("USDZ archive round-trip: extractUsdzArchive, parseUsd(Uint8Array), and extractUsdCadComponents(usdz)", () => {
  const rootUsda = `#usda 1.0
(
    defaultPrim = "PackageRoot"
    upAxis = "Y"
    subLayers = [@./sub_materials.usda@]
)

def Xform "PackageRoot" {
    def Cube "CrateBox" {
        double size = 2.0
        rel material:binding = </PackageRoot/Looks/WoodMat>
    }
}
`;

  const subUsda = `#usda 1.0
over "PackageRoot" {
    def Scope "Looks" {
        def Material "WoodMat" {
            token outputs:surface.connect = </PackageRoot/Looks/WoodMat/Surface.outputs:surface>
            def Shader "Surface" {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:diffuseColor.connect = </PackageRoot/Looks/WoodMat/AlbedoTex.outputs:rgb>
                float inputs:roughness = 0.65
            }
            def Shader "AlbedoTex" {
                uniform token info:id = "UsdUVTexture"
                asset inputs:file = @./textures/wood_albedo.png@
            }
        }
    }
}
`;

  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const usdzBuffer = createUsdzArchive({
    "scene.usda": rootUsda,
    "sub_materials.usda": subUsda,
    "textures/wood_albedo.png": fakePng,
  });

  assert.equal(isUsdzBuffer(usdzBuffer), true);

  const archive = extractUsdzArchive(usdzBuffer);
  assert.equal(archive.rootLayerName, "scene.usda");
  assert.equal(archive.rootLayerFormat, "usda");
  assert.equal(archive.entries.size, 3);
  assert.deepEqual(archive.assets.get("textures/wood_albedo.png"), fakePng);

  const stage = parseUsd(usdzBuffer);
  assert.equal(stage.metadata.defaultPrim, "PackageRoot");
  assert.ok(stage.prims.has("/PackageRoot/CrateBox"));
  assert.equal(stage.metadata.customLayerData?.["format"], "usdz");
  assert.equal(stage.metadata.customLayerData?.["usdzRootLayer"], "scene.usda");

  const comps = extractUsdCadComponents(usdzBuffer);
  assert.equal(comps.length, 1);
  assert.equal(comps[0]!.name, "/PackageRoot/CrateBox");
  assert.equal(comps[0]!.proceduralMesh.material?.diffuseTexture, "./textures/wood_albedo.png");
  assert.equal(comps[0]!.proceduralMesh.roughness, 0.65);
});

test("PXR-USDC Crate parser: decodes header, tokens, path tree, prims/geometry, and falls back gracefully on compressed tokens", () => {
  const crateBytes = buildTestUsdcBuffer({ compressedTokens: false });
  assert.equal(isCrateBuffer(crateBytes), true);

  const header = parseUsdcHeader(crateBytes);
  assert.equal(header.magic, "PXR-USDC");
  assert.equal(header.versionString, "0.3.0");
  assert.deepEqual(
    header.sections.map((s) => s.name),
    ["TOKENS", "STRINGS", "FIELDS", "FIELDSETS", "PATHS", "SPECS"],
  );

  const crateResult = readUsdcCrate(crateBytes);
  assert.equal(crateResult.compressedTokens, false);
  assert.ok(crateResult.tokens.includes("World"));
  assert.ok(crateResult.paths.includes("/World/Box"));
  assert.ok(crateResult.paths.includes("/World/Triangle"));

  const stage = parseUsd(crateBytes);
  assert.equal(stage.metadata.defaultPrim, "World");
  assert.equal(stage.metadata.upAxis, "Y");
  assert.equal(stage.prims.get("/World/Box")?.typeName, "Cube");
  assert.equal(stage.prims.get("/World/Box")?.attributes.get("size")?.value, 3.0);
  assert.equal(stage.prims.get("/World/Triangle")?.typeName, "Mesh");

  const comps = extractUsdCadComponents(crateBytes);
  assert.equal(comps.length, 2);
  const boxComp = comps.find((c) => c.name === "/World/Box");
  const triComp = comps.find((c) => c.name === "/World/Triangle");
  assert.ok(boxComp && triComp);
  assert.equal(triComp.proceduralMesh.indices.length, 3);
  const maxBoxX = Math.max(...boxComp.proceduralMesh.vertices.filter((_, idx) => idx % 3 === 0));
  assert.ok(Math.abs(maxBoxX - 1.5) < 1e-6);

  // Compressed tokens fallback
  const compressedCrate = buildTestUsdcBuffer({ compressedTokens: true });
  const fallbackStage = parseUsd(compressedCrate);
  assert.equal(fallbackStage.metadata.customLayerData?.["format"], "usdc");
  assert.equal(fallbackStage.metadata.customLayerData?.["crateVersion"], "0.8.0");
  assert.equal(fallbackStage.metadata.customLayerData?.["compressedTokens"], true);
  assert.deepEqual(fallbackStage.metadata.customLayerData?.["sections"], [
    "TOKENS",
    "STRINGS",
    "FIELDS",
    "FIELDSETS",
    "PATHS",
    "SPECS",
  ]);
});

test("LIVRPS composition: resolves subLayers, external @asset@ references, payload, inherits, and specializes", () => {
  const assets: Record<string, string> = {
    "layers/base_geom.usda": `#usda 1.0
(
    upAxis = "Y"
)
def Xform "Cell" {
    def Cube "BaseBlock" {
        double size = 1.0
    }
}
`,
    "layers/strong_over.usda": `#usda 1.0
over "Cell" {
    over "BaseBlock" {
        double size = 4.0
        color3f[] primvars:displayColor = [(0.1, 0.8, 0.2)]
    }
}
`,
    "assets/rack.usda": `#usda 1.0
(
    defaultPrim = "PalletRack"
)
def Xform "PalletRack" {
    def Scope "Mats" {
        def Material "Steel" {
            def Shader "PBR" {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:diffuseColor = (0.2, 0.3, 0.9)
            }
        }
    }
    def Cube "Post" {
        double size = 2.0
        rel material:binding = </PalletRack/Mats/Steel>
    }
}
`,
    "assets/special_base.usda": `#usda 1.0
(
    defaultPrim = "SpecCube"
)
def Cube "SpecCube" {
    double size = 10.0
    color3f[] primvars:displayColor = [(0.5, 0.5, 0.5)]
}
`,
  };

  const rootUsda = `#usda 1.0
(
    defaultPrim = "Cell"
    upAxis = "Y"
    subLayers = [
        @./layers/strong_over.usda@,
        @./layers/base_geom.usda@
    ]
)

class "_RobotLinkClass" {
    double size = 6.0
    color3f[] primvars:displayColor = [(0.9, 0.4, 0.1)]
}

def Xform "Cell" {
    def Xform "RackA" (
        prepend references = @./assets/rack.usda@
    ) {
        double3 xformOp:translate = (5.0, 0.0, 0.0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }

    def Cube "InheritedLink" (
        inherits = </_RobotLinkClass>
    ) {
        double3 xformOp:translate = (-3.0, 0.0, 0.0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }

    def Cube "LocalOverridesInherited" (
        inherits = </_RobotLinkClass>
        specializes = </_WeakSpecial>
    ) {
        double size = 2.0
    }

    def Xform "InheritBeatsRef" (
        inherits = </_RobotLinkClass>
        references = @./assets/special_base.usda@
    ) {
    }
}

class "_WeakSpecial" {
    double size = 99.0
    color3f[] primvars:displayColor = [(0.0, 0.0, 0.0)]
}
`;

  const resolver = (p: string) => assets[p];
  const rawStage = parseUsd(rootUsda);
  const composed = resolveUsdComposition(rawStage, resolver);

  // Sublayer strong_over beat base_geom on /Cell/BaseBlock
  assert.equal(composed.prims.get("/Cell/BaseBlock")?.attributes.get("size")?.value, 4.0);
  // Reference mounted and rebased material:binding target
  const postPrim = composed.prims.get("/Cell/RackA/Post");
  assert.ok(postPrim);
  assert.equal(postPrim.relationships.get("material:binding")?.targets[0], "/Cell/RackA/Mats/Steel");
  // Inherit applied and local opinion won (L > I)
  assert.equal(composed.prims.get("/Cell/InheritedLink")?.attributes.get("size")?.value, 6.0);
  assert.equal(composed.prims.get("/Cell/LocalOverridesInherited")?.attributes.get("size")?.value, 2.0);
  // Inherit beat Reference (I > R)
  assert.equal(composed.prims.get("/Cell/InheritBeatsRef")?.attributes.get("size")?.value, 6.0);

  const comps = extractUsdCadComponents(rootUsda, { resolveAsset: resolver });
  const rackPost = comps.find((c) => c.name === "/Cell/RackA/Post");
  assert.ok(rackPost);
  assert.deepEqual(rackPost.proceduralMesh.color, [0.2, 0.3, 0.9, 1.0]);
  const avgPostX =
    rackPost.proceduralMesh.vertices.filter((_, i) => i % 3 === 0).reduce((a, b) => a + b, 0) /
    (rackPost.proceduralMesh.vertices.length / 3);
  assert.ok(Math.abs(avgPostX - 5.0) < 1e-6);
});

test("3D geometry fidelity: authored normals, primvars:st UVs, UsdUVTexture diffuseTexture, and SkelRoot traversal", () => {
  const usda = `#usda 1.0
(
    defaultPrim = "Scene"
    upAxis = "Y"
)

def Xform "Scene" {
    def Material "TexturedMat" {
        token outputs:surface.connect = </Scene/TexturedMat/Preview.outputs:surface>
        def Shader "Preview" {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor.connect = </Scene/TexturedMat/DiffuseMap.outputs:rgb>
            float inputs:metallic = 0.25
            float inputs:roughness = 0.4
        }
        def Shader "DiffuseMap" {
            uniform token info:id = "UsdUVTexture"
            asset inputs:file = @./textures/brick_albedo.png@
            float4 inputs:fallback = (0.8, 0.4, 0.2, 1.0)
        }
    }

    def Mesh "TexturedQuad" {
        point3f[] points = [(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (1.0, 1.0, 0.0), (0.0, 1.0, 0.0)]
        int[] faceVertexCounts = [4]
        int[] faceVertexIndices = [0, 1, 2, 3]
        normal3f[] normals = [(0.0, 0.0, 1.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0), (1.0, 0.0, 0.0)] (
            interpolation = "vertex"
        )
        texCoord2f[] primvars:st = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)] (
            interpolation = "vertex"
        )
        rel material:binding = </Scene/TexturedMat>
    }

    def SkelRoot "Character" {
        double3 xformOp:translate = (3.0, 0.0, 0.0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
        rel material:binding = </Scene/TexturedMat>

        def Skeleton "Armature" {
            uniform token[] joints = ["Root"]
        }

        def Mesh "SkinnedBody" (
            prepend apiSchemas = ["SkelBindingAPI"]
        ) {
            rel skel:skeleton = </Scene/Character/Armature>
            point3f[] points = [(-0.5, 0.0, 0.0), (0.5, 0.0, 0.0), (0.0, 1.0, 0.0)]
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            texCoord2f[] primvars:st = [(0.0, 0.0), (1.0, 0.0), (0.5, 1.0)]
        }
    }
}
`;

  const comps = extractUsdCadComponents(usda);
  assert.equal(comps.length, 2);

  const quad = comps.find((c) => c.name === "/Scene/TexturedQuad");
  assert.ok(quad);
  // Check authored vertex normals and UVs were preserved per corner regardless of triangulation ear order
  const expectedCorners = [
    { pos: [0, 0, 0], normal: [0, 0, 1], uv: [0, 0] },
    { pos: [1, 0, 0], normal: [0, 1, 0], uv: [1, 0] },
    { pos: [1, 1, 0], normal: [0, 0, 1], uv: [1, 1] },
    { pos: [0, 1, 0], normal: [1, 0, 0], uv: [0, 1] },
  ];
  assert.ok(quad.proceduralMesh.uvs);
  assert.equal(quad.proceduralMesh.uvs.length, (quad.proceduralMesh.vertices.length / 3) * 2);
  let sawTiltedNormal = false;
  for (let vi = 0; vi < quad.proceduralMesh.vertices.length / 3; vi++) {
    const vx = quad.proceduralMesh.vertices[vi * 3]!;
    const vy = quad.proceduralMesh.vertices[vi * 3 + 1]!;
    const vz = quad.proceduralMesh.vertices[vi * 3 + 2]!;
    const match = expectedCorners.find(
      (c) => Math.abs(c.pos[0]! - vx) < 1e-6 && Math.abs(c.pos[1]! - vy) < 1e-6 && Math.abs(c.pos[2]! - vz) < 1e-6,
    );
    assert.ok(match, `Unexpected vertex (${vx}, ${vy}, ${vz})`);
    const nx = quad.proceduralMesh.normals[vi * 3]!;
    const ny = quad.proceduralMesh.normals[vi * 3 + 1]!;
    const nz = quad.proceduralMesh.normals[vi * 3 + 2]!;
    assert.ok(
      Math.abs(nx - match.normal[0]!) < 1e-6 &&
        Math.abs(ny - match.normal[1]!) < 1e-6 &&
        Math.abs(nz - match.normal[2]!) < 1e-6,
      `Normal mismatch for vertex (${vx}, ${vy}, ${vz}): got (${nx}, ${ny}, ${nz})`,
    );
    if (Math.abs(ny - 1.0) < 1e-6) sawTiltedNormal = true;
    const u = quad.proceduralMesh.uvs[vi * 2]!;
    const v = quad.proceduralMesh.uvs[vi * 2 + 1]!;
    assert.ok(Math.abs(u - match.uv[0]!) < 1e-6 && Math.abs(v - match.uv[1]!) < 1e-6);
  }
  assert.ok(sawTiltedNormal, "Expected authored tilted normal [0, 1, 0] to be preserved");

  // Check UsdUVTexture inputs:file extracted into UsdPbrMaterial.diffuseTexture
  assert.equal(quad.proceduralMesh.material?.diffuseTexture, "./textures/brick_albedo.png");
  assert.deepEqual(quad.proceduralMesh.material?.diffuseColor, [0.8, 0.4, 0.2]);

  // Check SkelRoot traversal emitted SkinnedBody (and skipped Skeleton) with inherited transform & material
  const skinned = comps.find((c) => c.name === "/Scene/Character/SkinnedBody");
  assert.ok(skinned);
  assert.equal(skinned.proceduralMesh.material?.diffuseTexture, "./textures/brick_albedo.png");
  const avgSkinnedX =
    skinned.proceduralMesh.vertices.filter((_, i) => i % 3 === 0).reduce((a, b) => a + b, 0) /
    (skinned.proceduralMesh.vertices.length / 3);
  assert.ok(Math.abs(avgSkinnedX - 3.0) < 1e-6);
});
