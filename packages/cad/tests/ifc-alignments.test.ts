// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { computeMeshVolume } from "../src/csg-bsp.js";
import {
  extractMaterialLayerStack,
  resolveLinearPlacementMatrix,
  sampleIfcAlignment3D,
  tessellateSectionedSolidHorizontal,
} from "../src/ifc-alignments.js";
import type { IfcEntityRecordLike, IfcIndexLike, IfcParamValueLike } from "../src/ifc-compiler.js";

// ── Lightweight SPF Test Parser (zero @modelscript/ifc dependency) ──────

function splitTopLevelArgs(raw: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      if (ch === "'") {
        if (raw[i + 1] === "'") i++;
        else inString = false;
      }
      continue;
    }
    if (ch === "'") inString = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      args.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail.length > 0 || args.length > 0) args.push(tail);
  return args;
}

function parseSpfParam(token: string): IfcParamValueLike {
  const t = token.trim();
  if (t === "$" || t === "") return null;
  if (t === "*") return { kind: "derived" };
  if (t.startsWith("#")) {
    return { kind: "ref", id: Number.parseInt(t.slice(1), 10), raw: t };
  }
  if (t.startsWith("'") && t.endsWith("'")) {
    return { kind: "string", value: t.slice(1, -1).replace(/''/g, "'") };
  }
  if (t.startsWith(".") && t.endsWith(".")) {
    return { kind: "enum", value: t.slice(1, -1) };
  }
  if (t.startsWith("(") && t.endsWith(")")) {
    const inner = t.slice(1, -1).trim();
    if (inner.length === 0) return { kind: "list", items: [] };
    return { kind: "list", items: splitTopLevelArgs(inner).map(parseSpfParam) };
  }
  const typedMatch = /^([A-Z0-9_]+)\(([\s\S]*)\)$/i.exec(t);
  if (typedMatch) {
    return {
      kind: "typed",
      type: typedMatch[1]!.toUpperCase(),
      value: parseSpfParam(typedMatch[2]!),
    };
  }
  const num = Number(t);
  if (!Number.isNaN(num)) {
    return { kind: "number", value: num, isInteger: !t.includes(".") && !t.includes("E") && !t.includes("e") };
  }
  return { kind: "string", value: t };
}

function buildTestIndex(spfText: string, lengthToMeter = 1, angleToRadian = 1): IfcIndexLike {
  const entities: IfcEntityRecordLike[] = [];
  const entitiesById = new Map<number, IfcEntityRecordLike>();
  const entitiesByType = new Map<string, IfcEntityRecordLike[]>();

  const stmtRegex = /#(\d+)\s*=\s*([A-Z0-9_]+)\(([\s\S]*?)\)\s*;/gi;
  let m: RegExpExecArray | null;
  while ((m = stmtRegex.exec(spfText)) !== null) {
    const id = Number.parseInt(m[1]!, 10);
    const type = m[2]!.toUpperCase();
    const args = splitTopLevelArgs(m[3]!).map(parseSpfParam);
    const rec: IfcEntityRecordLike = { id, rawId: `#${id}`, type, argsRaw: m[3]!, args };
    entities.push(rec);
    entitiesById.set(id, rec);
    let list = entitiesByType.get(type);
    if (!list) {
      list = [];
      entitiesByType.set(type, list);
    }
    list.push(rec);
  }

  return {
    entities,
    entitiesById,
    entitiesByType,
    spatialTree: [],
    containedInStoreyByElementId: new Map(),
    voidsByElementId: new Map(),
    units: {
      lengthToMeter,
      areaToSqMeter: lengthToMeter * lengthToMeter,
      volumeToCubicMeter: lengthToMeter * lengthToMeter * lengthToMeter,
      angleToRadian,
    },
  };
}

// ── Test Fixture: IFC4X3 Highway Alignment + Sectioned Solid + Wall Layers ─

