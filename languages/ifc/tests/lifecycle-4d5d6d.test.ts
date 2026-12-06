// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { indexIfcDocument } from "../src/indexing.js";
import { analyzeIfc4dSchedule, computeIfc5dCostTakeoff, computeIfc6dWholeLifeCarbon } from "../src/lifecycle/index.js";
import { compileIfcDocument } from "../src/tessellator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const simpleBuildingIfc = fs.readFileSync(path.resolve(__dirname, "../examples/simple-building.ifc"), "utf8");

const EXPLICIT_4D_5D_6D_IFC = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('lifecycle-test.ifc','2026-12-06T08:00:00',('ModelScript'),('ModelScript AEC'),'IfcEngine 4.0','ModelScript','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0Proj00000000000000001',#2,'LifecycleProject',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'Engineer','ModelScript',$,$,$,$,$);
#5=IFCORGANIZATION($,'ModelScript AEC',$,$,$);
#6=IFCAPPLICATION(#5,'1.0','ModelScript','MSX-IFC');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#14=IFCDIRECTION((1.,0.,0.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19,#190));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#190=IFCMONETARYUNIT('EUR');
#20=IFCSITE('1Site00000000000000001',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('2Bldg00000000000000001',#2,'Building',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('3Stry00000000000000001',#2,'Level 0',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#30=IFCRELAGGREGATES('4Agg010000000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('4Agg020000000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('4Agg030000000000000003',#2,$,$,#22,(#24));

#40=IFCSPACE('5Spc010000000000000001',#2,'Zone_A',$,$,#41,#42,'Zone A',.ELEMENT.,.INTERNAL.,0.0);
#41=IFCLOCALPLACEMENT(#25,#43);
#43=IFCAXIS2PLACEMENT3D(#44,$,$);
#44=IFCCARTESIANPOINT((5.0,5.0,0.0));
#42=IFCPRODUCTDEFINITIONSHAPE($,$,(#45));
#45=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#46));
#46=IFCEXTRUDEDAREASOLID(#47,#11,#13,3.0);
#47=IFCRECTANGLEPROFILEDEF(.AREA.,'ZoneAProf',#48,10.0,10.0);
#48=IFCAXIS2PLACEMENT2D(#49,$);
#49=IFCCARTESIANPOINT((0.,0.));
#33=IFCRELAGGREGATES('4Agg040000000000000004',#2,$,$,#24,(#40));
#400=IFCELEMENTQUANTITY('5QtoSpc0000000000000001',#2,'Qto_SpaceBaseQuantities',$,'BaseQuantities',(#401,#402,#403));
#401=IFCQUANTITYAREA('NetFloorArea',$,$,100.0,$);
#402=IFCQUANTITYVOLUME('GrossVolume',$,$,300.0,$);
#403=IFCQUANTITYLENGTH('Height',$,$,3.0,$);
#404=IFCRELDEFINESBYPROPERTIES('5RelQtoSpc000000000001',#2,$,$,(#40),#400);

#100=IFCSLAB('6Slab00000000000000001',#2,'FoundationSlab',$,$,#101,#102,'S-01',.FLOOR.);
#101=IFCLOCALPLACEMENT(#25,#103);
#103=IFCAXIS2PLACEMENT3D(#104,$,$);
#104=IFCCARTESIANPOINT((5.0,5.0,-0.25));
#102=IFCPRODUCTDEFINITIONSHAPE($,$,(#105));
#105=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#106));
#106=IFCEXTRUDEDAREASOLID(#107,#11,#13,0.25);
#107=IFCRECTANGLEPROFILEDEF(.AREA.,'SlabProf',#48,10.0,10.0);

#110=IFCWALL('6Wall00000000000000001',#2,'CompositeWall',$,$,#111,#112,'W-01',.STANDARD.);
#111=IFCLOCALPLACEMENT(#25,#113);
#113=IFCAXIS2PLACEMENT3D(#114,$,$);
#114=IFCCARTESIANPOINT((5.0,2.0,0.0));
#112=IFCPRODUCTDEFINITIONSHAPE($,$,(#115));
#115=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#116));
#116=IFCEXTRUDEDAREASOLID(#117,#11,#13,3.0);
#117=IFCRECTANGLEPROFILEDEF(.AREA.,'WallProf',#48,8.0,0.3);

#120=IFCBEAM('6Beam00000000000000001',#2,'SteelGirder',$,$,#121,#122,'B-01',.BEAM.);
#121=IFCLOCALPLACEMENT(#25,#123);
#123=IFCAXIS2PLACEMENT3D(#124,$,$);
#124=IFCCARTESIANPOINT((5.0,2.0,1.5));
#122=IFCPRODUCTDEFINITIONSHAPE($,$,(#125));
#125=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#126));
#126=IFCEXTRUDEDAREASOLID(#127,#11,#13,0.4);
#127=IFCRECTANGLEPROFILEDEF(.AREA.,'BeamProf',#48,6.0,0.4);

#130=IFCDUCTSEGMENT('6Duct00000000000000001',#2,'MainSupplyDuct',$,$,#131,#132,'D-01',.RIGIDSEGMENT.);
#131=IFCLOCALPLACEMENT(#25,#133);
#133=IFCAXIS2PLACEMENT3D(#134,$,$);
#134=IFCCARTESIANPOINT((5.0,2.0,1.5));
#132=IFCPRODUCTDEFINITIONSHAPE($,$,(#135));
#135=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#136));
#136=IFCEXTRUDEDAREASOLID(#137,#11,#14,5.0);
#137=IFCRECTANGLEPROFILEDEF(.AREA.,'DuctProf',#48,0.5,0.5);

#140=IFCWINDOW('6Win000000000000000001',#2,'FacadeWindow',$,$,#141,#142,'WN-01',2.0,3.0,.WINDOW.,.SINGLE_PANEL.,$);
#141=IFCLOCALPLACEMENT(#25,#143);
#143=IFCAXIS2PLACEMENT3D(#144,$,$);
#144=IFCCARTESIANPOINT((2.0,0.0,0.8));
#142=IFCPRODUCTDEFINITIONSHAPE($,$,(#145));
#145=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#146));
#146=IFCEXTRUDEDAREASOLID(#147,#11,#13,2.0);
#147=IFCRECTANGLEPROFILEDEF(.AREA.,'WinProf',#48,3.0,0.05);

#195=IFCRELCONTAINEDINSPATIALSTRUCTURE('6RelContain00000000001',#2,$,$,(#100,#110,#120,#130,#140),#24);

#200=IFCPROPERTYSET('7PsetWall00000000000001',#2,'Pset_WallCommon',$,(#201));
#201=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(0.25),$);
#202=IFCRELDEFINESBYPROPERTIES('7RelPropWall0000000001',#2,$,$,(#110),#200);
#205=IFCRELSPACEBOUNDARY('7SB0100000000000000001',#2,$,$,#40,#110,$,.PHYSICAL.,.EXTERNAL.);
#206=IFCRELSPACEBOUNDARY('7SB0200000000000000002',#2,$,$,#40,#140,$,.PHYSICAL.,.EXTERNAL.);

#300=IFCMATERIAL('Reinforced Concrete',$,'Concrete');
#301=IFCMATERIAL('Mineral Wool Insulation',$,'Insulation');
#302=IFCMATERIAL('Gypsum Plasterboard',$,'Gypsum');
#303=IFCMATERIAL('Structural Steel',$,'Steel');
#304=IFCMATERIAL('Double Glazing Glass',$,'Glass');
#305=IFCMATERIAL('Aluminum Frame',$,'Aluminum');
#310=IFCMATERIALLAYER(#300,0.20,.F.,'Core Concrete',$,'Concrete',$);
#311=IFCMATERIALLAYER(#301,0.08,.F.,'Thermal Insulation',$,'Insulation',$);
#312=IFCMATERIALLAYER(#302,0.02,.F.,'Interior Finish',$,'Gypsum',$);
#315=IFCMATERIALLAYERSET((#310,#311,#312),'CompositeWallLayers',$);
#316=IFCMATERIALLAYERSETUSAGE(#315,.AXIS2.,.POSITIVE.,-0.15,$);
#320=IFCRELASSOCIATESMATERIAL('7RelMatWall00000000001',#2,$,$,(#110),#316);
#321=IFCRELASSOCIATESMATERIAL('7RelMatSlab00000000002',#2,$,$,(#100),#300);
#322=IFCRELASSOCIATESMATERIAL('7RelMatBeam00000000003',#2,$,$,(#120),#303);
#323=IFCRELASSOCIATESMATERIAL('7RelMatDuct00000000004',#2,$,$,(#130),#305);
#324=IFCRELASSOCIATESMATERIAL('7RelMatWin000000000005',#2,$,$,(#140),#304);

#500=IFCWORKSCHEDULE('8WS0000000000000000001',#2,'Master Construction Schedule',$,$,'WS-01','2026-01-05T08:00:00',$,'Construction',$,$,'2026-01-05T08:00:00',$,.BASELINE.);
#501=IFCTASKTIME('8TT01',$,$,.WORKTIME.,IFCDURATION('P5D'),$,$,$,$,$,$,$,$,$,$,$,$,$,$,$);
#502=IFCTASKTIME('8TT02',$,$,.WORKTIME.,IFCDURATION('P6D'),$,$,$,$,$,$,$,$,$,$,$,$,$,$,$);
#503=IFCTASKTIME('8TT03',$,$,.WORKTIME.,IFCDURATION('P4D'),$,$,$,$,$,$,$,$,$,$,$,$,$,$,$);
#504=IFCTASKTIME('8TT04',$,$,.WORKTIME.,IFCDURATION('P5D'),$,$,$,$,$,$,$,$,$,$,$,$,$,$,$);
#505=IFCTASKTIME('8TT05',$,$,.WORKTIME.,IFCDURATION('P2D'),$,$,$,$,$,$,$,$,$,$,$,$,$,$,$);

#511=IFCTASK('8Task01000000000000001',#2,'Pour Foundation Slab',$,'Concrete','T-01',$,$,$,.F.,1,#501,.CONSTRUCTION.);
#512=IFCTASK('8Task02000000000000002',#2,'Erect Composite Wall',$,'Masonry','T-02',$,$,$,.F.,1,#502,.CONSTRUCTION.);
#513=IFCTASK('8Task03000000000000003',#2,'Install Steel Girder',$,'Steel','T-03',$,$,$,.F.,1,#503,.CONSTRUCTION.);
#514=IFCTASK('8Task04000000000000004',#2,'Install Supply Ductwork',$,'HVAC','T-04',$,$,$,.F.,1,#504,.INSTALLATION.);
#515=IFCTASK('8Task05000000000000005',#2,'Install Facade Window',$,'Glazing','T-05',$,$,$,.F.,1,#505,.INSTALLATION.);

#520=IFCRELASSIGNSTOCONTROL('8RelWS0000000000000001',#2,$,$,(#511,#512,#513,#514,#515),$,#500);
#521=IFCRELASSIGNSTOPROCESS('8RelP01000000000000001',#2,$,$,(#100),$,#511,$);
#522=IFCRELASSIGNSTOPROCESS('8RelP02000000000000002',#2,$,$,(#110),$,#512,$);
#523=IFCRELASSIGNSTOPROCESS('8RelP03000000000000003',#2,$,$,(#120),$,#513,$);
#524=IFCRELASSIGNSTOPROCESS('8RelP04000000000000004',#2,$,$,(#130),$,#514,$);
#525=IFCRELASSIGNSTOPROCESS('8RelP05000000000000005',#2,$,$,(#140),$,#515,$);

#530=IFCLAGTIME('8Lag01',$,$,IFCDURATION('P1D'),.WORKTIME.);
#531=IFCLAGTIME('8Lag02',$,$,IFCDURATION('P2D'),.WORKTIME.);
#541=IFCRELSEQUENCE('8Seq010000000000000001',#2,$,$,#511,#512,$,.FINISH_START.,$);
#542=IFCRELSEQUENCE('8Seq020000000000000002',#2,$,$,#512,#513,#530,.START_START.,$);
#543=IFCRELSEQUENCE('8Seq030000000000000003',#2,$,$,#512,#514,#531,.START_START.,$);
#544=IFCRELSEQUENCE('8Seq040000000000000004',#2,$,$,#513,#515,$,.FINISH_FINISH.,$);
#545=IFCRELSEQUENCE('8Seq050000000000000005',#2,$,$,#514,#515,$,.FINISH_START.,$);

#601=IFCCOSTVALUE('WallMaterial',$,IFCMONETARYMEASURE(200.0),#605,$,$,'Material',$,.ADD.,$);
#602=IFCCOSTVALUE('WallLabor',$,IFCMONETARYMEASURE(150.0),#605,$,$,'Labor',$,.ADD.,$);
#603=IFCCOSTVALUE('WallCompositeRate',$,$,#605,$,$,'Composite',$,.ADD.,(#601,#602));
#605=IFCMEASUREWITHUNIT(1.0,#18);
#606=IFCQUANTITYVOLUME('NetVolume',$,$,7.2,$);
#610=IFCCOSTITEM('9CostWall0000000000001',#2,'Composite Wall Package',$,$,'CI-WALL-01',$,(#603),(#606));
#611=IFCRELASSIGNSTOCONTROL('9RelCostWall0000000001',#2,$,$,(#110),$,#610);

#620=IFCCOSTVALUE('PrelimsLump',$,IFCMONETARYMEASURE(5000.0),$,$,$,'Preliminaries',$,.ADD.,$);
#621=IFCCOSTITEM('9CostPrelim00000000002',#2,'Site Mobilization',$,$,'CI-PRELIM',$,(#620),$);
ENDSEC;
END-ISO-10303-21;
`;

describe("IFC 4D Scheduling, 5D Cost Takeoff & 6D Whole-Life Carbon (Track Q)", () => {
  it("4D explicit: parses IFCTASK/IFCRELSEQUENCE (FS/SS/FF + lag), computes CPM, and detects spatio-temporal clashes", () => {
    const index = indexIfcDocument(EXPLICIT_4D_5D_6D_IFC);
    const meshes = compileIfcDocument(index, { applyVoids: true });
    const report = analyzeIfc4dSchedule(index, meshes);

    assert.equal(report.source, "explicit");
    assert.equal(report.hasCycle, false);
    assert.equal(report.workSchedules.length, 1);
    assert.equal(report.workSchedules[0]?.name, "Master Construction Schedule");
    assert.equal(report.tasks.length, 5);

    const byId = new Map(report.tasks.map((t) => [t.taskId, t]));
    const t1 = byId.get(511)!; // Slab: 0..5
    const t2 = byId.get(512)!; // Wall: FS after t1 -> 5..11
    const t3 = byId.get(513)!; // Girder: SS+1 after t2 -> 6..10
    const t4 = byId.get(514)!; // Duct: SS+2 after t2 -> 7..12
    const t5 = byId.get(515)!; // Window: FF after t3 (>=10), FS after t4 (>=12) -> 12..14

    assert.equal(t1.earlyStartDay, 0);
    assert.equal(t1.earlyFinishDay, 5);
    assert.equal(t2.earlyStartDay, 5);
    assert.equal(t2.earlyFinishDay, 11);
    assert.equal(t3.earlyStartDay, 6);
    assert.equal(t3.earlyFinishDay, 10);
    assert.equal(t4.earlyStartDay, 7);
    assert.equal(t4.earlyFinishDay, 12);
    assert.equal(t5.earlyStartDay, 12);
    assert.equal(t5.earlyFinishDay, 14);
    assert.equal(report.totalDurationDays, 14);

    // Critical path: T-01 -> T-02 -> T-04 -> T-05 (all zero float)
    assert.equal(t1.isCritical, true);
    assert.equal(t2.isCritical, true);
    assert.equal(t4.isCritical, true);
    assert.equal(t5.isCritical, true);
    assert.equal(t1.totalFloatDays, 0);
    assert.equal(t4.totalFloatDays, 0);

    // Girder T-03 (6..10) finishes at 10, T-05 finishes at 14 => LF_3 = 14 => totalFloat = 4
    assert.equal(t3.isCritical, false);
    assert.equal(t3.totalFloatDays, 4);
    assert.ok(report.criticalPathTaskIds.includes(511));
    assert.ok(report.criticalPathTaskIds.includes(514));
    assert.ok(!report.criticalPathTaskIds.includes(513));

    // Spatio-temporal clash: Girder #120 (days 6..10) and Duct #130 (days 7..12) overlap in [7..10] AND occupy overlapping workspace at (5,2,1.5)
    const girderDuctClash = report.temporalClashes.find(
      (c) => (c.taskAId === 513 && c.taskBId === 514) || (c.taskAId === 514 && c.taskBId === 513),
    );
    assert.ok(
      girderDuctClash,
      `Expected spatio-temporal clash between Girder and Duct, got ${JSON.stringify(report.temporalClashes)}`,
    );
    assert.equal(girderDuctClash.overlapStartDay, 7);
    assert.equal(girderDuctClash.overlapEndDay, 10);
    assert.equal(girderDuctClash.overlapDays, 3);
    assert.ok(girderDuctClash.overlapVolumeM3 > 0);
  });

  it("4D SF precedence with lag computes exact early/late dates", () => {
    const sfIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('sf-test.ifc','2026-12-06T08:00:00',('MSX'),('MSX'),'IfcEngine 4.0','MSX','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0ProjSF000000000000001',#2,'SFProject',$,$,$,$,$,$);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'E','M',$,$,$,$,$);
#5=IFCORGANIZATION($,'M',$,$,$);
#6=IFCAPPLICATION(#5,'1.0','M','M');
#10=IFCTASKTIME('TT1',$,$,.WORKTIME.,IFCDURATION('P4D'),$,$,$,$,$,$,$,$,$,$,$,$,$,$,$);
#11=IFCTASKTIME('TT2',$,$,.WORKTIME.,IFCDURATION('P3D'),$,$,$,$,$,$,$,$,$,$,$,$,$,$,$);
#20=IFCTASK('0TaskSF100000000000001',#2,'OldSystemCutover',$,$,'T1',$,$,$,.F.,1,#10,.DISMANTLE.);
#21=IFCTASK('0TaskSF200000000000002',#2,'NewSystemCommission',$,$,'T2',$,$,$,.F.,1,#11,.COMMISSIONING.);
#30=IFCLAGTIME('LagSF',$,$,IFCDURATION('P5D'),.WORKTIME.);
#31=IFCRELSEQUENCE('0SeqSF0000000000000001',#2,$,$,#20,#21,#30,.START_FINISH.,$);
ENDSEC;
END-ISO-10303-21;`;
    const index = indexIfcDocument(sfIfc);
    const report = analyzeIfc4dSchedule(index, []);
    assert.equal(report.totalDurationDays, 5);
    const t2 = report.tasks.find((t) => t.taskId === 21)!;
    assert.equal(t2.earlyStartDay, 2);
    assert.equal(t2.earlyFinishDay, 5);
    assert.equal(t2.isCritical, true);
  });

  it("4D synthetic fallback: synthesizes storey/category phase schedule on simple-building.ifc", () => {
    const index = indexIfcDocument(simpleBuildingIfc);
    const meshes = compileIfcDocument(index, { applyVoids: true });
    const report = analyzeIfc4dSchedule(index, meshes);

    assert.equal(report.source, "synthetic");
    assert.equal(report.hasCycle, false);
    assert.ok(report.tasks.length >= 4, `Expected >= 4 synthesized phase tasks, got ${report.tasks.length}`);
    assert.ok(report.dependencies.length >= 3, "Expected dependency edges between synthesized phases");
    assert.ok(report.totalDurationDays > 0, "Expected positive project duration");
    assert.ok(report.criticalPathTaskIds.length >= 2, "Expected multi-task critical path");

    // Verify all critical path tasks have zero total float
    for (const tid of report.criticalPathTaskIds) {
      const task = report.tasks.find((t) => t.taskId === tid)!;
      assert.equal(task.isCritical, true);
      assert.equal(task.totalFloatDays, 0);
    }

    // Verify Ground Floor slab precedes Ground Floor walls, which precede Level 1 roof slab
    const gndSlab = report.tasks.find(
      (t) => t.name.includes("Ground Floor") && t.phaseCategory.includes("Substructure"),
    );
    const gndWalls = report.tasks.find(
      (t) => t.name.includes("Ground Floor") && t.phaseCategory.includes("Structural"),
    );
    const lvl1Roof = report.tasks.find((t) => t.name.includes("Level 1"));
    assert.ok(gndSlab && gndWalls && lvl1Roof);
    assert.ok(gndSlab.earlyFinishDay <= gndWalls.earlyStartDay);
    assert.ok(gndWalls.earlyFinishDay <= lvl1Roof.earlyStartDay);
  });

  it("5D cost takeoff: computes mesh/Qto quantities, integrates IFCCOSTITEM/IFCCOSTVALUE, and supports rateOverrides", () => {
    // 1. Explicit IFCCOSTITEM + IFCCOSTVALUE + IFCRELASSIGNSTOCONTROL
    const indexExplicit = indexIfcDocument(EXPLICIT_4D_5D_6D_IFC);
    const meshesExplicit = compileIfcDocument(indexExplicit, { applyVoids: true });
    const costExplicit = computeIfc5dCostTakeoff(indexExplicit, meshesExplicit);

    assert.equal(costExplicit.currency, "EUR");
    assert.equal(costExplicit.costItemCount, 2);

    const wallItem = costExplicit.lineItems.find((i) => i.elementId === 110)!;
    assert.equal(wallItem.quantitySource, "qto");
    assert.equal(wallItem.quantity, 7.2);
    assert.equal(wallItem.unit, "m3");
    assert.equal(wallItem.unitRate, 350); // 200 + 150 from #603 composite IFCCOSTVALUE
    assert.equal(wallItem.totalCost, 2520); // 7.2 * 350

    const prelimItem = costExplicit.lineItems.find((i) => i.costItemId === 621)!;
    assert.equal(prelimItem.quantitySource, "cost-item");
    assert.equal(prelimItem.totalCost, 5000);

    // 2. simple-building.ifc catalog takeoff + rateOverrides
    const indexSimple = indexIfcDocument(simpleBuildingIfc);
    const meshesSimple = compileIfcDocument(indexSimple, { applyVoids: true });
    const costBase = computeIfc5dCostTakeoff(indexSimple, meshesSimple);

    assert.equal(costBase.currency, "USD");
    assert.equal(costBase.elementCount, 9);
    assert.ok(costBase.totalVolumeM3 > 20, `Expected >20 m3 concrete/elements, got ${costBase.totalVolumeM3}`);
    assert.ok(costBase.totalCost > 5000, `Expected realistic cost > $5000, got ${costBase.totalCost}`);

    // Aggregation invariants
    const sumByCat = costBase.byCategory.reduce((a, c) => a + c.totalCost, 0);
    const sumByStorey = costBase.byStorey.reduce((a, s) => a + s.totalCost, 0);
    assert.ok(Math.abs(sumByCat - costBase.totalCost) < 0.05);
    assert.ok(Math.abs(sumByStorey - costBase.totalCost) < 0.05);

    // Verify rateOverrides updates IFCWALL unitRate from 280 -> 500
    const costOverridden = computeIfc5dCostTakeoff(indexSimple, meshesSimple, { IFCWALL: 500 });
    const overriddenWalls = costOverridden.byCategory.find((c) => c.ifcType === "IFCWALL")!;
    const baseWalls = costBase.byCategory.find((c) => c.ifcType === "IFCWALL")!;
    assert.ok(overriddenWalls.totalCost > baseWalls.totalCost);
    assert.ok(Math.abs(overriddenWalls.totalCost / baseWalls.totalCost - 500 / 280) < 0.01);
  });

  it("6D whole-life carbon: computes A1-A5 from material layers & EPD factors + B6 from lowerIfcToThermalDae", () => {
    // 1. Multi-layer composite wall + typed materials on EXPLICIT_4D_5D_6D_IFC
    const indexComp = indexIfcDocument(EXPLICIT_4D_5D_6D_IFC);
    const meshesComp = compileIfcDocument(indexComp, { applyVoids: true });
    const carbonComp = computeIfc6dWholeLifeCarbon(indexComp, meshesComp);

    assert.equal(carbonComp.floorAreaM2, 100);
    assert.equal(carbonComp.lifespanYears, 60);
    assert.equal(carbonComp.thermalSummary.zoneCount, 1);
    assert.ok(carbonComp.thermalSummary.totalConductanceWPerK > 0);
    assert.ok(carbonComp.a1ToA3KgCo2e > 0);
    assert.ok(carbonComp.a4KgCo2e > 0);
    assert.ok(carbonComp.a5KgCo2e > 0);
    assert.ok(
      Math.abs(carbonComp.a1ToA5KgCo2e - (carbonComp.a1ToA3KgCo2e + carbonComp.a4KgCo2e + carbonComp.a5KgCo2e)) < 0.1,
    );
    assert.ok(carbonComp.b6KgCo2e > 0);

    // CompositeWall #110 must resolve all 3 plies: Concrete, Insulation, Gypsum
    const wallCarbon = carbonComp.byElement.find((e) => e.elementId === 110)!;
    assert.equal(wallCarbon.materials.length, 3);
    assert.ok(wallCarbon.materials.some((m) => m.includes("Concrete")));
    assert.ok(wallCarbon.materials.some((m) => m.includes("Insulation")));
    assert.ok(wallCarbon.materials.some((m) => m.includes("Gypsum")));

    // Check Aluminum, Steel, Glass, Insulation, Concrete, Gypsum appear in byMaterial
    const matNames = new Set(carbonComp.byMaterial.map((m) => m.epdCategory));
    assert.ok(matNames.has("Concrete"));
    assert.ok(matNames.has("Insulation"));
    assert.ok(matNames.has("Gypsum"));
    assert.ok(matNames.has("Steel"));
    assert.ok(matNames.has("Aluminum"));
    assert.ok(matNames.has("Glass"));

    // 2. simple-building.ifc whole-life carbon & budget compliance sensitivity
    const indexSimple = indexIfcDocument(simpleBuildingIfc);
    const meshesSimple = compileIfcDocument(indexSimple, { applyVoids: true });
    const carbonDefault = computeIfc6dWholeLifeCarbon(indexSimple, meshesSimple);

    assert.equal(carbonDefault.floorAreaM2, 84);
    assert.equal(carbonDefault.thermalSummary.zoneCount, 3);
    assert.ok(carbonDefault.embodiedKgCo2PerM2 > 50);
    assert.ok(carbonDefault.operationalKgCo2PerM2 > 50);
    assert.ok(
      Math.abs(
        carbonDefault.wholeLifeKgCo2PerM2 - (carbonDefault.embodiedKgCo2PerM2 + carbonDefault.operationalKgCo2PerM2),
      ) < 0.05,
    );

    // Higher grid carbon / lifespan scales B6 proportionally while A1-A5 stays invariant
    const carbonHighGrid = computeIfc6dWholeLifeCarbon(indexSimple, meshesSimple, {
      lifespanYears: 80,
      gridCarbonKgPerKwh: 0.5,
      targetKgCo2PerM2: 300,
    });
    assert.equal(carbonHighGrid.a1ToA5KgCo2e, carbonDefault.a1ToA5KgCo2e);
    assert.ok(carbonHighGrid.b6KgCo2e > carbonDefault.b6KgCo2e * 2);
    assert.equal(carbonHighGrid.netZeroCompliant, false);
    assert.ok(carbonHighGrid.budgetMarginKgCo2PerM2 < 0);
  });
});
