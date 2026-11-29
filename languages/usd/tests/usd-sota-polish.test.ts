// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildUsdDiagram,
  computeUsdSemanticTokens,
  extractUsdCadComponents,
  formatUsdDocument,
  getUsdCodeActions,
  getUsdCompletions,
  getUsdDefinition,
  getUsdReferences,
  lintUsdStage,
  lowerUsdToDae,
  parseUsd,
  UsdLspService,
  type LspTextEdit,
} from "../src/index.js";

function applyTextEdits(text: string, edits: LspTextEdit[]): string {
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") lineStarts.push(i + 1);
  }
  const toOffset = (pos: { line: number; character: number }) => (lineStarts[pos.line] ?? text.length) + pos.character;
  const sorted = [...edits]
    .map((e) => ({ start: toOffset(e.range.start), end: toOffset(e.range.end), newText: e.newText }))
    .sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of sorted) {
    out = out.slice(0, e.start) + e.newText + out.slice(e.end);
  }
  return out;
}

const SAMPLE_STAGE = `#usda 1.0
(
    defaultPrim = "World"
    metersPerUnit = 1.0
    upAxis = "Z"
)

def Xform "World"
{
    def Xform "BaseLink" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
    )
    {
        float physics:mass = 12.0
        float3 physics:diagonalInertia = (0.9, 0.6, 0.3)
    }

    def Xform "ArmLink" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
    )
    {
        float physics:mass = 4.0
        float3 physics:diagonalInertia = (0.5, 0.25, 0.1)
    }

    def PhysicsRevoluteJoint "ShoulderJoint"
    {
        rel physics:body0 = </World/BaseLink>
        rel physics:body1 = </World/ArmLink>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = -1.57
        float physics:upperLimit = 1.57
    }
}
`;

// ── 1. Full LSP Suite Tests ──────────────────────────────────────────────────

test("UsdLspService.getCompletions returns keywords, schemas, xformOp:*, and </...> prim paths", () => {
  const lsp = new UsdLspService();

  // General completions at start of a line
  const general = lsp.getCompletions(SAMPLE_STAGE, SAMPLE_STAGE.length);
  const labels = new Set(general.map((c) => c.label));
  for (const expected of [
    "def",
    "over",
    "class",
    "rel",
    "uniform",
    "custom",
    "prepend",
    "append",
    "Xform",
    "Mesh",
    "Cube",
    "Sphere",
    "Cylinder",
    "Cone",
    "Capsule",
    "Plane",
    "PointInstancer",
    "Material",
    "Shader",
    "PhysicsRigidBodyAPI",
    "PhysicsMassAPI",
    "PhysicsRevoluteJoint",
    "PhysicsPrismaticJoint",
    "xformOp:translate",
    "xformOp:orient",
    "xformOp:scale",
  ]) {
    assert.ok(labels.has(expected), `Expected completion '${expected}'`);
  }

  // Prefix filtering for xformOp:*
  const withPrefix = `${SAMPLE_STAGE}\n    double3 xformOp:`;
  const xformItems = getUsdCompletions(withPrefix, withPrefix.length);
  assert.ok(xformItems.length >= 5);
  assert.ok(xformItems.every((i) => i.label.startsWith("xformOp:")));

  // Existing prim paths inside </...>
  const withRel = `${SAMPLE_STAGE}\n    rel physics:body0 = </World/`;
  const pathItems = lsp.getCompletions(withRel, withRel.length);
  const pathLabels = pathItems.map((i) => i.label);
  assert.ok(pathLabels.includes("/World/BaseLink"));
  assert.ok(pathLabels.includes("/World/ArmLink"));
  assert.ok(pathLabels.includes("/World/ShoulderJoint"));
});