const ALIGNMENT_SPF = `
ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [Alignment-based]'),'2;1');
FILE_NAME('alignment.ifc','2026-01-01T00:00:00',('Engineer'),('ModelScript'),'IFC4X3','','');
FILE_SCHEMA(('IFC4X3_ADD2'));
ENDSEC;
DATA;
#1=IFCPROJECT('0001',$,'HighwayProject',$,$,$,$,$,#2);
#2=IFCUNITASSIGNMENT((#3,#4));
#3=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#4=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);

#10=IFCALIGNMENT('A001',$,'MainRoadAlignment',$,$,$,$,.USERDEFINED.);
#11=IFCALIGNMENTHORIZONTAL('H001',$,'Horiz',$,$,$,$);
#12=IFCALIGNMENTVERTICAL('V001',$,'Vert',$,$,$,$);
#13=IFCRELNESTS('R001',$,$,$,#10,(#11,#12));

/* Horizontal Segment 1: LINE 100m along +X from (0,0) */
#20=IFCCARTESIANPOINT((0.0,0.0));
#21=IFCALIGNMENTHORIZONTALSEGMENT($,$,#20,0.0,0.0,0.0,100.0,$,.LINE.);
#22=IFCALIGNMENTSEGMENT('HS1',$,'Tangent1',$,$,$,$,#21);

/* Horizontal Segment 2: CLOTHOID 60m from R=0 to R=200m starting at (100,0), theta=0 */
#23=IFCCARTESIANPOINT((100.0,0.0));
#24=IFCALIGNMENTHORIZONTALSEGMENT($,$,#23,0.0,0.0,200.0,60.0,$,.CLOTHOID.);
#25=IFCALIGNMENTSEGMENT('HS2',$,'SpiralIn',$,$,$,$,#24);

/* Horizontal Segment 3: CIRCULARARC 50m at R=200m starting from end of clothoid:
   End of clothoid: theta = 60/(2*200) = 0.15 rad,
   dx = 59.8651399, dy = 2.9951811 => (159.8651399, 2.9951811) */
#26=IFCCARTESIANPOINT((159.8651399,2.9951811));
#27=IFCALIGNMENTHORIZONTALSEGMENT($,$,#26,0.15,200.0,200.0,50.0,$,.CIRCULARARC.);
#28=IFCALIGNMENTSEGMENT('HS3',$,'Curve1',$,$,$,$,#27);

#29=IFCRELNESTS('R002',$,$,$,#11,(#22,#25,#28));

/* Vertical Segment 1: CONSTANTGRADIENT 0..100m from z=10m at +2% */
#30=IFCALIGNMENTVERTICALSEGMENT($,$,0.0,100.0,10.0,0.02,0.02,$,.CONSTANTGRADIENT.);
#31=IFCALIGNMENTSEGMENT('VS1',$,'Grade1',$,$,$,$,#30);

/* Vertical Segment 2: PARABOLICARC 100..210m (L=110m) from z=12m, g0=+0.02 to g1=-0.01 */
#32=IFCALIGNMENTVERTICALSEGMENT($,$,100.0,110.0,12.0,0.02,-0.01,$,.PARABOLICARC.);
#33=IFCALIGNMENTSEGMENT('VS2',$,'CrestCurve',$,$,$,$,#32);

#34=IFCRELNESTS('R003',$,$,$,#12,(#31,#33));

/* Linear Placement at s=130m with Lateral=+2m, Vertical=+0.5m */
#40=IFCPOINTBYDISTANCEEXPRESSION(IFCLENGTHMEASURE(130.0),2.0,0.5,0.0,#10);
#41=IFCAXIS2PLACEMENTLINEAR(#40,$,$);
#42=IFCLINEARPLACEMENT($,#41,$);

/* Sectioned Solid Horizontal sweeping a rectangular deck profile (tapered 6m -> 8m wide) */
#50=IFCRECTANGLEPROFILEDEF(.AREA.,'DeckStart',$,6.0,1.0);
#51=IFCRECTANGLEPROFILEDEF(.AREA.,'DeckEnd',$,8.0,1.2);
#52=IFCPOINTBYDISTANCEEXPRESSION(IFCLENGTHMEASURE(0.0),0.0,0.0,0.0,#10);
#53=IFCAXIS2PLACEMENTLINEAR(#52,$,$);
#54=IFCPOINTBYDISTANCEEXPRESSION(IFCLENGTHMEASURE(210.0),0.0,0.0,0.0,#10);
#55=IFCAXIS2PLACEMENTLINEAR(#54,$,$);
#56=IFCSECTIONEDSOLIDHORIZONTAL(#10,(#50,#51),(#53,#55),.T.);

/* Multi-layer wall assembly */
#60=IFCWALL('W001',$,'ExteriorCompositeWall',$,$,$,$,$);
#61=IFCMATERIAL('Brick Veneer',$,'Masonry');
#62=IFCMATERIAL('Air Cavity',$,'Air');
#63=IFCMATERIAL('Mineral Wool',$,'Insulation');
#64=IFCMATERIAL('Reinforced Concrete',$,'Concrete');
#65=IFCMATERIALLAYER(#61,0.10,.F.,'OuterLeaf',$,'Finish',1);
#66=IFCMATERIALLAYER(#62,0.04,.T.,'DrainageGap',$,'AirGap',2);
#67=IFCMATERIALLAYER(#63,0.12,.F.,'ThermalCore',$,'Insulation',3);
#68=IFCMATERIALLAYER(#64,0.20,.F.,'StructuralCore',$,'LoadBearing',4);
#69=IFCMATERIALLAYERSET((#65,#66,#67,#68),'ExteriorWallAssembly',$);
#70=IFCMATERIALLAYERSETUSAGE(#69,.AXIS2.,.POSITIVE.,-0.23,$);
#71=IFCRELASSOCIATESMATERIAL('MREL1',$,$,$,(#60),#70);
ENDSEC;
END-ISO-10303-21;
`;

