// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { extractStepBrepFeatures, toManufacturingAssemblySpec } from "../src/brep-feature-recognizer.js";
import { box, cylinder, subtract, translate, union } from "../src/index.js";
import { compileToStep } from "../src/step-compiler.js";

describe("OpenCascade B-Rep & AP242 PMI Feature Recognizer", () => {
  it("round-trips CSG subtract(box, cylinder) through OCCT and STEP B-Rep recognition", async () => {
    const plate = box({ width: 40, height: 30, depth: 10, name: "mounting_plate" });
    const bore = translate(cylinder({ radius: 6, height: 14, name: "center_bore" }), [4, -2, 0]);
    const holedPlate = subtract(plate, bore);
    const stepText = compileToStep(holedPlate, "MountingPlate");

    const result = await extractStepBrepFeatures(stepText);
    assert.strictEqual(result.schema, "AP214");
    assert.strictEqual(result.occtUsed, true, "Expected OCCT WASM mesh tessellation to succeed");
    assert.strictEqual(result.parts.length, 1);

    const part = result.parts[0]!;
    assert.ok(Math.abs(part.boundingBoxMm[0] - 40) < 0.1, `Expected dx≈40, got ${part.boundingBoxMm[0]}`);
    assert.ok(Math.abs(part.boundingBoxMm[1] - 30) < 0.1, `Expected dy≈30, got ${part.boundingBoxMm[1]}`);
    assert.ok(Math.abs(part.boundingBoxMm[2] - 10) < 0.1, `Expected dz≈10, got ${part.boundingBoxMm[2]}`);

    const expectedVol = 40 * 30 * 10 - Math.PI * 6 * 6 * 10;
    assert.ok(
      Math.abs(part.volumeMm3 - expectedVol) < expectedVol * 0.03,
      `Expected volume≈${expectedVol.toFixed(1)}, got ${part.volumeMm3}`,
    );
    assert.ok(part.surfaceAreaMm2 > 3000, `Expected surfaceAreaMm2 > 3000, got ${part.surfaceAreaMm2}`);

    const boreFeature = part.features.find((f) => f.kind === "bore");
    assert.ok(boreFeature, "Expected recognized 'bore' feature");
    assert.ok(
      Math.abs(boreFeature.nominalMm - 12.0) < 0.01,
      `Expected bore diameter 12.0 mm, got ${boreFeature.nominalMm}`,
    );
    assert.strictEqual(boreFeature.sourceEntity, "CYLINDRICAL_SURFACE");

    const planarFeature = part.features.find((f) => f.kind === "planar_face");
    assert.ok(planarFeature, "Expected recognized 'planar_face' feature");

    const spec = toManufacturingAssemblySpec(result, {
      assemblyId: "mounting-plate-asm",
      materialHint: "Al-7075-T6",
      annualVolume: 2500,
    });
    assert.strictEqual(spec.assemblyId, "mounting-plate-asm");
    assert.strictEqual(spec.targetUnitsPerYear, 2500);
    assert.strictEqual(spec.parts.length, 1);
    assert.strictEqual(spec.parts[0]!.materialHint, "Al-7075-T6");
    assert.ok(spec.parts[0]!.massKg > 0);
    assert.ok(spec.parts[0]!.features.some((f) => f.kind === "bore" && Math.abs(f.nominalMm - 12) < 0.01));
    assert.deepStrictEqual(spec.joins, []);
    // Verify JSON serializability
    const roundTripped = JSON.parse(JSON.stringify(spec)) as typeof spec;
    assert.strictEqual(roundTripped.parts[0]!.partId, spec.parts[0]!.partId);
  });

  it("recognizes thin_wall and overhang features from OCCT B-Rep geometry", async () => {
    // Thin-wall plate (1.6 mm thickness < 2.5 mm threshold)
    const thinPlate = subtract(
      box({ width: 50, height: 40, depth: 1.6, name: "thin_cover" }),
      cylinder({ radius: 4, height: 4, name: "pin_hole" }),
    );
    const thinStep = compileToStep(thinPlate, "ThinCover");
    const thinRes = await extractStepBrepFeatures(new TextEncoder().encode(thinStep), {
      thinWallThresholdMm: 2.5,
    });
    assert.strictEqual(thinRes.occtUsed, true);
    const thinWall = thinRes.parts[0]!.features.find((f) => f.kind === "thin_wall");
    assert.ok(thinWall, "Expected thin_wall feature on 1.6 mm thick plate");
    assert.ok(Math.abs(thinWall.nominalMm - 1.6) < 0.05, `Expected thickness 1.6 mm, got ${thinWall.nominalMm}`);
    assert.ok(thinRes.parts[0]!.features.some((f) => f.kind === "bore" && Math.abs(f.nominalMm - 8.0) < 0.01));

    // Stepped T-overhang geometry: upper flange overhangs base above minZ + 0.5
    const baseBlock = box({ width: 20, height: 20, depth: 10, name: "base_pedestal" });
    const topFlange = translate(box({ width: 50, height: 20, depth: 6, name: "top_flange" }), [15, 0, 8]);
    const overhangStep = compileToStep(union(baseBlock, topFlange), "OverhangBracket");
    const ohRes = await extractStepBrepFeatures(overhangStep, { overhangAngleDeg: 45 });
    assert.strictEqual(ohRes.occtUsed, true);
    const ohFeat = ohRes.parts[0]!.features.find((f) => f.kind === "overhang");
    assert.ok(ohFeat, "Expected overhang feature from downward-facing upper flange");
    assert.ok((ohFeat.areaMm2 ?? 0) > 100, `Expected significant overhang area, got ${ohFeat.areaMm2}`);
  });

  it("parses STEP AP242 text with CYLINDRICAL_SURFACE, PLANE, B_SPLINE_SURFACE, and PMI tolerances", async () => {
    const ap242Step = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Ti-6Al-4V Motor Bracket AP242'),'2;1');
FILE_NAME('motor_bracket.stp','2026-12-05T00:00:00Z',('ModelScript'),('ModelScript'),'CAD v1','Studio','');
FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));
ENDSEC;
DATA;
#10=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#11=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));
#12=(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT());
#13=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#10,#11,#12))REPRESENTATION_CONTEXT('','3D'));
#20=APPLICATION_CONTEXT('managed model based 3d engineering');
#21=PRODUCT_CONTEXT('part definition',#20,'mechanical');
#22=PRODUCT('DRN-MB-001','Ti-6Al-4V Motor Bracket','',(#21));
#23=PRODUCT_DEFINITION_FORMATION('',$,#22);
#24=PRODUCT_DEFINITION_CONTEXT('part definition',#20,'design');
#25=PRODUCT_DEFINITION('DRN-MB-001','Ti-6Al-4V Motor Bracket',#23,#24);
#26=PRODUCT_DEFINITION_SHAPE('','',#25);
#30=CARTESIAN_POINT('P_MIN',(0.0,0.0,0.0));
#31=CARTESIAN_POINT('P_MAX',(90.0,70.0,45.0));
#32=CARTESIAN_POINT('BORE_ORG',(45.0,35.0,0.0));
#33=CARTESIAN_POINT('BORE_TOP',(45.0,35.0,45.0));
#34=CARTESIAN_POINT('FACE_PT1',(0.0,0.0,0.0));
#35=CARTESIAN_POINT('FACE_PT2',(90.0,0.0,0.0));
#36=CARTESIAN_POINT('FACE_PT3',(90.0,70.0,0.0));
#37=CARTESIAN_POINT('FACE_PT4',(0.0,70.0,0.0));
#38=CARTESIAN_POINT('BS_P1',(20.0,10.0,25.0));
#39=CARTESIAN_POINT('BS_P2',(70.0,10.0,38.0));
#40=CARTESIAN_POINT('BS_P3',(70.0,60.0,45.0));
#41=CARTESIAN_POINT('BS_P4',(20.0,60.0,32.0));
#45=DIRECTION('Z_DIR',(0.0,0.0,1.0));
#46=DIRECTION('X_DIR',(1.0,0.0,0.0));
#47=AXIS2_PLACEMENT_3D('Bore_Frame',#32,#45,#46);
#48=AXIS2_PLACEMENT_3D('Plane_Frame',#34,#45,#46);
#50=CYLINDRICAL_SURFACE('Main_Motor_Bore',#47,11.0);
#51=PLANE('Base_Datum_Plane',#48);
#52=B_SPLINE_SURFACE_WITH_KNOTS('Sculpted_Overhang_Rib',2,2,((#38,#39),(#41,#40)),.UNSPECIFIED.,.F.,.F.,.F.,(3,3),(3,3),(0.0,1.0),(0.0,1.0),.UNSPECIFIED.);
#60=VERTEX_POINT('BV1',#32);
#61=VERTEX_POINT('BV2',#33);
#62=EDGE_CURVE('BE1',#60,#61,#63,.T.);
#63=LINE('',#32,#64);
#64=VECTOR('',#45,45.0);
#65=ORIENTED_EDGE('',*,*,#62,.T.);
#66=EDGE_LOOP('BoreLoop',(#65));
#67=FACE_OUTER_BOUND('BoreOuter',#66,.T.);
#68=ADVANCED_FACE('Bore_Wall',(#67),#50,.F.);
#70=VERTEX_POINT('PV1',#34);
#71=VERTEX_POINT('PV2',#35);
#72=VERTEX_POINT('PV3',#36);
#73=VERTEX_POINT('PV4',#37);
#74=EDGE_CURVE('PE1',#70,#71,#63,.T.);
#75=EDGE_CURVE('PE2',#71,#72,#63,.T.);
#76=EDGE_CURVE('PE3',#72,#73,#63,.T.);
#77=EDGE_CURVE('PE4',#73,#70,#63,.T.);
#78=ORIENTED_EDGE('',*,*,#74,.T.);
#79=ORIENTED_EDGE('',*,*,#75,.T.);
#80=ORIENTED_EDGE('',*,*,#76,.T.);
#81=ORIENTED_EDGE('',*,*,#77,.T.);
#82=EDGE_LOOP('PlaneLoop',(#78,#79,#80,#81));
#83=FACE_OUTER_BOUND('PlaneOuter',#82,.T.);
#84=ADVANCED_FACE('Base_Face',(#83),#51,.T.);
#90=SHAPE_REPRESENTATION('MainRep',(#68,#84),#13);
#91=SHAPE_ASPECT('Datum_A_Aspect','Base mounting plane',#26,.T.);
#92=GEOMETRIC_ITEM_SPECIFIC_USAGE('','',#91,#90,#84);
#93=DATUM_FEATURE('Base_Datum','A',#91,.T.);
#94=SHAPE_ASPECT('Bore_Aspect','Main motor bore',#26,.T.);
#95=GEOMETRIC_ITEM_SPECIFIC_USAGE('','',#94,#90,#68);
#100=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.02),#10);
#101=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.01),#10);
#102=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.08),#10);
#103=AXIS2_PLACEMENT_3D('BS_Frame',#38,#45,#46);
#110=CYLINDRICITY_TOLERANCE('Bore_Cylindricity','Main bore cylindricity',#100,#94);
#111=FLATNESS_TOLERANCE('Base_Flatness','Datum A flatness',#101,#91);
#112=SURFACE_PROFILE_TOLERANCE('Overhang_Profile','Freeform rib profile',#102,#103,(#93));
#120=DESCRIPTIVE_REPRESENTATION_ITEM('SurfaceFinish','Ra 0.8 um');
ENDSEC;
END-ISO-10303-21;`;

    const result = await extractStepBrepFeatures(ap242Step, { useOcct: false });
    assert.strictEqual(result.schema, "AP242");
    assert.strictEqual(result.occtUsed, false);
    assert.strictEqual(result.parts.length, 1);

    const part = result.parts[0]!;
    assert.strictEqual(part.partNumber, "DRN-MB-001");
    assert.strictEqual(part.name, "Ti-6Al-4V Motor Bracket");
    assert.deepStrictEqual(part.boundingBoxMm, [90, 70, 45]);
    assert.strictEqual(part.surfaceCounts.cylindrical, 1);
    assert.strictEqual(part.surfaceCounts.planar, 1);
    assert.strictEqual(part.surfaceCounts.bSpline, 1);

    // GD&T overlay extracted
    assert.strictEqual(result.gdtOverlay.datums.length, 1);
    assert.strictEqual(result.gdtOverlay.callouts.length, 3);

    const bore = part.features.find((f) => f.kind === "bore");
    assert.ok(bore, "Expected bore feature from CYLINDRICAL_SURFACE");
    assert.strictEqual(bore.nominalMm, 22);
    assert.strictEqual(bore.sourceEntity, "CYLINDRICAL_SURFACE");
    assert.strictEqual(bore.tolerancePlusMm, 0.01, "Expected 0.02 cylindricity zone mapped to ±0.01 mm");
    assert.strictEqual(bore.targetRoughnessRaUm, 0.8);
    assert.ok(bore.pmiCalloutIds && bore.pmiCalloutIds.length >= 1);

    const freeform = part.features.find((f) => f.kind === "overhang");
    assert.ok(freeform, "Expected overhang/freeform feature from B_SPLINE_SURFACE_WITH_KNOTS");
    assert.strictEqual(freeform.sourceEntity, "B_SPLINE_SURFACE");
    assert.strictEqual(freeform.tolerancePlusMm, 0.04, "Expected 0.08 profile zone mapped to ±0.04 mm");

    const plane = part.features.find((f) => f.kind === "planar_face");
    assert.ok(plane, "Expected planar_face feature from PLANE");
    assert.strictEqual(plane.tolerancePlusMm, 0.005, "Expected 0.01 flatness zone mapped to ±0.005 mm");

    const spec = toManufacturingAssemblySpec(result, { annualVolume: 10000 });
    assert.strictEqual(spec.parts[0]!.materialHint, "Ti-6Al-4V");
    assert.strictEqual(spec.parts[0]!.tightestToleranceMm, 0.005);
    assert.strictEqual(spec.parts[0]!.targetRoughnessRaUm, 0.8);
    assert.strictEqual(spec.targetUnitsPerYear, 10000);
    assert.deepStrictEqual(spec.parts[0]!.boundingBoxMm, [90, 70, 45]);
  });

  it("handles AP242 compiled CSG with PMI end-to-end", async () => {
    const housing = subtract(
      box({ width: 60, height: 40, depth: 20, name: "GearHousing" }),
      cylinder({ radius: 10, height: 24, name: "BearingBore" }),
    );
    const stepText = compileToStep(housing, "GearHousing", {
      schema: "AP242",
      pmi: {
        datums: [{ label: "A", featureName: "BasePlane", anchor: [0, 0, -10], normal: [0, 0, -1] }],
        tolerances: [
          {
            id: "C_BORE_POS",
            name: "BearingBore_Position",
            characteristic: "POSITION_TOLERANCE",
            zoneValue: 0.02,
            datumRefs: ["A"],
            anchor: [10, 0, 0],
          },
        ],
      },
    });

    const result = await extractStepBrepFeatures(stepText);
    assert.strictEqual(result.schema, "AP242");
    assert.strictEqual(result.occtUsed, true);
    assert.strictEqual(result.gdtOverlay.datums.length, 1);
    assert.strictEqual(result.gdtOverlay.callouts.length, 1);

    const bore = result.parts[0]!.features.find((f) => f.kind === "bore");
    assert.ok(bore);
    assert.strictEqual(bore.nominalMm, 20);
    assert.strictEqual(bore.tolerancePlusMm, 0.01);
    assert.ok(bore.pmiCalloutIds?.includes("#" + stepText.match(/#(\d+)=POSITION_TOLERANCE/)?.[1]));
  });

  it("recognizes blind bore depth and conical/toroidal STEP B-Rep entities without duplicating blind floors", async () => {
    const block = box({ width: 30, height: 30, depth: 16, name: "PocketBlock" });
    const blindHole = translate(cylinder({ radius: 5, height: 10, name: "BlindHole" }), [0, 0, 5]);
    const blindStep = compileToStep(subtract(block, blindHole), "BlindPocketPart");

    const blindRes = await extractStepBrepFeatures(blindStep);
    assert.strictEqual(blindRes.occtUsed, true);
    const blindPart = blindRes.parts[0]!;
    const bore = blindPart.features.find((f) => f.kind === "bore");
    assert.ok(bore, "Expected blind bore feature");
    assert.strictEqual(bore.nominalMm, 10);
    assert.ok(
      bore.depthMm !== undefined && Math.abs(bore.depthMm - 8) < 1.5,
      `Expected depth ≈ 8mm, got ${bore.depthMm}`,
    );
    // Blind bore floor should not be emitted as a redundant pocket
    assert.strictEqual(blindPart.features.filter((f) => f.kind === "pocket").length, 0);

    // Conical + Toroidal STEP surface fallback
    const coneTorusStep = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Cone Torus'),'2;1');
FILE_NAME('cone_torus.stp','2026-12-05T00:00:00Z',('A'),('B'),'C','D','');
FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));
ENDSEC;
DATA;
#10=PRODUCT('CT-01','Conical Shaft','',());
#11=CARTESIAN_POINT('P0',(0.0,0.0,0.0));
#12=CARTESIAN_POINT('P1',(40.0,40.0,30.0));
#13=DIRECTION('Z',(0.0,0.0,1.0));
#14=DIRECTION('X',(1.0,0.0,0.0));
#15=AXIS2_PLACEMENT_3D('F1',#11,#13,#14);
#16=CONICAL_SURFACE('Taper',#15,8.0,0.2);
#17=TOROIDAL_SURFACE('FilletRing',#15,20.0,3.0);
ENDSEC;
END-ISO-10303-21;`;
    const ctRes = await extractStepBrepFeatures(coneTorusStep, { useOcct: false });
    assert.strictEqual(ctRes.parts[0]!.surfaceCounts.conical, 1);
    assert.strictEqual(ctRes.parts[0]!.surfaceCounts.toroidal, 1);
    assert.ok(ctRes.parts[0]!.features.some((f) => f.sourceEntity === "CONICAL_SURFACE" && f.nominalMm === 16));
    assert.ok(ctRes.parts[0]!.features.some((f) => f.sourceEntity === "TOROIDAL_SURFACE" && f.nominalMm === 40));
  });
});