test("UsdLspService.getDefinition resolves </Prim/Path> relationship target to def line", () => {
  const lsp = new UsdLspService();
  const relIdx = SAMPLE_STAGE.indexOf("</World/BaseLink>");
  assert.ok(relIdx > 0);

  const defLoc = lsp.getDefinition(SAMPLE_STAGE, relIdx + 5, "file:///robot.usda");
  assert.ok(defLoc);
  assert.equal(defLoc.uri, "file:///robot.usda");

  const lines = SAMPLE_STAGE.split("\n");
  assert.ok(
    lines[defLoc.range.start.line]?.includes('def Xform "BaseLink"'),
    `Expected definition line to declare BaseLink, got: ${lines[defLoc.range.start.line]}`,
  );

  // Standalone helper matches
  const standaloneLoc = getUsdDefinition(SAMPLE_STAGE, relIdx + 5, "file:///robot.usda");
  assert.deepEqual(standaloneLoc, defLoc);
});

test("UsdLspService.getReferences finds definition and all relationship usages of a prim path", () => {
  const multiRefStage = `${SAMPLE_STAGE.replace(
    'uniform token physics:axis = "Y"',
    'uniform token physics:axis = "Y"\n        rel custom:anchor = </World/BaseLink>',
  )}`;
  const lsp = new UsdLspService();
  const relIdx = multiRefStage.indexOf("</World/BaseLink>");
  const refs = lsp.getReferences(multiRefStage, relIdx + 3, "file:///robot.usda");

  // 1 declaration (`def Xform "BaseLink"`) + 2 relationship targets (`physics:body0`, `custom:anchor`)
  assert.equal(refs.length, 3);
  assert.deepEqual(getUsdReferences(multiRefStage, relIdx + 3, "file:///robot.usda"), refs);

  // Also works when cursor is on the prim's declaration line
  const declIdx = multiRefStage.indexOf('def Xform "BaseLink"');
  const refsFromDecl = lsp.getReferences(multiRefStage, declIdx + 12, "file:///robot.usda");
  assert.equal(refsFromDecl.length, 3);
});

test("UsdLspService.formatDocument enforces clean 4-space indentation and is idempotent", () => {
  const messy = `#usda 1.0
(
defaultPrim = "World"
  upAxis = "Z"
)


def Xform "World" (
kind = "assembly"
)
{
def Cube "Box" {
  double size = 2.0
    double3 xformOp:translate = (1.0, 2.0, 3.0)
}
}
`;
  const formatted = formatUsdDocument(messy);
  const expected = `#usda 1.0
(
    defaultPrim = "World"
    upAxis = "Z"
)

def Xform "World" (
    kind = "assembly"
)
{
    def Cube "Box" {
        double size = 2.0
        double3 xformOp:translate = (1.0, 2.0, 3.0)
    }
}
`;
  assert.equal(formatted, expected);
  assert.equal(new UsdLspService().formatDocument(formatted), expected);
});

test("UsdLspService.getCodeActions provides working quickfixes for USD1003, USD1004, USD1006", () => {
  const broken = `#usda 1.0
(
    defaultPrim = "BadBot"
    upAxis = "X"
)

def Xform "BadBot" {
    def Xform "BodyA" ( prepend apiSchemas = ["PhysicsRigidBodyAPI"] ) {
        float physics:mass = -5.0
    }
    def Xform "BodyB" ( prepend apiSchemas = ["PhysicsRigidBodyAPI"] ) {
        float physics:mass = 2.0
    }
    def PhysicsRevoluteJoint "J1" {
        rel physics:body0 = </BadBot/BodyA>
        rel physics:body1 = </BadBot/BodyB>
        uniform token physics:axis = "Z"
        float physics:lowerLimit = 2.5
        float physics:upperLimit = -1.5
    }
}
`;
  const lsp = new UsdLspService();
  const uri = "file:///bad.usda";
  const diags = lsp.validate(broken).filter((d) => ["USD1003", "USD1004", "USD1006"].includes(String(d.code)));
  assert.equal(diags.length, 3);

  const actions = getUsdCodeActions(broken, diags, uri);
  const fixAxis = actions.find((a) => a.title.includes('"Z"'));
  const fixMass = actions.find((a) => a.title.includes("1.0"));
  const fixLimits = actions.find((a) => a.title.toLowerCase().includes("swap"));

  assert.ok(fixAxis, "Expected USD1003 quickfix to set upAxis to Z");
  assert.ok(fixMass, "Expected USD1004 quickfix to set physics:mass to 1.0");
  assert.ok(fixLimits, "Expected USD1006 quickfix to swap lowerLimit and upperLimit");

  const allEdits: LspTextEdit[] = [
    ...(fixAxis.edit.changes[uri] ?? []),
    ...(fixMass.edit.changes[uri] ?? []),
    ...(fixLimits.edit.changes[uri] ?? []),
  ];
  const fixed = applyTextEdits(broken, allEdits);
  assert.ok(fixed.includes('upAxis = "Z"'));
  assert.ok(fixed.includes("float physics:mass = 1.0"));
  assert.ok(fixed.includes("float physics:lowerLimit = -1.5"));
  assert.ok(fixed.includes("float physics:upperLimit = 2.5"));
  assert.equal(lintUsdStage(parseUsd(fixed)).length, 0, "Applying all quickfixes must eliminate all lint errors");
});

