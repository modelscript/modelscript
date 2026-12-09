// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { extractStepNcMachiningProgram, isStepNcContent } from "../src/index.js";

describe("STEP-NC (ISO 10303-238 / ISO 14649) machining extractor", () => {
  test("isStepNcContent detects AP238 / ISO-14649 files and rejects plain AP214 B-Rep STEP", () => {
    const ap214Brep = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Housing Project Assembly'),'2;1');
FILE_NAME('housing.stp','2026-12-01T00:00:00',('Eng'),('Org'),'Pre','CAD','Auth');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));
ENDSEC;
DATA;
#10 = CARTESIAN_POINT('',(0.0,0.0,0.0));
#20 = DIRECTION('',(0.0,0.0,1.0));
#30 = AXIS2_PLACEMENT_3D('',#10,#20,$);
#40 = BLOCK('B',#30,50.0,50.0,20.0);
ENDSEC;
END-ISO-10303-21;
`;
    assert.equal(isStepNcContent(ap214Brep), false);

    assert.equal(
      isStepNcContent("ISO-10303-21;HEADER;FILE_SCHEMA(('AP238_STEP_NC'));ENDSEC;DATA;ENDSEC;END-ISO-10303-21;"),
      true,
    );
    assert.equal(
      isStepNcContent("ISO-10303-21;HEADER;FILE_SCHEMA(('ISO-14649_MILLING'));ENDSEC;DATA;ENDSEC;END-ISO-10303-21;"),
      true,
    );
    assert.equal(isStepNcContent("DATA;\n#1 = PROJECT('PART1', #2, (#3), $, $, $);\nENDSEC;"), true);
    assert.equal(isStepNcContent("DATA;\n#1 = MACHINING_WORKINGSTEP('WS1', #2, #3, #4, $);\nENDSEC;"), true);
    assert.equal(isStepNcContent("DATA;\n#1 = MILLING_CUTTING_TOOL('T1', #2, (#3), 60.0);\nENDSEC;"), true);
    assert.equal(isStepNcContent("DATA;\n#1 = MACHINING_PROCESS('P1', (#2));\nENDSEC;"), true);
    assert.equal(isStepNcContent("DATA;\n#1 = CUTTER_LOCATION_TRAJECTORY('CL1', #2, $, $, $, $);\nENDSEC;"), true);
  });

  test("extracts explicit-toolpath STEP-NC program with BLOCK, MILLING_CUTTING_TOOL, POLYLINE, and WORKINGSTEP", () => {
    const explicitStepNc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ISO 14649 explicit CL path'),'2;1');
FILE_NAME('plate.stpnc','2026-12-01T00:00:00',('CAM'),('ModelScript'),'','','');
FILE_SCHEMA(('AP238'));
ENDSEC;
DATA;
/* Stock and workpiece setup */
#10 = CARTESIAN_POINT('StockOrigin',(0.0,0.0,0.0));
#11 = DIRECTION('',(0.0,0.0,1.0));
#12 = DIRECTION('',(1.0,0.0,0.0));
#13 = AXIS2_PLACEMENT_3D('StockPlace',#10,#11,#12);
#14 = BLOCK('RawBlock',#13,120.0,80.0,25.0);
#15 = MATERIAL('ISO','Aluminum 6061-T6',$);
#16 = WORKPIECE('PlateWP',#15,0.01,#14,$,$,$);

/* Tool definition: 12mm flat endmill with 30mm flute length */
#20 = TOOL_DIMENSION(12.0,$,$,30.0,0.5,$,$);
#21 = ENDMILL(#20,4,.RIGHT.,.F.,$);
#22 = MILLING_CUTTING_TOOL('T1_EM12',#21,($),75.0);

/* Security plane and explicit trajectory */
#30 = CARTESIAN_POINT('SecPt',(0.0,0.0,20.0));
#31 = AXIS2_PLACEMENT_3D('SecPlace',#30,#11,#12);
#32 = PLANE('SecPlane',#31);

#40 = CARTESIAN_POINT('P1',(15.0,15.0,-4.0));
#41 = CARTESIAN_POINT('P2',(105.0,15.0,-4.0));
#42 = CARTESIAN_POINT('P3',(105.0,65.0,-4.0));
#43 = CARTESIAN_POINT('P4',(15.0,65.0,-4.0));
#44 = CARTESIAN_POINT('P5',(15.0,15.0,-4.0));
#45 = POLYLINE('ContourPath',(#40,#41,#42,#43,#44));
#46 = CUTTER_LOCATION_TRAJECTORY('CL_Contour',#45,$,$,$,$);
#47 = TOOLPATH_LIST((#46));
#48 = MILLING_TECHNOLOGY(850.0,.TCP.,9000.0,$,0.08,.F.,.F.,.F.,$);
#49 = CONTOUR_PARALLEL('ContourOp',20.0,$,#22,#48,$,(#47),$,$);
#50 = MACHINING_WORKINGSTEP('WS_Contour_Mill',#32,$,#49,$);
#51 = WORKPLAN('MainPlan',(#50),$,$,$);
#52 = PROJECT('Bracket_Plate',#51,(#16),$,$,$);
ENDSEC;
END-ISO-10303-21;
`;

    assert.equal(isStepNcContent(explicitStepNc), true);
    const prog = extractStepNcMachiningProgram(explicitStepNc);

    assert.equal(prog.name, "Bracket_Plate");
    assert.equal(prog.format, "step-nc");
    assert.equal(prog.units, "mm");
    assert.deepEqual(prog.stock.min, [0, 0, -25]);
    assert.deepEqual(prog.stock.max, [120, 80, 0]);
    assert.equal(prog.stock.material, "Aluminum 6061-T6");

    const tool = prog.tools[1];
    assert.ok(tool);
    assert.equal(tool.name, "T1_EM12");
    assert.equal(tool.type, "flat");
    assert.equal(tool.diameter, 12);
    assert.equal(tool.fluteLength, 30);
    assert.equal(tool.cornerRadius, 0.5);

    const kinds = prog.segments.map((s) => s.kind);
    assert.ok(kinds.includes("rapid"), "should emit rapid approach/retract");
    assert.ok(kinds.includes("plunge"), "should emit plunge move");
    assert.ok(kinds.includes("cut"), "should emit cut segments");

    const cuts = prog.segments.filter((s) => s.kind === "cut");
    assert.equal(cuts.length, 4);
    assert.deepEqual(cuts[0]!.start, [15, 15, -4]);
    assert.deepEqual(cuts[0]!.end, [105, 15, -4]);
    assert.deepEqual(cuts[3]!.end, [15, 15, -4]);
    assert.equal(cuts[0]!.opLabel, "WS_Contour_Mill");
    assert.equal(cuts[0]!.toolId, 1);
    assert.equal(cuts[0]!.feedRate, 850);
    assert.equal(cuts[0]!.spindleRpm, 9000);
    assert.ok(cuts[0]!.sourceLine !== undefined && cuts[0]!.sourceLine > 0);
  });

  test("synthesizes 2.5D raster, pocket, slot, and hole passes for feature-based STEP-NC without explicit polylines", () => {
    const featureStepNc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ISO 14649 feature-based milling'),'2;1');
FILE_SCHEMA(('ISO-14649'));
ENDSEC;
DATA;
#1 = CARTESIAN_POINT('',(0.0,0.0,0.0));
#2 = DIRECTION('',(0.0,0.0,1.0));
#3 = DIRECTION('',(1.0,0.0,0.0));
#4 = AXIS2_PLACEMENT_3D('WP_Origin',#1,#2,#3);
#5 = BLOCK('Billet',#4,100.0,80.0,30.0);
#6 = WORKPIECE('FeatureBlock',$,0.02,#5,$,$,$);

#10 = TOOL_DIMENSION(10.0,$,$,25.0,$,$,$);
#11 = ENDMILL(#10,4,.RIGHT.,.F.,$);
#12 = MILLING_CUTTING_TOOL('EM10',#11,($),70.0);

#13 = TOOL_DIMENSION(8.0,118.0,$,40.0,$,$,$);
#14 = TWIST_DRILL(#13,2,.RIGHT.,.F.,$);
#15 = MILLING_CUTTING_TOOL('DRILL8',#14,($),80.0);

#20 = CARTESIAN_POINT('',(0.0,0.0,25.0));
#21 = AXIS2_PLACEMENT_3D('',#20,#2,#3);
#22 = PLANE('SecPlane',#21);

/* 1. Planar facing across top (0..100, 0..80), depth 2mm */
#30 = CARTESIAN_POINT('FaceOrigin',(0.0,0.0,0.0));
#31 = AXIS2_PLACEMENT_3D('',#30,#2,#3);
#32 = TOLERANCED_LENGTH_MEASURE(2.0,$);
#33 = LINEAR_PATH('',#31,100.0,#3);
#34 = LINEAR_PROFILE('',#31,80.0);
#35 = PLANAR_FACE('TopFace',#6,(#36),#31,#32,#33,#34,$);
#36 = PLANE_FINISH_MILLING('FaceOp',15.0,$,#12,$,$,$,$,$);
#37 = MACHINING_WORKINGSTEP('WS_Face_Top',#22,#35,#36,$);

/* 2. Closed rectangular pocket at (20, 15, -2), 50x40mm, depth 8mm */
#40 = CARTESIAN_POINT('PocketOrigin',(20.0,15.0,-2.0));
#41 = AXIS2_PLACEMENT_3D('',#40,#2,#3);
#42 = RECTANGULAR_CLOSED_PROFILE(#41,50.0,40.0);
#43 = CLOSED_POCKET('CenterPocket',#6,(#44),#41,8.0,#42,$,$,$);
#44 = POCKET_ROUGH_MILLING('PocketOp',15.0,$,#12,$,$,$,$,$);
#45 = MACHINING_WORKINGSTEP('WS_Rough_Pocket',#22,#43,#44,$);

/* 3. Round hole (drilled 8mm) at (85, 65, -2), depth 15mm */
#50 = CARTESIAN_POINT('HoleCenter',(85.0,65.0,-2.0));
#51 = AXIS2_PLACEMENT_3D('',#50,#2,#3);
#52 = ROUND_HOLE('MountHole',#6,(#53),#51,15.0,8.0,$,$);
#53 = DRILLING('DrillOp',15.0,$,#15,$,$,$,$,$);
#54 = MACHINING_WORKINGSTEP('WS_Drill_Hole',#22,#52,#53,$);

/* 4. Round bore (helically milled 20mm with 10mm endmill) at (85, 20, -2), depth 10mm */
#55 = CARTESIAN_POINT('BoreCenter',(85.0,20.0,-2.0));
#56 = AXIS2_PLACEMENT_3D('',#55,#2,#3);
#57 = ROUND_HOLE('CenterBore',#6,(#58),#56,10.0,20.0,$,$);
#58 = BOTTOM_AND_SIDE_FINISH_MILLING('BoreOp',15.0,$,#12,$,$,$,$,$);
#59 = MACHINING_WORKINGSTEP('WS_Helix_Bore',#22,#57,#58,$);

/* 5. Slot at (10, 70, -2), length 60mm, width 14mm, depth 4mm */
#60 = CARTESIAN_POINT('SlotStart',(10.0,70.0,-2.0));
#61 = AXIS2_PLACEMENT_3D('',#60,#2,#3);
#62 = LINEAR_PATH('',#61,60.0,#3);
#63 = SQUARE_U_PROFILE('',#61,14.0,$);
#64 = SLOT('KeySlot',#6,(#65),#61,4.0,#62,#63,$);
#65 = SLOT_MILLING('SlotOp',15.0,$,#12,$,$,$,$,$);
#66 = MACHINING_WORKINGSTEP('WS_Mill_Slot',#22,#64,#65,$);

#70 = WORKPLAN('FullPlan',(#37,#45,#54,#59,#66),$,$,$);
#71 = PROJECT('FeaturePart',#70,(#6),$,$,$);
ENDSEC;
END-ISO-10303-21;
`;

    const prog = extractStepNcMachiningProgram(featureStepNc, { stepOverRatio: 0.6 });
    assert.equal(prog.name, "FeaturePart");
    assert.equal(Object.keys(prog.tools).length, 2);
    assert.equal(prog.tools[1]!.type, "flat");
    assert.equal(prog.tools[2]!.type, "drill");
    assert.equal(prog.tools[2]!.diameter, 8);

    const faceCuts = prog.segments.filter((s) => s.opLabel === "WS_Face_Top" && s.kind === "cut");
    assert.ok(faceCuts.length >= 6, `Expected multi-row raster cuts for PLANAR_FACE, got ${faceCuts.length}`);
    assert.ok(faceCuts.every((s) => Math.abs(s.end[2] - -2) < 1e-6));

    const pocketCuts = prog.segments.filter((s) => s.opLabel === "WS_Rough_Pocket" && s.kind === "cut");
    assert.ok(
      pocketCuts.length >= 10,
      `Expected multi-pass raster+contour cuts for CLOSED_POCKET, got ${pocketCuts.length}`,
    );
    for (const seg of pocketCuts) {
      assert.ok(seg.start[0] >= 20 && seg.end[0] <= 70, "Pocket toolpath X should stay inside [20, 70]");
      assert.ok(seg.start[1] >= 15 && seg.end[1] <= 55, "Pocket toolpath Y should stay inside [15, 55]");
      assert.ok(seg.end[2] < -2 && seg.end[2] >= -10.001, "Pocket toolpath Z should descend from -2 to -10");
    }

    const drillSegs = prog.segments.filter((s) => s.opLabel === "WS_Drill_Hole");
    const drillPlunge = drillSegs.find((s) => s.kind === "plunge");
    const drillCut = drillSegs.find((s) => s.kind === "cut");
    assert.ok(drillPlunge);
    assert.ok(drillCut);
    assert.equal(drillCut.toolId, 2);
    assert.deepEqual(drillPlunge.end, [85, 65, -2]);
    assert.deepEqual(drillCut.end, [85, 65, -17]);

    const boreCuts = prog.segments.filter((s) => s.opLabel === "WS_Helix_Bore" && s.kind === "cut");
    assert.ok(boreCuts.length >= 16, "20mm bore with 10mm tool should synthesize helical interpolation cuts");
    const minBoreZ = Math.min(...boreCuts.map((s) => s.end[2]));
    assert.ok(Math.abs(minBoreZ - -12) < 1e-6);

    const slotCuts = prog.segments.filter((s) => s.opLabel === "WS_Mill_Slot" && s.kind === "cut");
    assert.ok(slotCuts.length >= 2, "14mm wide slot with 10mm tool should synthesize multi-pass slotting cuts");
  });

  test("infers stock with defaultStockMarginMm when BLOCK is absent", () => {
    const noBlockStepNc = `ISO-10303-21;
DATA;
#1 = CARTESIAN_POINT('',(10.0,10.0,-5.0));
#2 = CARTESIAN_POINT('',(50.0,30.0,-5.0));
#3 = POLYLINE('Cut',(#1,#2));
#4 = CUTTER_LOCATION_TRAJECTORY('CL',#3,$,$,$,$);
ENDSEC;
`;
    const prog = extractStepNcMachiningProgram(noBlockStepNc, { defaultStockMarginMm: 10 });
    // Default tool diameter 10 => radius 5 + margin 10 => pad 15 around [10..50, 10..30]
    assert.deepEqual(prog.stock.min.slice(0, 2), [-5, -5]);
    assert.deepEqual(prog.stock.max.slice(0, 2), [65, 45]);
    assert.ok(prog.stock.min[2] <= -5);
  });
});
