// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { indexIfcDocument } from "../src/indexing.js";
import {
  IFC4X3_EXTENDED_ENTITIES,
  IFC_COMBINED_SCHEMA_ENTITIES,
  evaluateExpressWhereRules,
  getExtendedAttributes,
  isExtendedSubtypeOf,
} from "../src/schema-gen/ifc4x3-catalog.js";
import { IFC_SCHEMA_ENTITIES } from "../src/schema.js";

const SIMPLE_BUILDING_PATH = path.resolve(import.meta.dirname, "../examples/simple-building.ifc");

const HEADER = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('where-test.ifc','2026-12-06T00:00:00',('ModelScript'),('ModelScript'),'Test','Test','');
FILE_SCHEMA(('IFC4X3_ADD2'));
ENDSEC;
DATA;`;

const FOOTER = `ENDSEC;
END-ISO-10303-21;`;

function wrapSpf(body: string): string {
  return `${HEADER}\n${body}\n${FOOTER}\n`;
}

describe("Track X: Extended IFC4X3_ADD2 Catalog & Executable EXPRESS WHERE Engine", () => {
  it("exports 230+ distinct extended entities and 400+ combined schema entities with valid acyclic inheritance", () => {
    const extKeys = Object.keys(IFC4X3_EXTENDED_ENTITIES);
    const combinedKeys = Object.keys(IFC_COMBINED_SCHEMA_ENTITIES);

    assert.ok(extKeys.length >= 230, `Expected >= 230 extended entities, got ${extKeys.length}`);
    assert.ok(combinedKeys.length >= 400, `Expected >= 400 combined entities, got ${combinedKeys.length}`);

    // Ensure IFC4X3_EXTENDED_ENTITIES is strictly disjoint from IFC_SCHEMA_ENTITIES
    const overlaps = extKeys.filter((k) => Object.prototype.hasOwnProperty.call(IFC_SCHEMA_ENTITIES, k));
    assert.deepEqual(overlaps, [], `Unexpected overlap with IFC_SCHEMA_ENTITIES: ${overlaps.join(", ")}`);

    // Ensure every supertype exists and inheritance chains are acyclic
    for (const [key, def] of Object.entries(IFC_COMBINED_SCHEMA_ENTITIES)) {
      if (def.supertype) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(IFC_COMBINED_SCHEMA_ENTITIES, def.supertype),
          `Entity ${key} references unknown supertype ${def.supertype}`,
        );
      }
      const seen = new Set<string>();
      let cur: string | undefined = key;
      while (cur) {
        assert.ok(!seen.has(cur), `Inheritance cycle detected at ${cur}`);
        seen.add(cur);
        cur = IFC_COMBINED_SCHEMA_ENTITIES[cur]?.supertype;
      }
    }
  });

  it("covers requested Civil, Structural, MEP, Scheduling/Cost/Resource, and Geometry entities", () => {
    const required = [
      "IFCMARINEPART",
      "IFCCOURSE",
      "IFCGEOTECHNICALASSEMBLY",
      "IFCGEOMODEL",
      "IFCGEOSLICE",
      "IFCTENDONCONDUIT",
      "IFCCAISSONFOUNDATION",
      "IFCDEEPFOUNDATION",
      "IFCBEARING",
      "IFCVIBRATIONDAMPER",
      "IFCVIBRATIONISOLATOR",
      "IFCSTRUCTURALACTIVITY",
      "IFCSTRUCTURALLINEARACTION",
      "IFCSTRUCTURALPLANARACTION",
      "IFCSTRUCTURALPOINTACTION",
      "IFCSTRUCTURALCURVEMEMBERVARYING",
      "IFCSTRUCTURALSURFACEMEMBERVARYING",
      "IFCSTRUCTURALCURVECONNECTION",
      "IFCSTRUCTURALSURFACECONNECTION",
      "IFCSTRUCTURALANALYSISMODEL",
      "IFCSTRUCTURALLOADGROUP",
      "IFCSTRUCTURALLOADCASE",
      "IFCSTRUCTURALLOADCONFIGURATION",
      "IFCSTRUCTURALRESULTGROUP",
      "IFCAIRTOAIRHEATRECOVERY",
      "IFCBURNER",
      "IFCCONDENSER",
      "IFCCOOLEDBEAM",
      "IFCCOOLINGTOWER",
      "IFCEVAPORATIVECOOLER",
      "IFCEVAPORATOR",
      "IFCTUBEBUNDLE",
      "IFCUNITARYEQUIPMENT",
      "IFCUNITARYCONTROLELEMENT",
      "IFCINTERCEPTOR",
      "IFCSTACKTERMINAL",
      "IFCMEDICALDEVICE",
      "IFCELECTRICFLOWSTORAGEDEVICE",
      "IFCELECTRICGENERATOR",
      "IFCELECTRICMOTOR",
      "IFCELECTRICTIMECONTROL",
      "IFCLAMP",
      "IFCMOTORCONNECTION",
      "IFCOUTLET",
      "IFCPROTECTIVEDEVICETRIPPINGUNIT",
      "IFCSOLARDEVICE",
      "IFCTRANSFORMER",
      "IFCAUDIOVISUALAPPLIANCE",
      "IFCCOMMUNICATIONSAPPLIANCE",
      "IFCFLOWINSTRUMENT",
      "IFCCONDUITSEGMENT",
      "IFCCONDUITFITTING",
      "IFCFLOWMETER",
      "IFCWORKPLAN",
      "IFCWORKCALENDAR",
      "IFCWORKTIME",
      "IFCRECURRENCEPATTERN",
      "IFCTIMEPERIOD",
      "IFCCOSTSCHEDULE",
      "IFCCOSTITEM",
      "IFCCOSTVALUE",
      "IFCCONSTRUCTIONRESOURCE",
      "IFCCREWRESOURCE",
      "IFCLABORRESOURCE",
      "IFCCONSTRUCTIONEQUIPMENTRESOURCE",
      "IFCCONSTRUCTIONMATERIALRESOURCE",
      "IFCSUBCONTRACTRESOURCE",
      "IFCACTOR",
      "IFCOCCUPANT",
      "IFCINVENTORY",
      "IFCASSET",
      "IFCADVANCEDBREPWITHVOIDS",
      "IFCADVANCEDFACE",
      "IFCBSPLINESURFACEWITHKNOTS",
      "IFCRATIONALBSPLINESURFACEWITHKNOTS",
      "IFCCYLINDRICALSURFACE",
      "IFCSPHERICALSURFACE",
      "IFCTOROIDALSURFACE",
      "IFCEDGELOOP",
      "IFCORIENTEDEDGE",
      "IFCEDGECURVE",
      "IFCVERTEXPOINT",
      "IFCSECTIONEDSOLIDHORIZONTAL",
      "IFCCLOTHOID",
      "IFCCOSINESPIRAL",
      "IFCSINESPIRAL",
      "IFCTHIRDORDERPOLYNOMIALSPIRAL",
      "IFCPRESENTATIONLAYERASSIGNMENT",
    ];
    for (const key of required) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(IFC_COMBINED_SCHEMA_ENTITIES, key),
        `Expected ${key} in IFC_COMBINED_SCHEMA_ENTITIES`,
      );
    }
  });

  it("resolves isExtendedSubtypeOf and getExtendedAttributes across core and extended entities", () => {
    // 1. IFCBRIDGE
    assert.equal(isExtendedSubtypeOf("IFCBRIDGE", "IFCFACILITY"), true);
    assert.equal(isExtendedSubtypeOf("IfcBridge", "IfcSpatialStructureElement"), true);
    assert.equal(isExtendedSubtypeOf("IFCBRIDGE", "IFCROOT"), true);
    assert.equal(isExtendedSubtypeOf("IFCBRIDGE", "IFCELEMENT"), false);
    const bridgeAttrs = getExtendedAttributes("IFCBRIDGE").map((x) => x.name);
    assert.equal(bridgeAttrs[0], "GlobalId");
    assert.ok(bridgeAttrs.includes("LongName"));
    assert.ok(bridgeAttrs.includes("CompositionType"));
    assert.equal(bridgeAttrs[bridgeAttrs.length - 1], "PredefinedType");

    // 2. IFCRAILWAY
    assert.equal(isExtendedSubtypeOf("IFCRAILWAY", "IFCFACILITY"), true);
    assert.equal(isExtendedSubtypeOf("IFCRAILWAY", "IFCROOT"), true);
    const railAttrs = getExtendedAttributes("IFCRAILWAY").map((x) => x.name);
    assert.equal(railAttrs[0], "GlobalId");
    assert.equal(railAttrs[railAttrs.length - 1], "PredefinedType");

    // 3. IFCCHILLER
    assert.equal(isExtendedSubtypeOf("IFCCHILLER", "IFCENERGYCONVERSIONDEVICE"), true);
    assert.equal(isExtendedSubtypeOf("IFCCHILLER", "IFCDISTRIBUTIONFLOWELEMENT"), true);
    assert.equal(isExtendedSubtypeOf("IFCCHILLER", "IFCELEMENT"), true);
    assert.equal(isExtendedSubtypeOf("IFCCHILLER", "IFCROOT"), true);
    const chillerAttrs = getExtendedAttributes("IFCCHILLER").map((x) => x.name);
    assert.ok(chillerAttrs.includes("Tag"));
    assert.equal(chillerAttrs[chillerAttrs.length - 1], "PredefinedType");

    // 4. IFCSTRUCTURALCURVEMEMBER
    assert.equal(isExtendedSubtypeOf("IFCSTRUCTURALCURVEMEMBER", "IFCSTRUCTURALMEMBER"), true);
    assert.equal(isExtendedSubtypeOf("IFCSTRUCTURALCURVEMEMBER", "IFCSTRUCTURALITEM"), true);
    assert.equal(isExtendedSubtypeOf("IFCSTRUCTURALCURVEMEMBER", "IFCPRODUCT"), true);
    const scmAttrs = getExtendedAttributes("IFCSTRUCTURALCURVEMEMBER").map((x) => x.name);
    assert.ok(scmAttrs.includes("ObjectPlacement"));
    assert.ok(scmAttrs.includes("Axis"));

    // 5. IFCADVANCEDBREP
    assert.equal(isExtendedSubtypeOf("IFCADVANCEDBREP", "IFCMANIFOLDSOLIDBREP"), true);
    assert.equal(isExtendedSubtypeOf("IFCADVANCEDBREP", "IFCSOLIDMODEL"), true);
    assert.equal(isExtendedSubtypeOf("IFCADVANCEDBREP", "IFCGEOMETRICREPRESENTATIONITEM"), true);
    const advBrepAttrs = getExtendedAttributes("IFCADVANCEDBREP").map((x) => x.name);
    assert.deepEqual(advBrepAttrs, ["Outer"]);

    // 6. IFCCOSTITEM (extended entity)
    assert.equal(isExtendedSubtypeOf("IFCCOSTITEM", "IFCCONTROL"), true);
    assert.equal(isExtendedSubtypeOf("IFCCOSTITEM", "IFCOBJECT"), true);
    assert.equal(isExtendedSubtypeOf("IFCCOSTITEM", "IFCROOT"), true);
    assert.equal(isExtendedSubtypeOf("IFCCOSTITEM", "IFCPRODUCT"), false);
    const costItemAttrs = getExtendedAttributes("IFCCOSTITEM").map((x) => x.name);
    assert.deepEqual(costItemAttrs, [
      "GlobalId",
      "OwnerHistory",
      "Name",
      "Description",
      "ObjectType",
      "Identification",
      "PredefinedType",
      "CostValues",
      "CostQuantities",
    ]);

    // Extended multi-hop civil & geometry chains
    assert.equal(isExtendedSubtypeOf("IFCCAISSONFOUNDATION", "IFCBUILTELEMENT"), true);
    assert.equal(isExtendedSubtypeOf("IFCRATIONALBSPLINESURFACEWITHKNOTS", "IFCSURFACE"), true);
    assert.equal(isExtendedSubtypeOf("IFCCLOTHOID", "IFCCURVE"), true);
  });

  it("passes evaluateExpressWhereRules on simple-building.ifc with zero errors", () => {
    const text = fs.readFileSync(SIMPLE_BUILDING_PATH, "utf-8");
    const index = indexIfcDocument(text);
    const diags = evaluateExpressWhereRules(index);
    const errors = diags.filter((d) => d.severity === "error");
    assert.equal(
      errors.length,
      0,
      `Expected 0 WHERE errors on simple-building.ifc, got: ${JSON.stringify(errors, null, 2)}`,
    );
  });

  it("catches seeded EXPRESS WHERE violations across all normative rules", () => {
    const badIfc = wrapSpf(`