test("UsdLspService.computeSemanticTokens emits valid 5-tuple delta-encoded LSP tokens", () => {
  const tokens = computeUsdSemanticTokens(SAMPLE_STAGE);
  assert.ok(tokens.length > 0);
  assert.equal(tokens.length % 5, 0, "Semantic token array length must be a multiple of 5");

  // Decode and verify non-negative deltas and positive lengths
  let line = 0;
  let char = 0;
  const seenTypes = new Set<number>();
  for (let i = 0; i < tokens.length; i += 5) {
    const dLine = tokens[i]!;
    const dChar = tokens[i + 1]!;
    const len = tokens[i + 2]!;
    const type = tokens[i + 3]!;
    assert.ok(dLine >= 0);
    assert.ok(dChar >= 0);
    assert.ok(len > 0);
    line += dLine;
    char = dLine === 0 ? char + dChar : dChar;
    seenTypes.add(type);
  }
  assert.ok(line > 0);
  assert.ok(seenTypes.has(0), "Expected keyword tokens");
  assert.ok(seenTypes.has(2), "Expected schema class tokens");
  assert.ok(seenTypes.has(6), "Expected string tokens");
  assert.ok(seenTypes.has(7), "Expected number tokens");
  assert.ok(seenTypes.has(9), "Expected comment token");
  assert.ok(seenTypes.has(10), "Expected </...> namespace path tokens");
});

// ── 2. Scene Graph & Composition Arc Diagram Builder Tests ───────────────────