describe("IFC4X3 Alignments, Linear Placement, Sectioned Solids & Multi-Layer Stacks", () => {
  it("samples LINE + CLOTHOID + CIRCULARARC horizontal and CONSTANTGRADIENT + PARABOLICARC vertical", () => {
    const index = buildTestIndex(ALIGNMENT_SPF);
    const stations = sampleIfcAlignment3D(10, index, 5);

    assert.ok(stations.length >= 43, `Expected >= 43 stations, got ${stations.length}`);
    assert.equal(stations[0]!.distAlongM, 0);
    assert.ok(Math.abs(stations[stations.length - 1]!.distAlongM - 210) < 1e-6);

    // Station at s=0: (0, 0, 10), tangent along +X with 2% grade
    const s0 = stations[0]!;
    assert.ok(Math.abs(s0.x) < 1e-9);
    assert.ok(Math.abs(s0.y) < 1e-9);
    assert.ok(Math.abs(s0.z - 10) < 1e-9);
    assert.ok(Math.abs(s0.tangent[0] - 1 / Math.hypot(1, 0.02)) < 1e-6);
    assert.ok(Math.abs(s0.tangent[2] - 0.02 / Math.hypot(1, 0.02)) < 1e-6);

    // Station at s=100 (end of LINE / start of CLOTHOID): (100, 0, 12)
    const s100 = stations.find((st) => Math.abs(st.distAlongM - 100) < 1e-6)!;
    assert.ok(s100, "Expected exact station at s=100m");
    assert.ok(Math.abs(s100.x - 100) < 1e-6);
    assert.ok(Math.abs(s100.y) < 1e-6);
    assert.ok(Math.abs(s100.z - 12) < 1e-6);

    // Station at s=160 (end of 60m CLOTHOID, theta=0.15 rad):
    // Analytical Fresnel series: x=159.8651399, y=2.9951811
    // Parabolic vertical at u=60m (L=110, g0=0.02, g1=-0.01):
    // z = 12 + 0.02*60 + (-0.03 / 220) * 3600 = 12 + 1.2 - 0.49090909 = 12.7090909
    const s160 = stations.find((st) => Math.abs(st.distAlongM - 160) < 1e-6)!;
    assert.ok(s160, "Expected exact station at s=160m");
    assert.ok(Math.abs(s160.x - 159.8651399) < 1e-5, `clothoid x=${s160.x}`);
    assert.ok(Math.abs(s160.y - 2.9951811) < 1e-5, `clothoid y=${s160.y}`);
    assert.ok(Math.abs(s160.z - 12.7090909) < 1e-5, `parabolic z=${s160.z}`);

    // Station at s=210 (end of 50m CIRCULARARC, total angle = 0.15 + 50/200 = 0.40 rad):
    // x = 159.8651399 + 200*(sin(0.40) - sin(0.15))
    // y = 2.9951811 - 200*(cos(0.40) - cos(0.15))
    // z = 12 + 0.02*110 + (-0.03/220)*12100 = 12 + 2.2 - 1.65 = 12.55
    const s210 = stations[stations.length - 1]!;
    const expectedX210 = 159.8651399 + 200 * (Math.sin(0.4) - Math.sin(0.15));
    const expectedY210 = 2.9951811 - 200 * (Math.cos(0.4) - Math.cos(0.15));
    assert.ok(Math.abs(s210.x - expectedX210) < 1e-4, `arc x=${s210.x} expected=${expectedX210}`);
    assert.ok(Math.abs(s210.y - expectedY210) < 1e-4, `arc y=${s210.y} expected=${expectedY210}`);
    assert.ok(Math.abs(s210.z - 12.55) < 1e-6, `parabolic end z=${s210.z}`);

    // Verify all stations have unit-length, mutually orthogonal tangent and normal vectors
    for (const st of stations) {
      const tLen = Math.hypot(...st.tangent);
      const nLen = Math.hypot(...st.normal);
      const dot = st.tangent[0] * st.normal[0] + st.tangent[1] * st.normal[1] + st.tangent[2] * st.normal[2];
      assert.ok(Math.abs(tLen - 1) < 1e-6);
      assert.ok(Math.abs(nLen - 1) < 1e-6);
      assert.ok(Math.abs(dot) < 1e-6);
    }
  });

  it("evaluates IFCLINEARPLACEMENT and IFCPOINTBYDISTANCEEXPRESSION with lateral & vertical offsets", () => {
    const index = buildTestIndex(ALIGNMENT_SPF);
    const stations = sampleIfcAlignment3D(10, index, 2);
    const mat = resolveLinearPlacementMatrix(42, index, stations);

    // At s=130m (u=30m into clothoid):
    // Vertical at u=30: z_base = 12 + 0.02*30 + (-0.03/220)*900 = 12.4772727m
    // Plus OffsetVertical = +0.5m => z ~ 12.977m
    // Lateral offset = +2.0m to the left (+Y direction roughly)
    const tx = mat[12];
    const ty = mat[13];
    const tz = mat[14];
    assert.ok(tx > 129 && tx < 130.5, `Expected tx near 130, got ${tx}`);
    assert.ok(ty > 2.0 && ty < 2.5, `Expected ty > 2 due to lateral offset + spiral curve, got ${ty}`);
    assert.ok(Math.abs(tz - 12.9772) < 0.01, `Expected tz near 12.977, got ${tz}`);

    // Check orthonormal 3x3 rotation part
    const xLen = Math.hypot(mat[0], mat[1], mat[2]);
    const yLen = Math.hypot(mat[4], mat[5], mat[6]);
    const zLen = Math.hypot(mat[8], mat[9], mat[10]);
    assert.ok(Math.abs(xLen - 1) < 1e-6);
    assert.ok(Math.abs(yLen - 1) < 1e-6);
    assert.ok(Math.abs(zLen - 1) < 1e-6);
    assert.equal(mat[15], 1);
  });

  it("tessellates IFCSECTIONEDSOLIDHORIZONTAL into a closed watertight triangle mesh", () => {
    const index = buildTestIndex(ALIGNMENT_SPF);
    const stations = sampleIfcAlignment3D(10, index, 10);
    const mesh = tessellateSectionedSolidHorizontal(56, index, stations);

    assert.equal(mesh.id, 56);
    assert.equal(mesh.ifcType, "IFCSECTIONEDSOLIDHORIZONTAL");
    assert.ok(mesh.vertices.length > 0);
    assert.equal(mesh.vertices.length, mesh.normals.length);
    assert.ok(mesh.indices.length > 0);
    assert.equal(mesh.indices.length % 3, 0);

    // Tapered cross-section: width 6m->8m (avg 7m), height 1.0m->1.2m (avg 1.1m), length ~210m
    // Expected volume roughly 7 * 1.1 * 210 = ~1617 m^3 (positive outward-facing manifold!)
    const vol = computeMeshVolume({
      vertices: mesh.vertices,
      normals: mesh.normals,
      indices: mesh.indices,
    });
    assert.ok(vol > 1500 && vol < 1750, `Expected swept solid volume ~1617 m^3, got ${vol}`);

    assert.ok(mesh.aabb.min[0] < 0.1 && mesh.aabb.max[0] > 200);
    assert.ok(mesh.aabb.min[2] >= 9.0 && mesh.aabb.max[2] <= 14.0);
  });

  it("extracts ordered multi-layer material stack from IFCMATERIALLAYERSETUSAGE with unit scaling", () => {
    // Same assembly in millimeters (lengthToMeter = 0.001) to test unit conversion
    const mmSpf = ALIGNMENT_SPF.replace(
      "IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.)",
      "IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.)",
    )
      .replace("0.10,.F.,'OuterLeaf'", "100.0,.F.,'OuterLeaf'")
      .replace("0.04,.T.,'DrainageGap'", "40.0,.T.,'DrainageGap'")
      .replace("0.12,.F.,'ThermalCore'", "120.0,.F.,'ThermalCore'")
      .replace("0.20,.F.,'StructuralCore'", "200.0,.F.,'StructuralCore'");

    const index = buildTestIndex(mmSpf, 0.001, 1);
    const layers = extractMaterialLayerStack(60, index);

    assert.equal(layers.length, 4);
    assert.deepEqual(layers[0], {
      materialName: "Brick Veneer",
      thicknessM: 0.1,
      isVentilated: false,
      category: "Finish",
    });
    assert.deepEqual(layers[1], {
      materialName: "Air Cavity",
      thicknessM: 0.04,
      isVentilated: true,
      category: "AirGap",
    });
    assert.deepEqual(layers[2], {
      materialName: "Mineral Wool",
      thicknessM: 0.12,
      isVentilated: false,
      category: "Insulation",
    });
    assert.deepEqual(layers[3], {
      materialName: "Reinforced Concrete",
      thicknessM: 0.2,
      isVentilated: false,
      category: "LoadBearing",
    });
  });
});
