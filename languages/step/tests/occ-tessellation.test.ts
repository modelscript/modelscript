// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { tessellateStepWithOcct } from "../src/occt-tessellator.js";

describe("STEP B-Rep Face Loop & Analytic/NURBS Surface Tessellation (OCCT)", () => {
  it("traverses B-Rep faces with FACE_OUTER_BOUND / FACE_BOUND -> EDGE_LOOP -> ORIENTED_EDGE -> EDGE_CURVE -> VERTEX_POINT -> CARTESIAN_POINT", async () => {
    const stepText = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('B-Rep Plate With Hole'), '2;1');
FILE_NAME('plate.step', '2026-10-30', ('ModelScript'), ('ModelScript'), '', '', '');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#1 = APPLICATION_CONTEXT('automotive design');
#2 = PRODUCT_CONTEXT('',#1,'mechanical');
#3 = PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');
#4 = PRODUCT('PLATE','PerforatedPlate','',(#2));
#5 = PRODUCT_DEFINITION_FORMATION('1','',#4);
#6 = PRODUCT_DEFINITION('design','',#5,#3);
#7 = PRODUCT_DEFINITION_SHAPE('','',#6);
#8 = ( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) );
#9 = ( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#8)) REPRESENTATION_CONTEXT('3D','3D') );

#100 = CARTESIAN_POINT('Origin', (0.0, 0.0, 0.0));
#101 = DIRECTION('Z', (0.0, 0.0, 1.0));
#102 = DIRECTION('X', (1.0, 0.0, 0.0));
#103 = DIRECTION('Y', (0.0, 1.0, 0.0));
#104 = AXIS2_PLACEMENT_3D('PlaneFrame', #100, #101, #102);
#105 = PLANE('TopPlane', #104);

#110 = VECTOR('VX', #102, 1.0);
#111 = VECTOR('VY', #103, 1.0);

/* Outer square vertices (10x10) */
#10 = CARTESIAN_POINT('P0', (0.0, 0.0, 0.0));
#11 = CARTESIAN_POINT('P1', (10.0, 0.0, 0.0));
#12 = CARTESIAN_POINT('P2', (10.0, 10.0, 0.0));
#13 = CARTESIAN_POINT('P3', (0.0, 10.0, 0.0));
#20 = VERTEX_POINT('V0', #10);
#21 = VERTEX_POINT('V1', #11);
#22 = VERTEX_POINT('V2', #12);
#23 = VERTEX_POINT('V3', #13);

#30 = LINE('L0', #10, #110);
#31 = LINE('L1', #11, #111);
#32 = LINE('L2', #13, #110);
#33 = LINE('L3', #10, #111);
#34 = EDGE_CURVE('E0', #20, #21, #30, .T.);
#35 = EDGE_CURVE('E1', #21, #22, #31, .T.);
#36 = EDGE_CURVE('E2', #22, #23, #32, .F.);
#37 = EDGE_CURVE('E3', #23, #20, #33, .F.);

#40 = ORIENTED_EDGE('OE0', *, *, #34, .T.);
#41 = ORIENTED_EDGE('OE1', *, *, #35, .T.);
#42 = ORIENTED_EDGE('OE2', *, *, #36, .T.);
#43 = ORIENTED_EDGE('OE3', *, *, #37, .T.);
#44 = EDGE_LOOP('OuterLoop', (#40, #41, #42, #43));
#45 = FACE_OUTER_BOUND('OuterBound', #44, .T.);

/* Inner square hole (3..7 x 3..7) */
#50 = CARTESIAN_POINT('H0', (3.0, 3.0, 0.0));
#51 = CARTESIAN_POINT('H1', (7.0, 3.0, 0.0));
#52 = CARTESIAN_POINT('H2', (7.0, 7.0, 0.0));
#53 = CARTESIAN_POINT('H3', (3.0, 7.0, 0.0));
#54 = VERTEX_POINT('HV0', #50);
#55 = VERTEX_POINT('HV1', #51);
#56 = VERTEX_POINT('HV2', #52);
#57 = VERTEX_POINT('HV3', #53);
#60 = LINE('HL0', #50, #110);
#61 = LINE('HL1', #51, #111);
#62 = LINE('HL2', #53, #110);
#63 = LINE('HL3', #50, #111);
#64 = EDGE_CURVE('HE0', #54, #55, #60, .T.);
#65 = EDGE_CURVE('HE1', #55, #56, #61, .T.);
#66 = EDGE_CURVE('HE2', #56, #57, #62, .F.);
#67 = EDGE_CURVE('HE3', #57, #54, #63, .F.);
#70 = ORIENTED_EDGE('HOE0', *, *, #64, .F.);
#71 = ORIENTED_EDGE('HOE1', *, *, #67, .F.);
#72 = ORIENTED_EDGE('HOE2', *, *, #66, .F.);
#73 = ORIENTED_EDGE('HOE3', *, *, #65, .F.);
#74 = EDGE_LOOP('InnerLoop', (#73, #72, #71, #70));
#75 = FACE_BOUND('InnerBound', #74, .T.);

#80 = ADVANCED_FACE('TopFaceWithHole', (#45, #75), #105, .T.);
#81 = OPEN_SHELL('MainShell', (#80));
#82 = SHELL_BASED_SURFACE_MODEL('PerforatedPlate', (#81));
#83 = MANIFOLD_SURFACE_SHAPE_REPRESENTATION('PlateRep', (#82), #9);
#84 = SHAPE_DEFINITION_REPRESENTATION(#7, #83);
ENDSEC;
END-ISO-10303-21;`;

    const mesh = await tessellateStepWithOcct(stepText);
    assert.strictEqual(mesh.name, "PerforatedPlate");
    assert.strictEqual(mesh.faceCount, 1);
    assert.ok(mesh.triangleCount >= 6, `Expected >= 6 triangles for square with hole, got ${mesh.triangleCount}`);
    assert.strictEqual(mesh.boundingBox.min[0], 0);
    assert.strictEqual(mesh.boundingBox.max[0], 10);
    assert.strictEqual(mesh.boundingBox.max[1], 10);
  });

  it("tessellates CYLINDRICAL_SURFACE, SPHERICAL_SURFACE, and TOROIDAL_SURFACE patches", async () => {
    const stepText = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Curved Surfaces'), '2;1');
FILE_NAME('curved.step', '2026-10-30', ('ModelScript'), ('ModelScript'), '', '', '');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#1 = APPLICATION_CONTEXT('automotive design');
#2 = PRODUCT_CONTEXT('',#1,'mechanical');
#3 = PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');
#4 = PRODUCT('CURVED','CurvedSolid','',(#2));
#5 = PRODUCT_DEFINITION_FORMATION('1','',#4);
#6 = PRODUCT_DEFINITION('design','',#5,#3);
#7 = PRODUCT_DEFINITION_SHAPE('','',#6);
#8 = ( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) );
#9 = ( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#8)) REPRESENTATION_CONTEXT('3D','3D') );

#10 = CARTESIAN_POINT('Origin', (0.0, 0.0, 0.0));
#11 = CARTESIAN_POINT('TopOrigin', (0.0, 0.0, 12.0));
#12 = DIRECTION('Z', (0.0, 0.0, 1.0));
#13 = DIRECTION('X', (1.0, 0.0, 0.0));
#14 = AXIS2_PLACEMENT_3D('AxisBot', #10, #12, #13);
#15 = AXIS2_PLACEMENT_3D('AxisTop', #11, #12, #13);

#20 = CYLINDRICAL_SURFACE('CylSurf', #14, 5.0);
#21 = PLANE('BotPlane', #14);
#22 = PLANE('TopPlane', #15);
#23 = CIRCLE('BotCirc', #14, 5.0);
#24 = CIRCLE('TopCirc', #15, 5.0);
#25 = CARTESIAN_POINT('CB', (5.0, 0.0, 0.0));
#26 = CARTESIAN_POINT('CT', (5.0, 0.0, 12.0));
#27 = VERTEX_POINT('VB', #25);
#28 = VERTEX_POINT('VT', #26);
#29 = EDGE_CURVE('ECB', #27, #27, #23, .T.);
#30 = EDGE_CURVE('ECT', #28, #28, #24, .T.);
#31 = ORIENTED_EDGE('', *, *, #29, .T.);
#32 = ORIENTED_EDGE('', *, *, #29, .F.);
#33 = ORIENTED_EDGE('', *, *, #30, .T.);
#34 = ORIENTED_EDGE('', *, *, #30, .F.);
#35 = EDGE_LOOP('', (#32));
#36 = EDGE_LOOP('', (#33));
#37 = EDGE_LOOP('', (#31));
#38 = EDGE_LOOP('', (#34));
#39 = FACE_OUTER_BOUND('', #35, .T.);
#40 = FACE_OUTER_BOUND('', #36, .T.);
#41 = FACE_OUTER_BOUND('', #37, .T.);
#42 = FACE_BOUND('', #38, .T.);
#43 = ADVANCED_FACE('BotFace', (#39), #21, .F.);
#44 = ADVANCED_FACE('TopFace', (#40), #22, .T.);
#45 = ADVANCED_FACE('CylFace', (#41, #42), #20, .T.);
#46 = CLOSED_SHELL('CylShell', (#43, #44, #45));
#47 = MANIFOLD_SOLID_BREP('CylSolid', #46);

#50 = CARTESIAN_POINT('SphOrigin', (20.0, 0.0, 0.0));
#51 = AXIS2_PLACEMENT_3D('SphAxis', #50, #12, #13);
#52 = SPHERICAL_SURFACE('SphSurf', #51, 5.0);
#53 = ADVANCED_FACE('SphFace', (), #52, .T.);
#54 = CLOSED_SHELL('SphShell', (#53));
#55 = MANIFOLD_SOLID_BREP('SphSolid', #54);

#60 = CARTESIAN_POINT('TorOrigin', (40.0, 0.0, 0.0));
#61 = AXIS2_PLACEMENT_3D('TorAxis', #60, #12, #13);
#62 = TOROIDAL_SURFACE('TorSurf', #61, 10.0, 2.0);
#63 = ADVANCED_FACE('TorFace', (), #62, .T.);
#64 = CLOSED_SHELL('TorShell', (#63));
#65 = MANIFOLD_SOLID_BREP('TorSolid', #64);

#70 = ADVANCED_BREP_SHAPE_REPRESENTATION('CurvedRep', (#47, #55, #65), #9);
#71 = SHAPE_DEFINITION_REPRESENTATION(#7, #70);
ENDSEC;
END-ISO-10303-21;`;

    const mesh = await tessellateStepWithOcct(stepText, { segments: 16 });
    assert.ok(mesh.faceCount >= 3);
    assert.ok(mesh.surfaceTypes.includes("CYLINDRICAL_SURFACE"));
    assert.ok(mesh.surfaceTypes.includes("SPHERICAL_SURFACE"));
    assert.ok(mesh.surfaceTypes.includes("TOROIDAL_SURFACE"));
    assert.ok(mesh.triangleCount > 100);
  });

  it("evaluates tensor-product B_SPLINE_SURFACE_WITH_KNOTS control point grids", async () => {
    const stepText = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('NURBS Patch'), '2;1');
FILE_NAME('nurbs.step', '2026-10-30', ('ModelScript'), ('ModelScript'), '', '', '');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#1 = APPLICATION_CONTEXT('automotive design');
#2 = PRODUCT_CONTEXT('',#1,'mechanical');
#3 = PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');
#4 = PRODUCT('NURBS','SplineSolid','',(#2));
#5 = PRODUCT_DEFINITION_FORMATION('1','',#4);
#6 = PRODUCT_DEFINITION('design','',#5,#3);
#7 = PRODUCT_DEFINITION_SHAPE('','',#6);
#8 = ( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) );
#9 = ( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#8)) REPRESENTATION_CONTEXT('3D','3D') );

#10 = CARTESIAN_POINT('P00', (0.0, 0.0, 0.0));
#11 = CARTESIAN_POINT('P01', (0.0, 5.0, 2.0));
#12 = CARTESIAN_POINT('P02', (0.0, 10.0, 0.0));
#13 = CARTESIAN_POINT('P10', (5.0, 0.0, 2.0));
#14 = CARTESIAN_POINT('P11', (5.0, 5.0, 6.0));
#15 = CARTESIAN_POINT('P12', (5.0, 10.0, 2.0));
#16 = CARTESIAN_POINT('P20', (10.0, 0.0, 0.0));
#17 = CARTESIAN_POINT('P21', (10.0, 5.0, 2.0));
#18 = CARTESIAN_POINT('P22', (10.0, 10.0, 0.0));

#20 = B_SPLINE_SURFACE_WITH_KNOTS('DomePatch', 2, 2, ((#10, #11, #12), (#13, #14, #15), (#16, #17, #18)), .UNSPECIFIED., .F., .F., .F., (3, 3), (3, 3), (0.0, 1.0), (0.0, 1.0), .UNSPECIFIED.);
#23 = ADVANCED_FACE('SplineFace', (), #20, .T.);
#24 = OPEN_SHELL('SplineShell', (#23));
#25 = SHELL_BASED_SURFACE_MODEL('SplineSurf', (#24));
#26 = MANIFOLD_SURFACE_SHAPE_REPRESENTATION('NurbsRep', (#25), #9);
#27 = SHAPE_DEFINITION_REPRESENTATION(#7, #26);
ENDSEC;
END-ISO-10303-21;`;

    const mesh = await tessellateStepWithOcct(stepText, { segments: 16 });
    assert.strictEqual(mesh.faceCount, 1);
    assert.ok(mesh.surfaceTypes.includes("B_SPLINE_SURFACE_WITH_KNOTS"));
    assert.ok(mesh.triangleCount >= 32);
    // Peak of quadratic Bezier dome at (0.5, 0.5) should have Z > 1.5
    assert.ok(mesh.boundingBox.max[2] > 1.5, `Expected dome Z peak > 1.5, got ${mesh.boundingBox.max[2]}`);
  });
});