test("buildUsdDiagram returns X6 DiagramData with hierarchy, physics joints, material:binding, and composition arcs", () => {
  const composedStage = `#usda 1.0
(
    defaultPrim = "Scene"
    upAxis = "Z"
    subLayers = [@./base_env.usda@]
)

class "_BaseAsset" {
    float custom:tag = 1.0
}

def Xform "Scene" (
    prepend references = @./props/table.usd@
    payload = @./heavy/geometry.usd@
    inherits = </_BaseAsset>
    variants = {
        string lod = "High"
    }
    prepend variantSets = "lod"
)
{
    def Material "SteelMat" {
        token outputs:surface.connect = </Scene/SteelMat/PBR.outputs:surface>
        def Shader "PBR" {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.7, 0.72, 0.75)
        }
    }

    def Xform "Chassis" ( prepend apiSchemas = ["PhysicsRigidBodyAPI"] ) {
        float physics:mass = 10.0
        prepend rel material:binding = </Scene/SteelMat>
    }

    def Xform "Wheel" ( prepend apiSchemas = ["PhysicsRigidBodyAPI"] ) {
        float physics:mass = 2.0
    }

    def PhysicsRevoluteJoint "Axle" {
        rel physics:body0 = </Scene/Chassis>
        rel physics:body1 = </Scene/Wheel>
        uniform token physics:axis = "Y"
    }

    variantSet "lod" = {
        "High" {
            double detail = 1.0
        }
        "Low" {
            double detail = 0.2
        }
    }
}
`;

  const diagram = buildUsdDiagram(composedStage);
  assert.equal(diagram.className, "Scene");
  assert.equal(diagram.coordinateSystem, null);
  assert.ok(diagram.nodes.length >= 6);
  assert.ok(diagram.edges.length >= 8);

  const edgeKinds = new Set(diagram.edges.map((e) => e.data.kind));
  assert.ok(edgeKinds.has("hierarchy"), "Expected prim hierarchy edges");
  assert.ok(edgeKinds.has("physics-joint"), "Expected physics-joint edge");
  assert.ok(edgeKinds.has("material-binding"), "Expected material:binding edge");
  assert.ok(edgeKinds.has("subLayer"), "Expected subLayer composition edge");
  assert.ok(edgeKinds.has("references"), "Expected references composition edge");
  assert.ok(edgeKinds.has("payload"), "Expected payload composition edge");
  assert.ok(edgeKinds.has("inherits"), "Expected inherits composition edge");
  assert.ok(edgeKinds.has("variantSet"), "Expected variantSet composition edge");

  const jointEdge = diagram.edges.find((e) => e.data.kind === "physics-joint");
  assert.ok(jointEdge);
  assert.equal(jointEdge.source, "/Scene/Chassis");
  assert.equal(jointEdge.target, "/Scene/Wheel");

  const matEdge = diagram.edges.find((e) => e.data.kind === "material-binding");
  assert.ok(matEdge);
  assert.equal(matEdge.source, "/Scene/Chassis");
  assert.equal(matEdge.target, "/Scene/SteelMat");
});

// ── 3. 3D CAD: UsdPreviewSurface, Plane, PointInstancer, over & variantSets ──

