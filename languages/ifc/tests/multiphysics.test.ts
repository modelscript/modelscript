// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { indexIfcDocument } from "../src/indexing.js";
import {
  exportIfcToCalculixFea,
  exportIfcToIndoorCfd,
  extractCampusUtilityNetworks,
} from "../src/multiphysics/index.js";
import { compileIfcDocument } from "../src/tessellator.js";

const SIMPLE_BUILDING_PATH = path.resolve(import.meta.dirname, "../examples/simple-building.ifc");
const SIMPLE_BUILDING_IFC = fs.readFileSync(SIMPLE_BUILDING_PATH, "utf8");

const RICH_CAMPUS_MEP_STRUCT_IFC = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('campus-mep-struct.ifc','2026-12-05T12:00:00',('Engineer'),('ModelScript'),'IfcEngine','MSX','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0ProjCampus00000000001',#2,'CampusLab',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'Eng','MSX',$,$,$,$,$);
#5=IFCORGANIZATION($,'MSX',$,$,$);
#6=IFCAPPLICATION(#5,'1.0','MSX','MSX');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#14=IFCDIRECTION((1.,0.,0.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCSITE('0SiteCampus00000000001',#2,'NorthCampusSite',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('0BldgCampus00000000001',#2,'LabBuilding',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0Storey000000000000001',#2,'Ground',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#30=IFCRELAGGREGATES('0Rel100000000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0Rel200000000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0Rel300000000000000003',#2,$,$,#22,(#24));
#40=IFCSPACE('0SpaceLab1010000000001',#2,'CleanLab_101',$,$,#41,#42,'Clean Lab 101',.ELEMENT.,.INTERNAL.,0.0);
#41=IFCLOCALPLACEMENT(#25,#43);
#42=IFCPRODUCTDEFINITIONSHAPE($,$,(#45));
#43=IFCAXIS2PLACEMENT3D(#44,$,$);
#44=IFCCARTESIANPOINT((4.0,3.0,0.0));
#45=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#46));
#46=IFCEXTRUDEDAREASOLID(#47,#11,#13,3.5);
#47=IFCRECTANGLEPROFILEDEF(.AREA.,'LabProfile',#48,8.0,6.0);
#48=IFCAXIS2PLACEMENT2D(#49,$);
#49=IFCCARTESIANPOINT((0.,0.));
#33=IFCRELAGGREGATES('0Rel400000000000000004',#2,$,$,#24,(#40));
#50=IFCFOOTING('0Footing00100000000001',#2,'PadFooting_F1',$,$,#51,#52,'F-01',.PAD_FOOTING.);
#51=IFCLOCALPLACEMENT(#25,#53);
#52=IFCPRODUCTDEFINITIONSHAPE($,$,(#55));
#53=IFCAXIS2PLACEMENT3D(#54,$,$);
#54=IFCCARTESIANPOINT((0.5,0.5,-0.5));
#55=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#56));
#56=IFCEXTRUDEDAREASOLID(#57,#11,#13,0.5);
#57=IFCRECTANGLEPROFILEDEF(.AREA.,'FootProf',#48,1.2,1.2);
#60=IFCCOLUMN('0Col001000000000000001',#2,'SteelColumn_C1',$,$,#61,#62,'C-01',.COLUMN.);
#61=IFCLOCALPLACEMENT(#25,#63);
#62=IFCPRODUCTDEFINITIONSHAPE($,$,(#65));
#63=IFCAXIS2PLACEMENT3D(#64,$,$);
#64=IFCCARTESIANPOINT((0.5,0.5,0.0));
#65=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#66));
#66=IFCEXTRUDEDAREASOLID(#67,#11,#13,3.5);
#67=IFCRECTANGLEPROFILEDEF(.AREA.,'ColProf',#48,0.3,0.3);
#70=IFCBEAM('0Beam00100000000000001',#2,'MainGirder_B1',$,$,#71,#72,'B-01',.BEAM.);
#71=IFCLOCALPLACEMENT(#25,#73);
#72=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));
#73=IFCAXIS2PLACEMENT3D(#74,$,$);
#74=IFCCARTESIANPOINT((4.0,0.5,3.5));
#75=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#76));
#76=IFCEXTRUDEDAREASOLID(#77,#11,#13,0.45);
#77=IFCRECTANGLEPROFILEDEF(.AREA.,'BeamProf',#48,7.0,0.25);
#80=IFCPLATE('0Plate0010000000000001',#2,'DeckPlate_P1',$,$,#81,#82,'P-01',.CURTAIN_PANEL.);
#81=IFCLOCALPLACEMENT(#25,#83);
#82=IFCPRODUCTDEFINITIONSHAPE($,$,(#85));
#83=IFCAXIS2PLACEMENT3D(#84,$,$);
#84=IFCCARTESIANPOINT((4.0,3.0,3.95));
#85=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#86));
#86=IFCEXTRUDEDAREASOLID(#87,#11,#13,0.08);
#87=IFCRECTANGLEPROFILEDEF(.AREA.,'PlateProf',#48,8.0,6.0);
#88=IFCSLAB('0RoofSlab0010000000001',#2,'LabRoofSlab',$,$,#89,#90,'RS-01',.ROOF.);
#89=IFCLOCALPLACEMENT(#25,#91);
#90=IFCPRODUCTDEFINITIONSHAPE($,$,(#92));
#91=IFCAXIS2PLACEMENT3D(#93,$,$);
#93=IFCCARTESIANPOINT((4.0,3.0,4.03));
#92=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#94));
#94=IFCEXTRUDEDAREASOLID(#95,#11,#13,0.20);
#95=IFCRECTANGLEPROFILEDEF(.AREA.,'RoofProf',#48,8.0,6.0);
#96=IFCMATERIAL('Structural Steel S355',$,$);
#97=IFCMATERIAL('Concrete C30/37',$,$);
#98=IFCRELASSOCIATESMATERIAL('0RelMatSteel0000000001',#2,$,$,(#60,#70,#80),#96);
#99=IFCRELASSOCIATESMATERIAL('0RelMatConc00000000002',#2,$,$,(#50,#88),#97);
#100=IFCAIRTERMINAL('0TermSup00100000000001',#2,'SupplyDiffuser_AT1',$,$,#101,#102,'AT-SUP',.DIFFUSER.);
#101=IFCLOCALPLACEMENT(#25,#103);
#102=IFCPRODUCTDEFINITIONSHAPE($,$,(#104));
#103=IFCAXIS2PLACEMENT3D(#105,$,$);
#105=IFCCARTESIANPOINT((2.0,3.0,3.2));
#104=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#106));
#106=IFCEXTRUDEDAREASOLID(#107,#11,#13,0.15);
#107=IFCRECTANGLEPROFILEDEF(.AREA.,'SupProf',#48,0.6,0.6);
#110=IFCAIRTERMINAL('0TermExh00200000000002',#2,'ExhaustGrille_AT2',$,$,#111,#112,'AT-EXH',.GRILLE.);
#111=IFCLOCALPLACEMENT(#25,#113);
#112=IFCPRODUCTDEFINITIONSHAPE($,$,(#114));
#113=IFCAXIS2PLACEMENT3D(#115,$,$);
#115=IFCCARTESIANPOINT((6.5,3.0,3.2));
#114=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#116));
#116=IFCEXTRUDEDAREASOLID(#117,#11,#13,0.15);
#117=IFCRECTANGLEPROFILEDEF(.AREA.,'ExhProf',#48,0.5,0.5);
#120=IFCTANK('0Tank00100000000000001',#2,'CampusWaterTank',$,$,#121,#122,'TK-01',.STORAGE.);
#121=IFCLOCALPLACEMENT(#25,#123);
#122=IFCPRODUCTDEFINITIONSHAPE($,$,(#124));
#123=IFCAXIS2PLACEMENT3D(#125,$,$);
#125=IFCCARTESIANPOINT((-4.0,0.0,10.0));
#124=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#126));
#126=IFCEXTRUDEDAREASOLID(#127,#11,#13,2.0);
#127=IFCRECTANGLEPROFILEDEF(.AREA.,'TankProf',#48,2.0,2.0);
#130=IFCPIPESEGMENT('0Pipe00100000000000001',#2,'ChilledWaterMain_P1',$,$,#131,#132,'PW-01',.RIGIDSEGMENT.);
#131=IFCLOCALPLACEMENT(#25,#133);
#132=IFCPRODUCTDEFINITIONSHAPE($,$,(#134));
#133=IFCAXIS2PLACEMENT3D(#135,$,$);
#135=IFCCARTESIANPOINT((0.0,1.0,1.0));
#134=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#136));
#136=IFCEXTRUDEDAREASOLID(#137,#11,#14,6.0);
#137=IFCCIRCLEPROFILEDEF(.AREA.,'PipeProf',#48,0.075);
#138=IFCPIPEFITTING('0PipeFit00100000000001',#2,'Elbow_PF1',$,$,#139,#140,'PF-01',.BEND.);
#139=IFCLOCALPLACEMENT(#25,#141);
#140=IFCPRODUCTDEFINITIONSHAPE($,$,(#142));
#141=IFCAXIS2PLACEMENT3D(#143,$,$);
#143=IFCCARTESIANPOINT((6.0,1.0,1.0));
#142=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#144));
#144=IFCCIRCLEPROFILEDEF(.AREA.,'FitProf',#48,0.08);
#145=IFCDISTRIBUTIONPORT('0PortW0010000000000001',#2,'PipeOutPort',$,$,#131,$,.SOURCE.,.CHILLEDWATER.,$);
#146=IFCDISTRIBUTIONPORT('0PortW0020000000000002',#2,'FittingInPort',$,$,#139,$,.SINK.,.CHILLEDWATER.,$);
#147=IFCRELCONNECTSPORTTOELEMENT('0RelPW1000000000000001',#2,$,$,#145,#130);
#148=IFCRELCONNECTSPORTTOELEMENT('0RelPW2000000000000002',#2,$,$,#146,#138);
#149=IFCRELCONNECTSPORTS('0RelConnW0000000000001',#2,$,$,#145,#146,$);
#150=IFCELECTRICDISTRIBUTIONBOARD('0Mdp001000000000000001',#2,'MainPanel_MDP1',$,$,#151,$,'MDP-1',.MAINBOARD.);
#151=IFCLOCALPLACEMENT(#25,#152);
#152=IFCAXIS2PLACEMENT3D(#153,$,$);
#153=IFCCARTESIANPOINT((0.5,1.0,1.5));
#160=IFCLIGHTFIXTURE('0Light0010000000000001',#2,'LedTroffer_L1',$,$,#161,$,'L-01',.DIRECTIONSOURCE.);
#161=IFCLOCALPLACEMENT(#25,#162);
#162=IFCAXIS2PLACEMENT3D(#163,$,$);
#163=IFCCARTESIANPOINT((4.0,3.0,3.4));
#170=IFCRELCONTAINEDINSPATIALSTRUCTURE('0RelContainAll00000001',#2,$,$,(#50,#60,#70,#80,#88,#100,#110,#120,#130,#138,#150,#160),#24);
ENDSEC;
END-ISO-10303-21;
`;

describe("IFC Multi-Physics Exporters (Track O)", () => {
  it("exports simple-building.ifc to CalculiX FEA .inp with C3D4, S3, and analytical structural screening", () => {
    const index = indexIfcDocument(SIMPLE_BUILDING_IFC);
    const meshes = compileIfcDocument(index);
    const fea = exportIfcToCalculixFea(index, meshes);

    assert.strictEqual(fea.members.length, 5); // 3 walls + 2 slabs
    assert.ok(fea.c3d4ElementCount > 0, "Expected C3D4 tetrahedral elements for walls/ground slab");
    assert.ok(fea.s3ElementCount > 0, "Expected S3 shell elements for roof slab");
    assert.ok(fea.nodeCount > 10);
    assert.ok(fea.baseNodeCount >= 4);
    assert.ok(Math.abs(fea.baseElevationM - -0.2) < 1e-4, `Expected base elevation -0.2m, got ${fea.baseElevationM}`);

    // Verify required CalculiX cards
    assert.ok(fea.calculixInp.includes("*HEADING"));
    assert.ok(fea.calculixInp.includes("*NODE"));
    assert.ok(fea.calculixInp.includes("*ELEMENT, TYPE=C3D4"));
    assert.ok(fea.calculixInp.includes("*ELEMENT, TYPE=S3"));
    assert.ok(fea.calculixInp.includes("*MATERIAL, NAME=CONCRETE_C30"));
    assert.ok(fea.calculixInp.includes("*ELASTIC"));
    assert.ok(fea.calculixInp.includes("*DENSITY"));
    assert.ok(fea.calculixInp.includes("*SOLID SECTION"));
    assert.ok(fea.calculixInp.includes("*SHELL SECTION"));
    assert.ok(fea.calculixInp.includes("*STEP"));
    assert.ok(fea.calculixInp.includes("*STATIC"));
    assert.ok(fea.calculixInp.includes("*BOUNDARY"));
    assert.ok(fea.calculixInp.includes("*DLOAD"));

    // Physical sanity of deflection, mass, and von Mises stress
    assert.ok(fea.summary.totalMassKg > 10000);
    assert.ok(fea.summary.totalGravityLoadN > 100000);
    assert.ok(fea.summary.maxDeflectionM > 0 && fea.summary.maxDeflectionM < 0.05);
    assert.ok(fea.summary.maxVonMisesStressPa > 1e4 && fea.summary.maxVonMisesStressPa < 50e6);
  });

  it("exports simple-building.ifc to SU2 .cfg, OpenFOAM blockMeshDict, and Fanger PMV/PPD comfort scores", () => {
    const index = indexIfcDocument(SIMPLE_BUILDING_IFC);
    const meshes = compileIfcDocument(index);
    const cfd = exportIfcToIndoorCfd(index, meshes);

    assert.strictEqual(cfd.spaces.length, 3);
    assert.ok(cfd.inletCount >= 1, "Expected SupplyDiffuser01 inlet patch");
    assert.ok(cfd.openingPatchCount >= 2, "Expected OfficeEntryDoor and SouthOfficeWindow patches");

    // Verify SU2 .cfg keywords
    assert.ok(cfd.su2Config.includes("SOLVER= INC_RANS"));
    assert.ok(cfd.su2Config.includes("MARKER_INLET="));
    assert.ok(cfd.su2Config.includes("MARKER_OUTLET="));
    assert.ok(cfd.su2Config.includes("MARKER_HEATFLUX="));

    // Verify OpenFOAM blockMeshDict structure
    assert.ok(cfd.openFoamBlockMeshDict.includes("object      blockMeshDict;"));
    assert.ok(cfd.openFoamBlockMeshDict.includes("vertices"));
    assert.ok(cfd.openFoamBlockMeshDict.includes("hex (0 1 2 3 4 5 6 7)"));
    assert.ok(cfd.openFoamBlockMeshDict.includes("boundary"));

    // Verify diffuser assigned to Corridor_102 and physically valid PMV/PPD/ACH/Re
    const corridor = cfd.spaces.find((s) => s.name === "Corridor_102");
    assert.ok(corridor);
    assert.ok(corridor.assignedTerminals.includes("SupplyDiffuser01"));

    for (const sp of cfd.spaces) {
      assert.ok(sp.ach > 0.5 && sp.ach < 100, `Unexpected ACH ${sp.ach} for ${sp.name}`);
      assert.ok(sp.reynoldsNumber > 1000, `Unexpected Re ${sp.reynoldsNumber} for ${sp.name}`);
      assert.ok(sp.pmv >= -3.0 && sp.pmv <= 3.0, `Unexpected PMV ${sp.pmv} for ${sp.name}`);
      assert.ok(sp.ppd >= 5.0 && sp.ppd <= 100.0, `Unexpected PPD ${sp.ppd} for ${sp.name}`);
    }
  });

  it("extracts EPANET, OpenDSS, SWMM, and SSP XML campus utility networks from simple-building.ifc", () => {
    const index = indexIfcDocument(SIMPLE_BUILDING_IFC);
    const meshes = compileIfcDocument(index);
    const cosim = extractCampusUtilityNetworks(index, meshes);

    // EPANET checks
    assert.ok(cosim.epanet.inp.includes("[JUNCTIONS]"));
    assert.ok(cosim.epanet.inp.includes("[PIPES]"));
    assert.ok(cosim.epanet.inp.includes("[RESERVOIRS]"));
    assert.ok(cosim.epanet.junctionCount >= 3);
    assert.ok(cosim.epanet.pipeCount >= 3);
    assert.ok(cosim.epanet.totalDemandLps > 0.1);

    // OpenDSS checks
    assert.ok(cosim.opendss.dss.includes("New Circuit."));
    assert.ok(cosim.opendss.dss.includes("New Line."));
    assert.ok(cosim.opendss.dss.includes("New Load."));
    assert.ok(cosim.opendss.loadCount >= 3);
    assert.ok(cosim.opendss.totalKw > 0.5 && cosim.opendss.totalKw < 50);

    // SWMM checks
    assert.ok(cosim.swmm.inp.includes("[SUBCATCHMENTS]"));
    assert.ok(cosim.swmm.roofAreaM2 >= 40, `Expected roof area ~42m2, got ${cosim.swmm.roofAreaM2}`);
    assert.ok(cosim.swmm.subcatchmentCount >= 2);
    assert.ok(cosim.swmm.weightedImpervPct > 35 && cosim.swmm.weightedImpervPct <= 100);

    // SSP XML checks
    assert.ok(cosim.ssp.xml.includes("<ssd:SystemStructureDescription"));
    assert.ok(cosim.ssp.xml.includes('name="IFC_ThermalZones"'));
    assert.ok(cosim.ssp.xml.includes('name="EPANET_WaterNetwork"'));
    assert.ok(cosim.ssp.xml.includes('name="OpenDSS_PowerGrid"'));
    assert.ok(cosim.ssp.xml.includes('name="SWMM_Stormwater"'));
    assert.ok(cosim.ssp.xml.includes("T_zone_Office_101"));
    assert.strictEqual(cosim.ssp.componentCount, 4);
    assert.strictEqual(cosim.ssp.connectionCount, 4);
  });

  it("handles beams, columns, footings, plates, air terminals, and pipe networks accurately", () => {
    const index = indexIfcDocument(RICH_CAMPUS_MEP_STRUCT_IFC);
    const meshes = compileIfcDocument(index);

    // 1. FEA on beam/column/footing/plate/roof slab
    const fea = exportIfcToCalculixFea(index, meshes);
    assert.strictEqual(fea.members.length, 5);
    const girder = fea.members.find((m) => m.name === "MainGirder_B1");
    assert.ok(girder);
    assert.strictEqual(girder.materialName, "STRUCTURAL_STEEL_S355");
    assert.strictEqual(girder.elementType, "C3D4");
    assert.ok(Math.abs(girder.spanM - 7.0) < 1e-3);
    assert.ok(girder.maxDeflectionM > 1e-4 && girder.maxDeflectionM < 0.05);

    const plate = fea.members.find((m) => m.name === "DeckPlate_P1");
    assert.ok(plate);
    assert.strictEqual(plate.elementType, "S3");

    // 2. CFD with both supply & exhaust IFCAIRTERMINAL
    const cfd = exportIfcToIndoorCfd(index, meshes);
    assert.strictEqual(cfd.spaces.length, 1);
    assert.strictEqual(cfd.inletCount, 1);
    assert.strictEqual(cfd.outletCount, 1);
    assert.ok(cfd.su2Config.includes("inlet_SupplyDiffuser_AT1"));
    assert.ok(cfd.su2Config.includes("outlet_ExhaustGrille_AT2"));
    assert.ok(cfd.spaces[0]!.pmv >= -2.5 && cfd.spaces[0]!.pmv <= 2.5);

    // 3. Campus co-sim with explicit pipe segment, fitting, tank, distribution board & light
    const cosim = extractCampusUtilityNetworks(index);
    assert.ok(cosim.epanet.inp.includes("RES_CampusWaterTank"));
    assert.ok(cosim.epanet.inp.includes("P_ChilledWaterMain_P1"));
    assert.ok(cosim.epanet.pipeCount >= 2);
    assert.ok(cosim.opendss.dss.includes("L_MainPanel_MDP1"));
    assert.ok(cosim.opendss.dss.includes("LD_LedTroffer_L1"));
    assert.ok(cosim.swmm.roofAreaM2 >= 45);
  });
});