#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9A',$,'Proj1',$,$,$,$,$,#2);
#2=IFCUNITASSIGNMENT((#3,#4));
#3=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#4=IFCSIUNIT($,.AREAUNIT.,$,$);
#5=IFCPROJECT('1YvctVUKr0kugbFTf53O9B',$,'DuplicateProj',$,$,$,$,$,#2);
#6=IFCWALL('',$,'EmptyGuidWall',$,$,#10,$,$,.STANDARD.);
#7=IFCWALL('bad-guid',$,'ShortGuidWall',$,$,#10,$,$,.STANDARD.);
#10=IFCLOCALPLACEMENT(#11,#12);
#11=IFCLOCALPLACEMENT(#10,$);
#12=IFCAXIS2PLACEMENT3D(#13,$,$);
#13=IFCCARTESIANPOINT((0.,0.,0.));
#14=IFCDIRECTION((0.,0.,0.));
#15=IFCRECTANGLEPROFILEDEF(.AREA.,'BadRect',$,0.0,-2.0);
#16=IFCCIRCLEPROFILEDEF(.AREA.,'BadCircle',$,0.0);
#17=IFCCIRCLEHOLLOWPROFILEDEF(.AREA.,'BadHollow',$,0.1,0.15);
#18=IFCEXTRUDEDAREASOLID(#15,#12,#14,-3.0);
#19=IFCAXIS1PLACEMENT(#13,#14);
#20=IFCREVOLVEDAREASOLID(#15,#12,#19,0.0);
#21=IFCSWEPTDISKSOLID(#22,0.05,0.08,$,$);
#22=IFCPOLYLINE((#13,#13));
#23=IFCMATERIALLAYER($,0.0,$,'ZeroLayer',$,$,$);
#24=IFCDOOR('2YvctVUKr0kugbFTf53O9C',$,'BadDoor',$,$,#10,$,'D1',0.0,0.9,.DOOR.,.SINGLE_SWING_LEFT.,$);
#25=IFCWINDOW('3YvctVUKr0kugbFTf53O9D',$,'BadWindow',$,$,#10,$,'W1',1.2,-0.5,.WINDOW.,.SINGLE_PANEL.,$);
#26=IFCSPACE('4YvctVUKr0kugbFTf53O9E',$,'Space1',$,$,#10,$,$,.ELEMENT.,.INTERNAL.,0.0);
#27=IFCRELSPACEBOUNDARY('5YvctVUKr0kugbFTf53O9F',$,$,$,#26,$,$,.PHYSICAL.,.EXTERNAL.);
#28=IFCRELSPACEBOUNDARY('6YvctVUKr0kugbFTf53O9G',$,$,$,#12,#6,$,.PHYSICAL.,.INTERNAL.);
`);

    const index = indexIfcDocument(badIfc);
    const diags = evaluateExpressWhereRules(index);
    const msgs = diags.map((d) => d.message);

    const expectRule = (ruleId: string) => {
      assert.ok(
        msgs.some((m) => m.includes(ruleId)),
        `Expected diagnostic mentioning '${ruleId}', got:\n${msgs.join("\n")}`,
      );
    };

    expectRule("IfcProject.SingleProjectRoot");
    expectRule("IfcRoot.ValidGlobalId");
    expectRule("IfcExtrudedAreaSolid.ValidExtrusionDepth");
    expectRule("IfcDirection.MagnitudeGreaterZero");
    expectRule("IfcRectangleProfileDef.PositiveDimensions");
    expectRule("IfcCircleProfileDef.PositiveRadius");
    expectRule("IfcCircleHollowProfileDef.ValidWallThickness");
    expectRule("IfcMaterialLayer.NormalizedLayerThickness");
    expectRule("IFCDOOR.PositiveOverallDimensions");
    expectRule("IFCWINDOW.PositiveOverallDimensions");
    expectRule("IfcLocalPlacement.ValidPlacementReferenceLoop");
    expectRule("IfcRelSpaceBoundary.ValidSpaceElementPairing");
    expectRule("IfcSIUnit.ValidUnitNameAndDimensions");
    expectRule("IfcRevolvedAreaSolid.ValidRevolutionAngle");
    expectRule("IfcSweptDiskSolid.ValidRadius");

    // Also verify invalid 22-char GlobalId warning is caught
    assert.ok(
      diags.some((d) => d.code === "IFC2004" && d.globalId === "bad-guid"),
      "Expected IFC2004 warning for invalid GlobalId 'bad-guid'",
    );

    // Also verify missing IfcProject root is caught when no IFCPROJECT exists
    const noProjIndex = indexIfcDocument(wrapSpf(`#1=IFCCARTESIANPOINT((0.,0.,0.));`));
    const noProjDiags = evaluateExpressWhereRules(noProjIndex);
    assert.ok(
      noProjDiags.some((d) => d.message.includes("IfcProject.SingleProjectRoot")),
      "Expected IfcProject.SingleProjectRoot violation when IFCPROJECT is missing",
    );
  });
});