test("extractUsdCadComponents resolves UsdPreviewSurface PBR material, Plane, PointInstancer, over, and variantSets", () => {
  const richStage = `#usda 1.0
(
    defaultPrim = "Scene"
    upAxis = "Y"
)

def Xform "Scene" {
    def Scope "Materials" {
        def Material "CopperMat" {
            token outputs:surface.connect = </Scene/Materials/CopperMat/PreviewSurface.outputs:surface>
            def Shader "PreviewSurface" {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:diffuseColor = (0.85, 0.45, 0.25)
                float inputs:opacity = 0.75
                float inputs:metallic = 0.9
                float inputs:roughness = 0.2
            }
        }
    }

    def Plane "Floor" {
        double width = 10.0
        double length = 6.0
        uniform token axis = "Y"
        rel material:binding = </Scene/Materials/CopperMat>
    }

    def Cube "VariantBox" (
        variants = {
            string sizePreset = "Large"
        }
        prepend variantSets = "sizePreset"
    ) {
        double size = 1.0
        variantSet "sizePreset" = {
            "Small" {
                double size = 0.5
            }
            "Large" {
                double size = 4.0
            }
        }
    }

    def Cube "OverriddenBox" {
        double size = 1.0
        color3f[] primvars:displayColor = [(0.1, 0.1, 0.1)]
    }

    def PointInstancer "Posts" {
        rel prototypes = [</Scene/Posts/ProtoCube>]
        int[] protoIndices = [0, 0, 0]
        point3f[] positions = [(0.0, 0.0, 0.0), (2.0, 0.0, 0.0), (4.0, 0.0, 0.0)]
        quath[] orientations = [(1.0, 0.0, 0.0, 0.0), (1.0, 0.0, 0.0, 0.0), (1.0, 0.0, 0.0, 0.0)]
        float3[] scales = [(1.0, 1.0, 1.0), (1.0, 2.0, 1.0), (1.0, 3.0, 1.0)]

        def Cube "ProtoCube" {
            double size = 1.0
        }
    }
}

over "Scene" {
    over "OverriddenBox" {
        double size = 6.0
        color3f[] primvars:displayColor = [(0.95, 0.15, 0.25)]
    }
}
`;

  const comps = extractUsdCadComponents(richStage);
  // 1 Floor + 1 VariantBox + 1 OverriddenBox + 3 PointInstancer instances = 6 (ProtoCube is NOT emitted standalone)
  assert.equal(comps.length, 6);

  // Check Plane + PBR UsdPreviewSurface material
  const floor = comps.find((c) => c.name === "/Scene/Floor");
  assert.ok(floor);
  assert.equal(floor.shapeType, "plane");
  assert.equal(floor.proceduralMesh.indices.length, 6); // 1 quad = 2 tris
  assert.deepEqual(floor.proceduralMesh.color, [0.85, 0.45, 0.25, 0.75]);
  assert.equal(floor.proceduralMesh.metallic, 0.9);
  assert.equal(floor.proceduralMesh.roughness, 0.2);

  // Check variantSets selection ("Large" => size = 4.0 => vertices span [-2, +2])
  const varBox = comps.find((c) => c.name === "/Scene/VariantBox");
  assert.ok(varBox);
  const maxVarX = Math.max(...varBox.proceduralMesh.vertices.filter((_, idx) => idx % 3 === 0));
  assert.ok(Math.abs(maxVarX - 2.0) < 1e-6, `Expected half-size 2.0 from Large variant, got ${maxVarX}`);

  // Check in-stage `over` override (size = 6.0 => half-size 3.0, color = [0.95, 0.15, 0.25, 1.0])
  const overBox = comps.find((c) => c.name === "/Scene/OverriddenBox");
  assert.ok(overBox);
  assert.deepEqual(overBox.proceduralMesh.color, [0.95, 0.15, 0.25, 1.0]);
  const maxOverX = Math.max(...overBox.proceduralMesh.vertices.filter((_, idx) => idx % 3 === 0));
  assert.ok(Math.abs(maxOverX - 3.0) < 1e-6, `Expected half-size 3.0 from over prim, got ${maxOverX}`);

  // Check PointInstancer expansion: 3 instances translated at x = 0, 2, 4 with scales y = 1, 2, 3
  const inst0 = comps.find((c) => c.name === "/Scene/Posts[0]/ProtoCube");
  const inst1 = comps.find((c) => c.name === "/Scene/Posts[1]/ProtoCube");
  const inst2 = comps.find((c) => c.name === "/Scene/Posts[2]/ProtoCube");
  assert.ok(inst0 && inst1 && inst2);

  const avgX = (verts: number[]) => {
    let s = 0;
    const n = verts.length / 3;
    for (let i = 0; i < verts.length; i += 3) s += verts[i]!;
    return s / n;
  };
  const maxY = (verts: number[]) => Math.max(...verts.filter((_, idx) => idx % 3 === 1));
  assert.ok(Math.abs(avgX(inst0.proceduralMesh.vertices) - 0.0) < 1e-6);
  assert.ok(Math.abs(avgX(inst1.proceduralMesh.vertices) - 2.0) < 1e-6);
  assert.ok(Math.abs(avgX(inst2.proceduralMesh.vertices) - 4.0) < 1e-6);
  assert.ok(Math.abs(maxY(inst2.proceduralMesh.vertices) - 1.5) < 1e-6);
});

// ── 4. DAE Lowering: Axis-Specific Inertia & Joint Angle Bounds ──────────────

