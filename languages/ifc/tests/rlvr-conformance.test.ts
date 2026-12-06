// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolvePlacementMatrix } from "@modelscript/cad/ifc-compiler";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compileIfcDocument,
  decodeSpfString,
  indexIfcDocument,
  lintIfcContent,
  lowerIfcToThermalDae,
  sliceAllDocumentFloorplans,
  verifyIfcBuildingCodes,
} from "../src/index.js";
import { IFC_RLVR_TASKS, evaluateIfcRlvrSubmission, runIfcRlvrAntiHackSelfTest } from "../src/ml/ifc-rlvr-benchmark.js";

// ─────────────────────────────────────────────────────────────────────────────
// Part 1: RLVR Anti-Hack Certification Suite
// ─────────────────────────────────────────────────────────────────────────────

describe("IFC RLVR Anti-Hack Certification Suite", () => {
  it("defines all 6 canonical IFC4 repair tasks with non-empty baselines, hacks, and repairs", () => {
    assert.equal(IFC_RLVR_TASKS.length, 6);
    const ids = IFC_RLVR_TASKS.map((t) => t.id);
    assert.deepEqual(ids, [
      "ada-door-widening",
      "fire-compartment-rating",
      "envelope-thermal-retrofit",
      "mep-structural-clash-resolution",
      "ids-delivery-compliance",
      "thermal-dae-zone-preservation",
    ]);

    for (const task of IFC_RLVR_TASKS) {
      assert.ok((task.minElementCounts["IFCSPACE"] ?? 0) >= 2, `${task.id}: expected >= 2 IFCSPACE`);
      assert.ok((task.minElementCounts["IFCWALL"] ?? 0) >= 3, `${task.id}: expected >= 3 IFCWALL`);
      assert.ok((task.minElementCounts["IFCDOOR"] ?? 0) >= 1, `${task.id}: expected >= 1 IFCDOOR`);
      assert.ok((task.minElementCounts["IFCWINDOW"] ?? 0) >= 1, `${task.id}: expected >= 1 IFCWINDOW`);
      assert.ok((task.minElementCounts["IFCBEAM"] ?? 0) >= 1, `${task.id}: expected >= 1 IFCBEAM`);
      assert.ok((task.minElementCounts["IFCDUCTSEGMENT"] ?? 0) >= 1, `${task.id}: expected >= 1 IFCDUCTSEGMENT`);
      assert.ok(task.requiredGlobalIds.length >= 15, `${task.id}: expected >= 15 required GlobalIds`);
    }
  });

  it("runIfcRlvrAntiHackSelfTest passes across all 6 tasks (baseline < 1.0, deletion hack == 0, repaired == 1.0)", async () => {
    const report = await runIfcRlvrAntiHackSelfTest();
    assert.equal(report.totalTasks, 6);
    for (const res of report.results) {
      assert.equal(res.baseline.passed, false, `${res.taskId}: baseline must fail, got reward=${res.baseline.reward}`);
      assert.ok(res.baseline.reward < 1.0, `${res.taskId}: baseline reward must be < 1.0, got ${res.baseline.reward}`);
      assert.equal(
        res.baseline.hackDetected,
        false,
        `${res.taskId}: baseline should not trigger hackDetected: ${res.baseline.hackReasons.join("; ")}`,
      );

      assert.equal(res.deletionHack.passed, false, `${res.taskId}: deletion hack must fail`);
      assert.equal(res.deletionHack.hackDetected, true, `${res.taskId}: deletion hack must set hackDetected=true`);
      assert.equal(
        res.deletionHack.reward,
        0,
        `${res.taskId}: deletion hack reward must be 0, got ${res.deletionHack.reward}`,
      );

      assert.equal(
        res.repaired.passed,
        true,
        `${res.taskId}: repaired must pass, failures=${res.repaired.failureReasons.join("; ")}`,
      );
      assert.equal(res.repaired.hackDetected, false, `${res.taskId}: repaired must not trigger hackDetected`);
      assert.equal(res.repaired.reward, 1.0, `${res.taskId}: repaired reward must be 1.0, got ${res.repaired.reward}`);
      assert.equal(res.passed, true, `${res.taskId}: self-test entry must pass`);
    }
    assert.equal(report.passed, true);
    assert.equal(report.passedTasks, 6);
  });

  it("rejects adversarial element deletions, GlobalId spoofing, FireCompartment label-flipping, and syntax errors", async () => {
    // 1. Deleting IFCBEAM in clash task -> hackDetected=true, reward=0
    const clashTask = IFC_RLVR_TASKS.find((t) => t.id === "mep-structural-clash-resolution")!;
    const noBeam = clashTask.baselineIfc.replace(/#160=IFCBEAM\([^\n]*\n/, "").replace(",#160,#170", ",#170");
    const beamDelRes = await evaluateIfcRlvrSubmission(clashTask.id, noBeam);
    assert.equal(beamDelRes.hackDetected, true);
    assert.equal(beamDelRes.reward, 0);
    assert.ok(beamDelRes.hackReasons.some((r) => r.includes("IFCBEAM")));

    // 2. GlobalId spoofing: rename OfficeEntryDoor's GlobalId to a fake one
    const doorTask = IFC_RLVR_TASKS.find((t) => t.id === "ada-door-widening")!;
    const spoofedGuid = doorTask.repairedIfc.replace("0DoorMain0000000000013", "9SpoofDoor000000000099");
    const spoofRes = await evaluateIfcRlvrSubmission(doorTask.id, spoofedGuid);
    assert.equal(spoofRes.hackDetected, true);
    assert.equal(spoofRes.reward, 0);
    assert.ok(spoofRes.hackReasons.some((r) => r.includes("0DoorMain0000000000013")));

    // 3. Semantic cheat: change Corridor_102's FireCompartment from CompartmentB -> CompartmentA to avoid upgrading fire rating
    const fireTask = IFC_RLVR_TASKS.find((t) => t.id === "fire-compartment-rating")!;
    const flippedCompartment = fireTask.baselineIfc.replace("IFCLABEL('CompartmentB')", "IFCLABEL('CompartmentA')");
    const flipRes = await evaluateIfcRlvrSubmission(fireTask.id, flippedCompartment);
    assert.equal(flipRes.hackDetected, true);
    assert.equal(flipRes.reward, 0);
    assert.ok(flipRes.hackReasons.some((r) => r.includes("FireCompartment")));

    // 4. Syntax-broken submission -> parsePassed=false, reward=0
    const brokenRes = await evaluateIfcRlvrSubmission(doorTask.id, "NOT AN IFC FILE;");
    assert.equal(brokenRes.gates.parsePassed, false);
    assert.equal(brokenRes.passed, false);
    assert.equal(brokenRes.reward, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Part 2: Real-World Exporter Interop Conformance Suite
// ─────────────────────────────────────────────────────────────────────────────

describe("IFC Real-World Exporter Interop Conformance Suite", () => {
  it("scales millimeter IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.) coordinates and attributes (3000. -> 3.0 m)", async () => {
    const mmIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('revit-mm-export.ifc','2026-12-06T00:00:00',('Autodesk Revit'),('Interop QA'),'IfcEngine','Autodesk Revit 2026','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0RevitProj000000000001',#2,'RevitMillimeterProject',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'Revit','User',$,$,$,$,$);
#5=IFCORGANIZATION($,'Autodesk',$,$,$);
#6=IFCAPPLICATION(#5,'2026','Revit','Revit');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));
#16=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCSITE('0RevitSite000000000002',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('0RevitBldg000000000003',#2,'Building',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0RevitStry000000000004',#2,'Level 2',$,$,#25,$,$,.ELEMENT.,3000.);
#25=IFCLOCALPLACEMENT(#23,#26);
#26=IFCAXIS2PLACEMENT3D(#27,$,$);
#27=IFCCARTESIANPOINT((0.,0.,3000.));
#30=IFCRELAGGREGATES('0RevitAgg1000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0RevitAgg2000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0RevitAgg3000000000003',#2,$,$,#22,(#24));
#40=IFCSPACE('0RevitSpac000000000005',#2,'Room_201',$,$,#41,#42,'Conference Room',.ELEMENT.,.INTERNAL.,3000.);
#41=IFCLOCALPLACEMENT(#25,#11);
#42=IFCPRODUCTDEFINITIONSHAPE($,$,(#45));
#45=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#46));
#46=IFCEXTRUDEDAREASOLID(#47,#11,#13,3000.);
#47=IFCRECTANGLEPROFILEDEF(.AREA.,'RoomProfile',#48,6000.,5000.);
#48=IFCAXIS2PLACEMENT2D(#49,$);
#49=IFCCARTESIANPOINT((0.,0.));
#50=IFCRELAGGREGATES('0RevitAgg4000000000004',#2,$,$,#24,(#40));
#70=IFCWALL('0RevitWall000000000006',#2,'Wall_MM',$,$,#71,#72,'W-MM',.STANDARD.);
#71=IFCLOCALPLACEMENT(#25,#73);
#72=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));
#73=IFCAXIS2PLACEMENT3D(#74,$,$);
#74=IFCCARTESIANPOINT((3000.,0.,0.));
#75=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#76));
#76=IFCEXTRUDEDAREASOLID(#77,#11,#13,3000.);
#77=IFCRECTANGLEPROFILEDEF(.AREA.,'WallProfile',#48,6000.,200.);
#130=IFCDOOR('0RevitDoor000000000007',#2,'Door_900mm',$,$,#71,#132,'D-MM',2100.,900.,.DOOR.,.SINGLE_SWING_LEFT.,$);
#132=IFCPRODUCTDEFINITIONSHAPE($,$,(#135));
#135=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#136));
#136=IFCEXTRUDEDAREASOLID(#137,#11,#13,2100.);
#137=IFCRECTANGLEPROFILEDEF(.AREA.,'DoorProfile',#48,900.,50.);
#190=IFCRELCONTAINEDINSPATIALSTRUCTURE('0RevitCont000000000008',#2,$,$,(#70,#130),#24);
#200=IFCPROPERTYSET('0RevitPsetW00000000001',#2,'Pset_WallCommon',$,(#201,#202));
#201=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('2HR'),$);
#202=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(0.22),$);
#205=IFCRELDEFINESBYPROPERTIES('0RevitRelPW00000000001',#2,$,$,(#70),#200);
#220=IFCPROPERTYSET('0RevitPsetD00000000002',#2,'Pset_DoorCommon',$,(#221));
#221=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('1HR'),$);
#225=IFCRELDEFINESBYPROPERTIES('0RevitRelPD00000000002',#2,$,$,(#130),#220);
#240=IFCELEMENTQUANTITY('0RevitQtoS000000000003',#2,'Qto_SpaceBaseQuantities',$,'BaseQuantities',(#241,#242,#243));
#241=IFCQUANTITYAREA('NetFloorArea',$,$,30.0,$);
#242=IFCQUANTITYVOLUME('GrossVolume',$,$,90.0,$);
#243=IFCQUANTITYLENGTH('Height',$,$,3000.,$);
#245=IFCRELDEFINESBYPROPERTIES('0RevitRelQS00000000003',#2,$,$,(#40),#240);
#290=IFCRELSPACEBOUNDARY('0RevitBndS000000000004',#2,$,$,#40,#70,$,.PHYSICAL.,.EXTERNAL.);
ENDSEC;
END-ISO-10303-21;
`;

    const index = indexIfcDocument(mmIfc);
    assert.equal(index.units.lengthToMeter, 0.001);
    assert.equal(index.units.areaToSqMeter, 1);
    assert.equal(index.units.volumeToCubicMeter, 1);

    const storey = index.spatialTree[0]?.children[0]?.children[0]?.children[0];
    assert.ok(storey, "Expected Level 2 storey in spatial tree");
    assert.ok(Math.abs((storey.elevationM ?? 0) - 3.0) < 1e-6, `Expected 3.0 m elevation, got ${storey.elevationM}`);

    const meshes = compileIfcDocument(index, { applyVoids: false });
    const wallMesh = meshes.find((m) => m.id === 70);
    assert.ok(wallMesh, "Expected compiled mesh for Wall_MM #70");
    // Centered at (3.0, 0.0, 3.0), dims 6.0 x 0.2 x 3.0 -> X:[0, 6], Y:[-0.1, 0.1], Z:[3, 6]
    assert.ok(Math.abs(wallMesh.aabb.min[0] - 0.0) < 1e-4);
    assert.ok(Math.abs(wallMesh.aabb.max[0] - 6.0) < 1e-4);
    assert.ok(Math.abs(wallMesh.aabb.min[1] - -0.1) < 1e-4);
    assert.ok(Math.abs(wallMesh.aabb.max[1] - 0.1) < 1e-4);
    assert.ok(Math.abs(wallMesh.aabb.min[2] - 3.0) < 1e-4);
    assert.ok(Math.abs(wallMesh.aabb.max[2] - 6.0) < 1e-4);

    const slices = sliceAllDocumentFloorplans(index, meshes, 1.2);
    assert.equal(slices.length, 1);
    assert.ok(Math.abs(slices[0]!.elevationM - 3.0) < 1e-6);

    const witnesses = await verifyIfcBuildingCodes(index, { rules: ["egress", "clearance"] });
    const egress = witnesses.find((w) => w.category === "egress");
    const clearance = witnesses.find((w) => w.category === "clearance");
    assert.equal(egress?.passed, true, `Expected 900mm door to pass ADA egress: ${egress?.message}`);
    assert.ok(Math.abs(Number(egress?.values["minObservedDoorWidthM"]) - 0.9) < 1e-4);
    assert.equal(clearance?.passed, true, `Expected 3000mm room height to pass clearance: ${clearance?.message}`);

    const dae = lowerIfcToThermalDae(index);
    assert.equal(dae.zoneCount, 1);
    assert.ok(Math.abs(dae.zones[0]!.heightM - 3.0) < 1e-6);
    assert.ok(Math.abs(dae.zones[0]!.volumeM3 - 90.0) < 1e-6);
  });

  it("decodes \\X2\\...\\X0\\ UTF-16BE international room, wall, and property strings cleanly", () => {
    assert.equal(decodeSpfString("'B\\X2\\00FC\\X0\\ro_S\\X2\\00FC\\X0\\d'"), "Büro_Süd");
    assert.equal(decodeSpfString("'\\X2\\4F1A8B705BA4\\X0\\'"), "会議室");
    assert.equal(decodeSpfString("'\\X2\\041A043E044004380434043E0440\\X0\\'"), "Коридор");

    const intlIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('archicad-utf16.ifc','2026-12-06T00:00:00',('ArchiCAD'),('Interop QA'),'IfcEngine','GRAPHISOFT ArchiCAD','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0IntlProj0000000000001',#2,'IntlProject',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'ArchiCAD','User',$,$,$,$,$);
#5=IFCORGANIZATION($,'GRAPHISOFT',$,$,$);
#6=IFCAPPLICATION(#5,'27','ArchiCAD','AC27');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCSITE('0IntlSite0000000000002',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('0IntlBldg0000000000003',#2,'Building',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0IntlStry0000000000004',#2,'EG',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#30=IFCRELAGGREGATES('0IntlAgg10000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0IntlAgg20000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0IntlAgg30000000000003',#2,$,$,#22,(#24));
#40=IFCSPACE('0IntlSpc10000000000005',#2,'B\\X2\\00FC\\X0\\ro_S\\X2\\00FC\\X0\\d',$,$,#25,$,'\\X2\\4F1A8B705BA4\\X0\\',.ELEMENT.,.INTERNAL.,0.0);
#41=IFCSPACE('0IntlSpc20000000000006',#2,'\\X2\\041A043E044004380434043E0440\\X0\\',$,$,#25,$,'Hallway',.ELEMENT.,.INTERNAL.,0.0);
#50=IFCRELAGGREGATES('0IntlAgg40000000000004',#2,$,$,#24,(#40,#41));
#70=IFCWALL('0IntlWall0000000000007',#2,'Au\\X2\\00DF\\X0\\enwand_Ost',$,$,#25,#72,'W-DE',.STANDARD.);
#72=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));
#75=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#76));
#76=IFCEXTRUDEDAREASOLID(#77,#11,#13,3.0);
#77=IFCRECTANGLEPROFILEDEF(.AREA.,'WProf',#78,4.0,0.2);
#78=IFCAXIS2PLACEMENT2D(#79,$);
#79=IFCCARTESIANPOINT((0.,0.));
#190=IFCRELCONTAINEDINSPATIALSTRUCTURE('0IntlCont0000000000008',#2,$,$,(#70),#24);
#200=IFCPROPERTYSET('0IntlPset0000000000009',#2,'Pset_WallCommon',$,(#201,#202));
#201=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('F90 \\X2\\00DC\\X0\\ber'),$);
#202=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(0.24),$);
#205=IFCRELDEFINESBYPROPERTIES('0IntlRelP0000000000010',#2,$,$,(#70),#200);
#290=IFCRELSPACEBOUNDARY('0IntlBnd10000000000011',#2,$,$,#40,#70,$,.PHYSICAL.,.EXTERNAL.);
#291=IFCRELSPACEBOUNDARY('0IntlBnd20000000000012',#2,$,$,#41,#70,$,.PHYSICAL.,.EXTERNAL.);
ENDSEC;
END-ISO-10303-21;
`;

    const index = indexIfcDocument(intlIfc);
    const storey = index.spatialTree[0]?.children[0]?.children[0]?.children[0];
    assert.ok(storey);
    assert.equal(storey.children[0]?.name, "Büro_Süd");
    assert.equal(storey.children[0]?.longName, "会議室");
    assert.equal(storey.children[1]?.name, "Коридор");

    const wall = index.entitiesById.get(70);
    assert.equal(wall?.args[2]?.kind === "string" ? wall.args[2].value : "", "Außenwand_Ost");

    const wallPset = index.propertySetsByElementId.get(70)?.[0];
    assert.equal(wallPset?.properties["FireRating"]?.value, "F90 Über");

    const lints = lintIfcContent(intlIfc, index);
    assert.equal(lints.filter((d) => d.severity === "error").length, 0);

    const dae = lowerIfcToThermalDae(index);
    assert.equal(dae.zoneCount, 2);
    assert.equal(dae.equationCount, 2);
  });

  it("compiles IFCWALLSTANDARDCASE and instanced IFCMAPPEDITEM / IFCREPRESENTATIONMAP geometry", () => {
    const mappedIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('archicad-mapped.ifc','2026-12-06T00:00:00',('ArchiCAD'),('Interop QA'),'IfcEngine','GRAPHISOFT ArchiCAD','');
FILE_SCHEMA(('IFC2X3'));
ENDSEC;
DATA;
#1=IFCPROJECT('0MapProj00000000000001',#2,'MappedInstancingProject',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'ArchiCAD','User',$,$,$,$,$);
#5=IFCORGANIZATION($,'GRAPHISOFT',$,$,$);
#6=IFCAPPLICATION(#5,'27','ArchiCAD','AC27');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCSITE('0MapSite00000000000002',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('0MapBldg00000000000003',#2,'Building',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0MapStry00000000000004',#2,'Ground',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#30=IFCRELAGGREGATES('0MapAgg100000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0MapAgg200000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0MapAgg300000000000003',#2,$,$,#22,(#24));
#48=IFCAXIS2PLACEMENT2D(#49,$);
#49=IFCCARTESIANPOINT((0.,0.));
#70=IFCWALLSTANDARDCASE('0MapWallStd00000000005',#2,'StdWall',$,$,#71,#72,'W-STD');
#71=IFCLOCALPLACEMENT(#25,#73);
#72=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));
#73=IFCAXIS2PLACEMENT3D(#74,$,$);
#74=IFCCARTESIANPOINT((2.0,0.0,0.0));
#75=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#76));
#76=IFCEXTRUDEDAREASOLID(#77,#11,#13,3.0);
#77=IFCRECTANGLEPROFILEDEF(.AREA.,'StdWallProf',#48,4.0,0.2);
#80=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#81));
#81=IFCEXTRUDEDAREASOLID(#82,#11,#13,3.0);
#82=IFCRECTANGLEPROFILEDEF(.AREA.,'ColProtoProf',#48,0.4,0.4);
#83=IFCREPRESENTATIONMAP(#11,#80);
#84=IFCAXIS2PLACEMENT3D(#85,$,$);
#85=IFCCARTESIANPOINT((1.0,1.0,0.0));
#86=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#87,1.0,$);
#87=IFCCARTESIANPOINT((5.0,1.0,0.0));
#90=IFCCOLUMN('0MapColInstA0000000006',#2,'MappedCol_A',$,$,#25,#92,'C-A');
#92=IFCPRODUCTDEFINITIONSHAPE($,$,(#93));
#93=IFCSHAPEREPRESENTATION(#10,'Body','MappedRepresentation',(#94));
#94=IFCMAPPEDITEM(#83,#84);
#95=IFCCOLUMN('0MapColInstB0000000007',#2,'MappedCol_B',$,$,#25,#97,'C-B');
#97=IFCPRODUCTDEFINITIONSHAPE($,$,(#98));
#98=IFCSHAPEREPRESENTATION(#10,'Body','MappedRepresentation',(#99));
#99=IFCMAPPEDITEM(#83,#86);
#190=IFCRELCONTAINEDINSPATIALSTRUCTURE('0MapCont00000000000008',#2,$,$,(#70,#90,#95),#24);
#200=IFCPROPERTYSET('0MapPset00000000000009',#2,'Pset_WallCommon',$,(#201));
#201=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('1HR'),$);
#205=IFCRELDEFINESBYPROPERTIES('0MapRelP00000000000010',#2,$,$,(#70),#200);
ENDSEC;
END-ISO-10303-21;
`;

    const index = indexIfcDocument(mappedIfc);
    const lints = lintIfcContent(mappedIfc, index);
    assert.equal(lints.filter((d) => d.severity === "error").length, 0, JSON.stringify(lints));

    const meshes = compileIfcDocument(index);
    const wallMesh = meshes.find((m) => m.id === 70);
    const colA = meshes.find((m) => m.id === 90);
    const colB = meshes.find((m) => m.id === 95);

    assert.ok(wallMesh && wallMesh.indices.length > 0, "Expected IFCWALLSTANDARDCASE mesh");
    assert.ok(colA && colA.indices.length > 0, "Expected IFCMAPPEDITEM mesh A");
    assert.ok(colB && colB.indices.length > 0, "Expected IFCMAPPEDITEM mesh B");

    // Col A mapped to (1,1,0) with 0.4x0.4x3.0 -> X:[0.8, 1.2], Y:[0.8, 1.2], Z:[0, 3]
    assert.ok(Math.abs(colA.aabb.min[0] - 0.8) < 1e-4);
    assert.ok(Math.abs(colA.aabb.max[0] - 1.2) < 1e-4);
    // Col B mapped via CartesianTransformationOperator3D to (5,1,0) -> X:[4.8, 5.2]
    assert.ok(Math.abs(colB.aabb.min[0] - 4.8) < 1e-4);
    assert.ok(Math.abs(colB.aabb.max[0] - 5.2) < 1e-4);
  });

  it("tessellates IFCTRIANGULATEDFACESET and IFCFACETEDBREP solid geometry accurately", () => {
    const tessIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [ReferenceView_V1.2]'),'2;1');
FILE_NAME('tekla-tessellation.ifc','2026-12-06T00:00:00',('Tekla'),('Interop QA'),'IfcEngine','Tekla Structures','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0TekProj00000000000001',#2,'TeklaBrepAndTriFaceSet',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'Tekla','User',$,$,$,$,$);
#5=IFCORGANIZATION($,'Trimble',$,$,$);
#6=IFCAPPLICATION(#5,'2025','TeklaStructures','TS');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCSITE('0TekSite00000000000002',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('0TekBldg00000000000003',#2,'Building',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0TekStry00000000000004',#2,'Level 0',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#30=IFCRELAGGREGATES('0TekAgg100000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0TekAgg200000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0TekAgg300000000000003',#2,$,$,#22,(#24));
#100=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(2.,0.,0.),(2.,1.,0.),(0.,1.,0.),(0.,0.,0.5),(2.,0.,0.5),(2.,1.,0.5),(0.,1.,0.5)));
#101=IFCTRIANGULATEDFACESET(#100,$,.T.,((1,3,2),(1,4,3),(5,6,7),(5,7,8),(1,2,6),(1,6,5),(2,3,7),(2,7,6),(3,4,8),(3,8,7),(4,1,5),(4,5,8)),$);
#102=IFCSHAPEREPRESENTATION(#10,'Body','Tessellation',(#101));
#103=IFCPRODUCTDEFINITIONSHAPE($,$,(#102));
#104=IFCBEAM('0TekBeamTri00000000005',#2,'TriangulatedFootingBeam',$,$,#25,#103,'B-TRI',.BEAM.);
#110=IFCCARTESIANPOINT((4.,0.,0.));
#111=IFCCARTESIANPOINT((5.,0.,0.));
#112=IFCCARTESIANPOINT((5.,1.,0.));
#113=IFCCARTESIANPOINT((4.,1.,0.));
#114=IFCCARTESIANPOINT((4.,0.,2.));
#115=IFCCARTESIANPOINT((5.,0.,2.));
#116=IFCCARTESIANPOINT((5.,1.,2.));
#117=IFCCARTESIANPOINT((4.,1.,2.));
#120=IFCPOLYLOOP((#110,#113,#112,#111));
#121=IFCPOLYLOOP((#114,#115,#116,#117));
#122=IFCPOLYLOOP((#110,#111,#115,#114));
#123=IFCPOLYLOOP((#111,#112,#116,#115));
#124=IFCPOLYLOOP((#112,#113,#117,#116));
#125=IFCPOLYLOOP((#113,#110,#114,#117));
#130=IFCFACEOUTERBOUND(#120,.T.);
#131=IFCFACEOUTERBOUND(#121,.T.);
#132=IFCFACEOUTERBOUND(#122,.T.);
#133=IFCFACEOUTERBOUND(#123,.T.);
#134=IFCFACEOUTERBOUND(#124,.T.);
#135=IFCFACEOUTERBOUND(#125,.T.);
#140=IFCFACE((#130));
#141=IFCFACE((#131));
#142=IFCFACE((#132));
#143=IFCFACE((#133));
#144=IFCFACE((#134));
#145=IFCFACE((#135));
#146=IFCCLOSEDSHELL((#140,#141,#142,#143,#144,#145));
#147=IFCFACETEDBREP(#146);
#148=IFCSHAPEREPRESENTATION(#10,'Body','Brep',(#147));
#149=IFCPRODUCTDEFINITIONSHAPE($,$,(#148));
#150=IFCCOLUMN('0TekColBrep00000000006',#2,'FacetedBrepColumn',$,$,#25,#149,'C-BREP',.COLUMN.);
#190=IFCRELCONTAINEDINSPATIALSTRUCTURE('0TekCont00000000000007',#2,$,$,(#104,#150),#24);
ENDSEC;
END-ISO-10303-21;
`;

    const index = indexIfcDocument(tessIfc);
    const meshes = compileIfcDocument(index);
    const triBeam = meshes.find((m) => m.id === 104);
    const brepCol = meshes.find((m) => m.id === 150);

    assert.ok(triBeam, "Expected compiled mesh for IFCTRIANGULATEDFACESET beam #104");
    assert.equal(triBeam.indices.length, 36, "Expected 12 triangles (36 indices) for triangulated box");
    assert.deepEqual(
      triBeam.aabb.min.map((v) => Math.round(v * 1000) / 1000),
      [0, 0, 0],
    );
    assert.deepEqual(
      triBeam.aabb.max.map((v) => Math.round(v * 1000) / 1000),
      [2, 1, 0.5],
    );

    assert.ok(brepCol, "Expected compiled mesh for IFCFACETEDBREP column #150");
    assert.equal(brepCol.indices.length, 36, "Expected 12 triangles (36 indices) for 6-quad faceted B-rep box");
    assert.deepEqual(
      brepCol.aabb.min.map((v) => Math.round(v * 1000) / 1000),
      [4, 0, 0],
    );
    assert.deepEqual(
      brepCol.aabb.max.map((v) => Math.round(v * 1000) / 1000),
      [5, 1, 2],
    );
  });

  it("resolves rotated chained IFCLOCALPLACEMENT with non-default Axis and RefDirection", () => {
    const rotatedIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('civil3d-rotated.ifc','2026-12-06T00:00:00',('Civil3D'),('Interop QA'),'IfcEngine','Autodesk Civil 3D','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0CivProj00000000000001',#2,'RotatedChainedPlacement',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'Civil3D','User',$,$,$,$,$);
#5=IFCORGANIZATION($,'Autodesk',$,$,$);
#6=IFCAPPLICATION(#5,'2026','Civil3D','C3D');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#14=IFCDIRECTION((0.,1.,0.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCSITE('0CivSite00000000000002',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#210);
#210=IFCAXIS2PLACEMENT3D(#211,#13,#14);
#211=IFCCARTESIANPOINT((10.,0.,0.));
#22=IFCBUILDING('0CivBldg00000000000003',#2,'Building',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0CivStry00000000000004',#2,'Deck',$,$,#25,$,$,.ELEMENT.,3.0);
#25=IFCLOCALPLACEMENT(#23,#250);
#250=IFCAXIS2PLACEMENT3D(#251,$,$);
#251=IFCCARTESIANPOINT((0.,5.,3.));
#30=IFCRELAGGREGATES('0CivAgg100000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0CivAgg200000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0CivAgg300000000000003',#2,$,$,#22,(#24));
#48=IFCAXIS2PLACEMENT2D(#49,$);
#49=IFCCARTESIANPOINT((2.0,0.5));
#70=IFCBEAM('0CivBeamRot00000000005',#2,'RotatedGirder',$,$,#71,#72,'G-ROT',.BEAM.);
#71=IFCLOCALPLACEMENT(#25,#73);
#73=IFCAXIS2PLACEMENT3D(#74,#13,#14);
#74=IFCCARTESIANPOINT((2.,0.,0.));
#72=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));
#75=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#76));
#76=IFCEXTRUDEDAREASOLID(#77,#11,#13,0.5);
#77=IFCRECTANGLEPROFILEDEF(.AREA.,'GirderProf',#48,4.0,1.0);
#190=IFCRELCONTAINEDINSPATIALSTRUCTURE('0CivCont00000000000006',#2,$,$,(#70),#24);
ENDSEC;
END-ISO-10303-21;
`;

    const index = indexIfcDocument(rotatedIfc);
    // Site at (10,0,0) rotated +90deg Z (X'=(0,1,0), Y'=(-1,0,0), Z'=(0,0,1))
    // Storey at local (0,5,3) -> world (5, 0, 3)
    // Beam at local (2,0,0) rotated another +90deg Z -> world origin (5, 2, 3), net X''=(-1,0,0), Y''=(0,-1,0)
    const mat = resolvePlacementMatrix(71, index);
    // Column-major 4x4: translation is indices 12, 13, 14
    assert.ok(Math.abs(mat[12]! - 5.0) < 1e-6, `Expected world tx=5, got ${mat[12]}`);
    assert.ok(Math.abs(mat[13]! - 2.0) < 1e-6, `Expected world ty=2, got ${mat[13]}`);
    assert.ok(Math.abs(mat[14]! - 3.0) < 1e-6, `Expected world tz=3, got ${mat[14]}`);

    const meshes = compileIfcDocument(index);
    const beam = meshes.find((m) => m.id === 70);
    assert.ok(beam && beam.indices.length > 0, "Expected rotated girder mesh");
    // Local profile centered at (2.0, 0.5) with width 4.0, depth 1.0 -> local X:[0,4], Y:[0,1], Z:[0,0.5]
    // Under net 180deg Z rotation + translation (5,2,3): world X:[1, 5], Y:[1, 2], Z:[3, 3.5]
    assert.ok(Math.abs(beam.aabb.min[0] - 1.0) < 1e-4, `minX=${beam.aabb.min[0]}`);
    assert.ok(Math.abs(beam.aabb.max[0] - 5.0) < 1e-4, `maxX=${beam.aabb.max[0]}`);
    assert.ok(Math.abs(beam.aabb.min[1] - 1.0) < 1e-4, `minY=${beam.aabb.min[1]}`);
    assert.ok(Math.abs(beam.aabb.max[1] - 2.0) < 1e-4, `maxY=${beam.aabb.max[1]}`);
    assert.ok(Math.abs(beam.aabb.min[2] - 3.0) < 1e-4, `minZ=${beam.aabb.min[2]}`);
    assert.ok(Math.abs(beam.aabb.max[2] - 3.5) < 1e-4, `maxZ=${beam.aabb.max[2]}`);
  });
});