test("lowerUsdToDae reads axis-specific diagonalInertia (X/Y/Z) and attaches min/max bounds on joint q", () => {
  const multiAxisUsd = `#usda 1.0
(
    defaultPrim = "AxisTest"
    upAxis = "Z"
)

def Xform "AxisTest" {
    def Xform "Base" ( prepend apiSchemas = ["PhysicsRigidBodyAPI"] ) {
        float physics:mass = 10.0
        float3 physics:diagonalInertia = (1.0, 1.0, 1.0)
    }

    def Xform "LinkX" ( prepend apiSchemas = ["PhysicsRigidBodyAPI"] ) {
        float physics:mass = 5.0
        float3 physics:diagonalInertia = (0.11, 0.22, 0.33)
    }

    def Xform "LinkY" ( prepend apiSchemas = ["PhysicsRigidBodyAPI"] ) {
        float physics:mass = 5.0
        float3 physics:diagonalInertia = (0.44, 0.55, 0.66)
    }

    def Xform "LinkZ" ( prepend apiSchemas = ["PhysicsRigidBodyAPI"] ) {
        float physics:mass = 5.0
        float3 physics:diagonalInertia = (0.77, 0.88, 0.99)
    }

    def PhysicsRevoluteJoint "jX" {
        rel physics:body0 = </AxisTest/Base>
        rel physics:body1 = </AxisTest/LinkX>
        uniform token physics:axis = "X"
        float physics:lowerLimit = -1.25
        float physics:upperLimit = 1.75
    }

    def PhysicsRevoluteJoint "jY" {
        rel physics:body0 = </AxisTest/Base>
        rel physics:body1 = </AxisTest/LinkY>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = -2.0
        float physics:upperLimit = 2.0
    }

    def PhysicsRevoluteJoint "jZ" {
        rel physics:body0 = </AxisTest/Base>
        rel physics:body1 = </AxisTest/LinkZ>
        uniform token physics:axis = "Z"
    }
}
`;

  const stage = parseUsd(multiAxisUsd);
  const dae = lowerUsdToDae(stage);

  // Extract the effective inertia coefficient from each joint's dynamic equation: M * der(qd) + D * qd = tau
  // Joint equations are emitted in pairs: [2*k] der(q) = qd, [2*k + 1] M * der(qd) + D * qd = tau
  const getJointInertiaCoeff = (jointIdx: number): number => {
    const dynEqIdx = jointIdx * 2 + 1;
    const lhsId = dae.getEqLhs(dynEqIdx);
    const accTermId = dae.getExprLeft(lhsId);
    const massLitId = dae.getExprLeft(accTermId);
    return dae.getExprRealValue(massLitId);
  };

  assert.ok(Math.abs(getJointInertiaCoeff(0) - 0.11) < 1e-6, "X-axis joint must use diagonalInertia[0] = 0.11");
  assert.ok(Math.abs(getJointInertiaCoeff(1) - 0.55) < 1e-6, "Y-axis joint must use diagonalInertia[1] = 0.55");
  assert.ok(Math.abs(getJointInertiaCoeff(2) - 0.99) < 1e-6, "Z-axis joint must use diagonalInertia[2] = 0.99");

  // Check min/max variable bounds on jX.q and jY.q, and absence on jZ.q
  const jxQIdx = dae.lookupVariable("jX.q");
  assert.ok(jxQIdx >= 0);
  const jxMinId = dae.getVarAttrExprId(jxQIdx, "min");
  const jxMaxId = dae.getVarAttrExprId(jxQIdx, "max");
  assert.ok(jxMinId !== undefined && jxMaxId !== undefined);
  assert.ok(Math.abs(dae.getExprRealValue(jxMinId) - -1.25) < 1e-6);
  assert.ok(Math.abs(dae.getExprRealValue(jxMaxId) - 1.75) < 1e-6);

  const jyQIdx = dae.lookupVariable("jY.q");
  const jyMinId = dae.getVarAttrExprId(jyQIdx, "min");
  const jyMaxId = dae.getVarAttrExprId(jyQIdx, "max");
  assert.ok(jyMinId !== undefined && jyMaxId !== undefined);
  assert.ok(Math.abs(dae.getExprRealValue(jyMinId) - -2.0) < 1e-6);
  assert.ok(Math.abs(dae.getExprRealValue(jyMaxId) - 2.0) < 1e-6);

  const jzQIdx = dae.lookupVariable("jZ.q");
  assert.equal(dae.getVarAttrExprId(jzQIdx, "min"), undefined);
  assert.equal(dae.getVarAttrExprId(jzQIdx, "max"), undefined);
});
