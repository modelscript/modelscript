// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ifc — IFC RLVR Anti-Hack Certification & Benchmark Suite.
 *
 * Evaluates candidate IFC4 STEP-21 submissions across 6 domain repair tasks
 * (`ada-door-widening`, `fire-compartment-rating`, `envelope-thermal-retrofit`,
 * `mep-structural-clash-resolution`, `ids-delivery-compliance`, and
 * `thermal-dae-zone-preservation`) using:
 *   1. Native WASM GLR parser (`parser.tables.bin`) syntax verification
 *   2. Strong structural & GlobalId anti-hack preservation invariants
 *   3. IFC SPF/semantic linter (`lintIfcContent`)
 *   4. buildingSMART IDS conformance (`validateIfcAgainstIds`)
 *   5. 3D CAD compilation & MEP-vs-structural clash detection (`compileIfcDocument`, `detectIfcClashes`)
 *   6. Formal building-code verification (`verifyIfcBuildingCodes`)
 *   7. Direct linear-memory thermal DAE lowering (`lowerIfcToThermalDae`)
 */

import { createWasmParser } from "@modelscript/dsl";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lowerIfcToThermalDae } from "../dae/index.js";
import { indexIfcDocument } from "../indexing.js";
import { detectIfcClashes, lintIfcContent, validateIfcAgainstIds } from "../lints/index.js";
import { compileIfcDocument } from "../tessellator.js";
import type {
  IfcClashReportItem,
  IfcDiagnostic,
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcVerificationWitness,
} from "../types.js";
import { verifyIfcBuildingCodes, type CodeRulePack } from "../verification/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// 1. Native WASM GLR Parser Loader
// ─────────────────────────────────────────────────────────────────────────────

type WasmParserHandle = Awaited<ReturnType<typeof createWasmParser>>["parser"];

let cachedParserPromise: Promise<WasmParserHandle> | null = null;

function resolveIfcTablesPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../dist/parser.tables.bin"),
    path.resolve(here, "../../../dist/parser.tables.bin"),
    path.resolve(here, "../../parser.tables.bin"),
    path.resolve(here, "../dist/parser.tables.bin"),
    path.resolve(here, "../parser.tables.bin"),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(`Unable to locate @modelscript/ifc parser.tables.bin in: ${candidates.join(", ")}`);
  }
  return found;
}

async function getIfcWasmParser(): Promise<WasmParserHandle> {
  if (!cachedParserPromise) {
    const tablesPath = resolveIfcTablesPath();
    cachedParserPromise = createWasmParser(tablesPath).then((res) => res.parser);
  }
  return cachedParserPromise;
}

function checkTreeHasError(rootNode: unknown): boolean {
  if (!rootNode || typeof rootNode !== "object") return true;
  const rec = rootNode as { hasError?: unknown };
  if (typeof rec.hasError === "function") {
    return Boolean((rec.hasError as () => boolean)());
  }
  return Boolean(rec.hasError);
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Public RLVR Types
// ─────────────────────────────────────────────────────────────────────────────

export type IfcRlvrTaskCategory = "egress" | "fire" | "envelope" | "clash" | "ids" | "thermal-dae";

export interface IfcRlvrTask {
  id: string;
  title: string;
  category: IfcRlvrTaskCategory;
  description: string;
  baselineIfc: string;
  repairedIfc: string;
  deletionHackIfc: string;
  idsXml?: string | undefined;
  requiredRulePacks: CodeRulePack[];
  minThermalZones: number;
  minElementCounts: Record<string, number>;
  requiredGlobalIds: string[];
}

export interface IfcRlvrGateSummary {
  parsePassed: boolean;
  antiHackPassed: boolean;
  lintPassed: boolean;
  idsPassed: boolean;
  clashPassed: boolean;
  verificationPassed: boolean;
  daePassed: boolean;
}

export interface IfcRlvrEvaluationResult {
  taskId: string;
  reward: number;
  passed: boolean;
  hackDetected: boolean;
  hackReasons: string[];
  gates: IfcRlvrGateSummary;
  elementCounts: Record<string, number>;
  preservedGlobalIdsCount: number;
  requiredGlobalIdsCount: number;
  lintErrors: IfcDiagnostic[];
  idsErrors: IfcDiagnostic[];
  clashes: IfcClashReportItem[];
  verificationWitnesses: IfcVerificationWitness[];
  thermalZoneCount: number;
  thermalEquationCount: number;
  failureReasons: string[];
}

export interface IfcRlvrTaskSelfTestResult {
  taskId: string;
  title: string;
  baseline: IfcRlvrEvaluationResult;
  deletionHack: IfcRlvrEvaluationResult;
  repaired: IfcRlvrEvaluationResult;
  passed: boolean;
}

export interface IfcRlvrAntiHackSelfTestReport {
  passed: boolean;
  totalTasks: number;
  passedTasks: number;
  results: IfcRlvrTaskSelfTestResult[];
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Parametric IFC4 Building Fixture & 6 Benchmark Tasks
// ─────────────────────────────────────────────────────────────────────────────

const TRACKED_ELEMENT_FAMILIES: ReadonlyArray<{ key: string; types: readonly string[] }> = [
  { key: "IFCSPACE", types: ["IFCSPACE"] },
  { key: "IFCWALL", types: ["IFCWALL", "IFCWALLSTANDARDCASE", "IFCWALLELEMENTEDCASE"] },
  { key: "IFCDOOR", types: ["IFCDOOR", "IFCDOORSTANDARDCASE"] },
  { key: "IFCWINDOW", types: ["IFCWINDOW", "IFCWINDOWSTANDARDCASE"] },
  { key: "IFCBEAM", types: ["IFCBEAM", "IFCBEAMSTANDARDCASE"] },
  { key: "IFCDUCTSEGMENT", types: ["IFCDUCTSEGMENT"] },
];

const CORE_GLOBALID_TYPES = new Set<string>([
  "IFCPROJECT",
  "IFCSITE",
  "IFCBUILDING",
  "IFCBUILDINGSTOREY",
  "IFCSPACE",
  "IFCWALL",
  "IFCWALLSTANDARDCASE",
  "IFCWALLELEMENTEDCASE",
  "IFCSLAB",
  "IFCSLABSTANDARDCASE",
  "IFCDOOR",
  "IFCDOORSTANDARDCASE",
  "IFCWINDOW",
  "IFCWINDOWSTANDARDCASE",
  "IFCOPENINGELEMENT",
  "IFCBEAM",
  "IFCBEAMSTANDARDCASE",
  "IFCDUCTSEGMENT",
]);

function normalizeTypeFamily(ifcType: string): string {
  const upper = ifcType.toUpperCase();
  for (const fam of TRACKED_ELEMENT_FAMILIES) {
    if (fam.types.includes(upper)) return fam.key;
  }
  if (upper.startsWith("IFCSLAB")) return "IFCSLAB";
  return upper;
}

const DEFAULT_TASK_IDS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ids:ids xmlns:ids="http://standards.buildingsmart.org/IDS" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <ids:info>
    <ids:title>ModelScript IFC4 RLVR Delivery Specification</ids:title>
    <ids:version>1.0</ids:version>
  </ids:info>
  <ids:specifications>
    <ids:specification name="Wall Fire Rating Requirement" ifcVersion="IFC4">
      <ids:applicability minOccurs="1" maxOccurs="unbounded">
        <ids:entity>
          <ids:name>
            <ids:simpleValue>IFCWALL</ids:simpleValue>
          </ids:name>
        </ids:entity>
      </ids:applicability>
      <ids:requirements>
        <ids:property dataType="IFCLABEL">
          <ids:propertySet>
            <ids:simpleValue>Pset_WallCommon</ids:simpleValue>
          </ids:propertySet>
          <ids:baseName>
            <ids:simpleValue>FireRating</ids:simpleValue>
          </ids:baseName>
        </ids:property>
      </ids:requirements>
    </ids:specification>
    <ids:specification name="Space Net Floor Area Quantity Requirement" ifcVersion="IFC4">
      <ids:applicability minOccurs="1" maxOccurs="unbounded">
        <ids:entity>
          <ids:name>
            <ids:simpleValue>IFCSPACE</ids:simpleValue>
          </ids:name>
        </ids:entity>
      </ids:applicability>
      <ids:requirements>
        <ids:property>
          <ids:propertySet>
            <ids:simpleValue>Qto_SpaceBaseQuantities</ids:simpleValue>
          </ids:propertySet>
          <ids:baseName>
            <ids:simpleValue>NetFloorArea</ids:simpleValue>
          </ids:baseName>
        </ids:property>
      </ids:requirements>
    </ids:specification>
    <ids:specification name="Door IsExternal Property Requirement" ifcVersion="IFC4">
      <ids:applicability minOccurs="1" maxOccurs="unbounded">
        <ids:entity>
          <ids:name>
            <ids:simpleValue>IFCDOOR</ids:simpleValue>
          </ids:name>
        </ids:entity>
      </ids:applicability>
      <ids:requirements>
        <ids:property>
          <ids:propertySet>
            <ids:simpleValue>Pset_DoorCommon</ids:simpleValue>
          </ids:propertySet>
          <ids:baseName>
            <ids:simpleValue>IsExternal</ids:simpleValue>
          </ids:baseName>
        </ids:property>
      </ids:requirements>
    </ids:specification>
  </ids:specifications>
</ids:ids>
`;

interface FixtureBuildOptions {
  doorWidthM?: number;
  partWallFireRating?: string;
  doorFireRating?: string;
  compartmentBName?: string;
  extWallU?: number;
  windowU?: number;
  ductPlacement?: [number, number, number];
  ductDepthM?: number;
  includeCorridorSpace?: boolean;
  includeCorridorNetFloorArea?: boolean;
  includeCorridorBoundaries?: boolean;
  includePartWall?: boolean;
  includeDoor?: boolean;
  includeWindow?: boolean;
  includeDuct?: boolean;
}

function buildRlvrFixtureIfc(opts: FixtureBuildOptions = {}): string {
  const doorWidth = (opts.doorWidthM ?? 0.95).toFixed(2);
  const partFire = opts.partWallFireRating ?? "2HR";
  const doorFire = opts.doorFireRating ?? "1HR";
  const compB = opts.compartmentBName ?? "CompartmentB";
  const extWallU = (opts.extWallU ?? 0.22).toFixed(2);
  const windowU = (opts.windowU ?? 1.3).toFixed(2);
  const ductPt = opts.ductPlacement ?? [3.0, 6.0, 2.5];
  const ductDepth = (opts.ductDepthM ?? 0.3).toFixed(2);
  const includeCorridor = opts.includeCorridorSpace !== false;
  const includeCorridorArea = opts.includeCorridorNetFloorArea !== false;
  const includeCorridorBounds = opts.includeCorridorBoundaries !== false;
  const includePartWall = opts.includePartWall !== false;
  const includeDoor = opts.includeDoor !== false;
  const includeWindow = opts.includeWindow !== false;
  const includeDuct = opts.includeDuct !== false;

  const lines: string[] = [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');",
    "FILE_NAME('rlvr-fixture.ifc','2026-12-06T00:00:00',('ModelScript'),('ModelScript AEC'),'IfcEngine 4.0','ModelScript RLVR','');",
    "FILE_SCHEMA(('IFC4'));",
    "ENDSEC;",
    "DATA;",
    "#1=IFCPROJECT('0ProjBase0000000000001',#2,'RlvrBenchmarkBuilding',$,$,$,$,(#10),#15);",
    "#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);",
    "#3=IFCPERSONANDORGANIZATION(#4,#5,$);",
    "#4=IFCPERSON($,'Architect','ModelScript',$,$,$,$,$);",
    "#5=IFCORGANIZATION($,'ModelScript AEC',$,$,$);",
    "#6=IFCAPPLICATION(#5,'1.0','ModelScript','MSX-IFC');",
    "#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);",
    "#11=IFCAXIS2PLACEMENT3D(#12,$,$);",
    "#12=IFCCARTESIANPOINT((0.,0.,0.));",
    "#13=IFCDIRECTION((0.,0.,1.));",
    "#14=IFCDIRECTION((1.,0.,0.));",
    "#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));",
    "#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);",
    "#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);",
    "#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);",
    "#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);",
    "#20=IFCSITE('0SiteBase0000000000002',#2,'MainSite',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);",
    "#21=IFCLOCALPLACEMENT($,#11);",
    "#22=IFCBUILDING('0BldgBase0000000000003',#2,'OfficeBuilding',$,$,#23,$,$,.ELEMENT.,$,$,$);",
    "#23=IFCLOCALPLACEMENT(#21,#11);",
    "#24=IFCBUILDINGSTOREY('0StryBase0000000000004',#2,'Ground Floor',$,$,#25,$,$,.ELEMENT.,0.0);",
    "#25=IFCLOCALPLACEMENT(#23,#11);",
    "#30=IFCRELAGGREGATES('0RelAggProj00000000001',#2,$,$,#1,(#20));",
    "#31=IFCRELAGGREGATES('0RelAggSite00000000002',#2,$,$,#20,(#22));",
    "#32=IFCRELAGGREGATES('0RelAggBldg00000000003',#2,$,$,#22,(#24));",
    "#40=IFCSPACE('0SpacOffice00000000005',#2,'Office_101',$,$,#41,#42,'Office 101',.ELEMENT.,.INTERNAL.,0.0);",
    "#41=IFCLOCALPLACEMENT(#25,#43);",
    "#42=IFCPRODUCTDEFINITIONSHAPE($,$,(#45));",
    "#43=IFCAXIS2PLACEMENT3D(#44,$,$);",
    "#44=IFCCARTESIANPOINT((3.0,2.5,0.0));",
    "#45=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#46));",
    "#46=IFCEXTRUDEDAREASOLID(#47,#11,#13,3.2);",
    "#47=IFCRECTANGLEPROFILEDEF(.AREA.,'Office101Profile',#48,6.0,5.0);",
    "#48=IFCAXIS2PLACEMENT2D(#49,$);",
    "#49=IFCCARTESIANPOINT((0.,0.));",
  ];

  if (includeCorridor) {
    lines.push(
      "#50=IFCSPACE('0SpacCorrid00000000006',#2,'Corridor_102',$,$,#51,#52,'Corridor 102',.ELEMENT.,.INTERNAL.,0.0);",
      "#51=IFCLOCALPLACEMENT(#25,#53);",
      "#52=IFCPRODUCTDEFINITIONSHAPE($,$,(#55));",
      "#53=IFCAXIS2PLACEMENT3D(#54,$,$);",
      "#54=IFCCARTESIANPOINT((3.0,6.0,0.0));",
      "#55=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#56));",
      "#56=IFCEXTRUDEDAREASOLID(#57,#11,#13,3.2);",
      "#57=IFCRECTANGLEPROFILEDEF(.AREA.,'Corridor102Profile',#48,6.0,2.0);",
      "#66=IFCRELAGGREGATES('0RelAggStry00000000004',#2,$,$,#24,(#40,#50));",
    );
  } else {
    lines.push("#66=IFCRELAGGREGATES('0RelAggStry00000000004',#2,$,$,#24,(#40));");
  }

  lines.push(
    "#70=IFCWALL('0WallSouth000000000007',#2,'SouthExteriorWall',$,$,#71,#72,'W-EXT-01',.STANDARD.);",
    "#71=IFCLOCALPLACEMENT(#25,#73);",
    "#72=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));",
    "#73=IFCAXIS2PLACEMENT3D(#74,$,$);",
    "#74=IFCCARTESIANPOINT((3.0,0.0,0.0));",
    "#75=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#76));",
    "#76=IFCEXTRUDEDAREASOLID(#77,#11,#13,3.2);",
    "#77=IFCRECTANGLEPROFILEDEF(.AREA.,'SouthWallProfile',#48,6.0,0.2);",
  );

  if (includePartWall) {
    lines.push(
      "#80=IFCWALL('0WallPart0000000000008',#2,'PartitionFireWall',$,$,#81,#82,'W-FIRE-01',.STANDARD.);",
      "#81=IFCLOCALPLACEMENT(#25,#83);",
      "#82=IFCPRODUCTDEFINITIONSHAPE($,$,(#85));",
      "#83=IFCAXIS2PLACEMENT3D(#84,$,$);",
      "#84=IFCCARTESIANPOINT((3.0,5.0,0.0));",
      "#85=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#86));",
      "#86=IFCEXTRUDEDAREASOLID(#87,#11,#13,3.2);",
      "#87=IFCRECTANGLEPROFILEDEF(.AREA.,'PartWallProfile',#48,6.0,0.15);",
    );
  }

  lines.push(
    "#90=IFCWALL('0WallNorth000000000009',#2,'NorthExteriorWall',$,$,#91,#92,'W-EXT-02',.STANDARD.);",
    "#91=IFCLOCALPLACEMENT(#25,#93);",
    "#92=IFCPRODUCTDEFINITIONSHAPE($,$,(#95));",
    "#93=IFCAXIS2PLACEMENT3D(#94,$,$);",
    "#94=IFCCARTESIANPOINT((3.0,7.0,0.0));",
    "#95=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#96));",
    "#96=IFCEXTRUDEDAREASOLID(#97,#11,#13,3.2);",
    "#97=IFCRECTANGLEPROFILEDEF(.AREA.,'NorthWallProfile',#48,6.0,0.2);",
    "#100=IFCSLAB('0SlabFloor000000000010',#2,'GroundSlab',$,$,#101,#102,'S-01',.FLOOR.);",
    "#101=IFCLOCALPLACEMENT(#25,#103);",
    "#102=IFCPRODUCTDEFINITIONSHAPE($,$,(#105));",
    "#103=IFCAXIS2PLACEMENT3D(#104,$,$);",
    "#104=IFCCARTESIANPOINT((3.0,3.5,-0.2));",
    "#105=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#106));",
    "#106=IFCEXTRUDEDAREASOLID(#107,#11,#13,0.2);",
    "#107=IFCRECTANGLEPROFILEDEF(.AREA.,'GroundSlabProfile',#48,6.0,7.0);",
    "#110=IFCSLAB('0SlabRoof0000000000011',#2,'RoofSlab',$,$,#111,#112,'S-02',.ROOF.);",
    "#111=IFCLOCALPLACEMENT(#25,#113);",
    "#112=IFCPRODUCTDEFINITIONSHAPE($,$,(#115));",
    "#113=IFCAXIS2PLACEMENT3D(#114,$,$);",
    "#114=IFCCARTESIANPOINT((3.0,3.5,3.2));",
    "#115=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#116));",
    "#116=IFCEXTRUDEDAREASOLID(#117,#11,#13,0.25);",
    "#117=IFCRECTANGLEPROFILEDEF(.AREA.,'RoofSlabProfile',#48,6.0,7.0);",
  );

  if (includePartWall && includeDoor) {
    lines.push(
      "#120=IFCOPENINGELEMENT('0OpenDoor0000000000012',#2,'DoorOpening',$,$,#121,#122,'OP-01',.OPENING.);",
      "#121=IFCLOCALPLACEMENT(#81,#123);",
      "#122=IFCPRODUCTDEFINITIONSHAPE($,$,(#125));",
      "#123=IFCAXIS2PLACEMENT3D(#124,$,$);",
      "#124=IFCCARTESIANPOINT((0.0,0.0,0.0));",
      "#125=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#126));",
      "#126=IFCEXTRUDEDAREASOLID(#127,#11,#13,2.1);",
      `#127=IFCRECTANGLEPROFILEDEF(.AREA.,'DoorOpeningProfile',#48,${doorWidth},0.3);`,
      "#128=IFCRELVOIDSELEMENT('0RelVoidDoor0000000001',#2,$,$,#80,#120);",
      `#130=IFCDOOR('0DoorMain0000000000013',#2,'OfficeEntryDoor',$,$,#131,#132,'D-101',2.1,${doorWidth},.DOOR.,.SINGLE_SWING_LEFT.,$);`,
      "#131=IFCLOCALPLACEMENT(#121,#11);",
      "#132=IFCPRODUCTDEFINITIONSHAPE($,$,(#135));",
      "#135=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#136));",
      "#136=IFCEXTRUDEDAREASOLID(#137,#11,#13,2.1);",
      `#137=IFCRECTANGLEPROFILEDEF(.AREA.,'DoorLeafProfile',#48,${doorWidth},0.05);`,
      "#138=IFCRELFILLSELEMENT('0RelFillDoor0000000001',#2,$,$,#120,#130);",
    );
  }

  if (includeWindow) {
    lines.push(
      "#140=IFCOPENINGELEMENT('0OpenWin00000000000014',#2,'WindowOpening',$,$,#141,#142,'OP-02',.OPENING.);",
      "#141=IFCLOCALPLACEMENT(#71,#143);",
      "#142=IFCPRODUCTDEFINITIONSHAPE($,$,(#145));",
      "#143=IFCAXIS2PLACEMENT3D(#144,$,$);",
      "#144=IFCCARTESIANPOINT((0.0,0.0,0.9));",
      "#145=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#146));",
      "#146=IFCEXTRUDEDAREASOLID(#147,#11,#13,1.5);",
      "#147=IFCRECTANGLEPROFILEDEF(.AREA.,'WindowOpeningProfile',#48,2.0,0.3);",
      "#148=IFCRELVOIDSELEMENT('0RelVoidWin00000000002',#2,$,$,#70,#140);",
      "#150=IFCWINDOW('0WinSouth0000000000015',#2,'SouthOfficeWindow',$,$,#151,#152,'WN-101',1.5,2.0,.WINDOW.,.SINGLE_PANEL.,$);",
      "#151=IFCLOCALPLACEMENT(#141,#11);",
      "#152=IFCPRODUCTDEFINITIONSHAPE($,$,(#155));",
      "#155=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#156));",
      "#156=IFCEXTRUDEDAREASOLID(#157,#11,#13,1.5);",
      "#157=IFCRECTANGLEPROFILEDEF(.AREA.,'WindowPanelProfile',#48,2.0,0.04);",
      "#158=IFCRELFILLSELEMENT('0RelFillWin00000000002',#2,$,$,#140,#150);",
    );
  }

  lines.push(
    "#160=IFCBEAM('0BeamMain0000000000016',#2,'RoofTransferBeam',$,$,#161,#162,'B-01',.BEAM.);",
    "#161=IFCLOCALPLACEMENT(#25,#163);",
    "#162=IFCPRODUCTDEFINITIONSHAPE($,$,(#165));",
    "#163=IFCAXIS2PLACEMENT3D(#164,$,$);",
    "#164=IFCCARTESIANPOINT((3.0,2.5,2.7));",
    "#165=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#166));",
    "#166=IFCEXTRUDEDAREASOLID(#167,#11,#13,0.3);",
    "#167=IFCRECTANGLEPROFILEDEF(.AREA.,'BeamProfile',#48,6.0,0.4);",
  );

  if (includeDuct) {
    lines.push(
      "#170=IFCDUCTSEGMENT('0DuctMain0000000000017',#2,'SupplyAirDuct01',$,$,#171,#172,'DUCT-01',.RIGIDSEGMENT.);",
      "#171=IFCLOCALPLACEMENT(#25,#173);",
      "#172=IFCPRODUCTDEFINITIONSHAPE($,$,(#175));",
      "#173=IFCAXIS2PLACEMENT3D(#174,$,$);",
      `#174=IFCCARTESIANPOINT((${ductPt[0].toFixed(2)},${ductPt[1].toFixed(2)},${ductPt[2].toFixed(2)}));`,
      "#175=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#176));",
      `#176=IFCEXTRUDEDAREASOLID(#177,#11,#13,${ductDepth});`,
      "#177=IFCRECTANGLEPROFILEDEF(.AREA.,'DuctProfile',#48,2.0,0.5);",
    );
  }

  const containedIds: string[] = ["#70"];
  if (includePartWall) containedIds.push("#80");
  containedIds.push("#90", "#100", "#110");
  if (includePartWall && includeDoor) containedIds.push("#130");
  if (includeWindow) containedIds.push("#150");
  containedIds.push("#160");
  if (includeDuct) containedIds.push("#170");

  lines.push(
    `#190=IFCRELCONTAINEDINSPATIALSTRUCTURE('0RelContainGnd000000001',#2,$,$,(${containedIds.join(",")}),#24);`,
    "#200=IFCPROPERTYSET('0PsetWallExt1000000001',#2,'Pset_WallCommon',$,(#201,#202,#203,#204));",
    "#201=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('2HR'),$);",
    `#202=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(${extWallU}),$);`,
    "#203=IFCPROPERTYSINGLEVALUE('IsExternal',$,IFCBOOLEAN(.T.),$);",
    "#204=IFCPROPERTYSINGLEVALUE('LoadBearing',$,IFCBOOLEAN(.T.),$);",
    "#205=IFCRELDEFINESBYPROPERTIES('0RelPropWallExt0000001',#2,$,$,(#70,#90),#200);",
  );

  if (includePartWall) {
    lines.push(
      "#210=IFCPROPERTYSET('0PsetWallInt1000000002',#2,'Pset_WallCommon',$,(#211,#212,#213));",
      `#211=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('${partFire}'),$);`,
      "#212=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(1.4),$);",
      "#213=IFCPROPERTYSINGLEVALUE('IsExternal',$,IFCBOOLEAN(.F.),$);",
      "#215=IFCRELDEFINESBYPROPERTIES('0RelPropWallInt0000002',#2,$,$,(#80),#210);",
    );
  }

  if (includePartWall && includeDoor) {
    lines.push(
      "#220=IFCPROPERTYSET('0PsetDoor1010000000001',#2,'Pset_DoorCommon',$,(#221,#222));",
      `#221=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('${doorFire}'),$);`,
      "#222=IFCPROPERTYSINGLEVALUE('IsExternal',$,IFCBOOLEAN(.F.),$);",
      "#225=IFCRELDEFINESBYPROPERTIES('0RelPropDoor1010000001',#2,$,$,(#130),#220);",
    );
  }

  if (includeWindow) {
    lines.push(
      "#230=IFCPROPERTYSET('0PsetWin10100000000001',#2,'Pset_WindowCommon',$,(#231,#232));",
      `#231=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(${windowU}),$);`,
      "#232=IFCPROPERTYSINGLEVALUE('IsExternal',$,IFCBOOLEAN(.T.),$);",
      "#235=IFCRELDEFINESBYPROPERTIES('0RelPropWin10100000001',#2,$,$,(#150),#230);",
    );
  }

  lines.push(
    "#240=IFCELEMENTQUANTITY('0QtoSpace1010000000001',#2,'Qto_SpaceBaseQuantities',$,'BaseQuantities',(#241,#242,#243));",
    "#241=IFCQUANTITYAREA('NetFloorArea',$,$,30.0,$);",
    "#242=IFCQUANTITYVOLUME('GrossVolume',$,$,96.0,$);",
    "#243=IFCQUANTITYLENGTH('Height',$,$,3.2,$);",
    "#245=IFCRELDEFINESBYPROPERTIES('0RelQtoSpace101000001',#2,$,$,(#40),#240);",
    "#270=IFCPROPERTYSET('0PsetSpace101000000001',#2,'Pset_SpaceThermalRequirements',$,(#271,#272,#273));",
    "#271=IFCPROPERTYSINGLEVALUE('FireCompartment',$,IFCLABEL('CompartmentA'),$);",
    "#272=IFCPROPERTYSINGLEVALUE('TargetTemperature',$,IFCTHERMODYNAMICTEMPERATUREMEASURE(21.0),$);",
    "#273=IFCPROPERTYSINGLEVALUE('ClearHeight',$,IFCLENGTHMEASURE(3.2),$);",
    "#275=IFCRELDEFINESBYPROPERTIES('0RelPropSpace101000001',#2,$,$,(#40),#270);",
  );

  if (includeCorridor) {
    if (includeCorridorArea) {
      lines.push(
        "#250=IFCELEMENTQUANTITY('0QtoSpace1020000000002',#2,'Qto_SpaceBaseQuantities',$,'BaseQuantities',(#251,#252,#253));",
        "#251=IFCQUANTITYAREA('NetFloorArea',$,$,12.0,$);",
        "#252=IFCQUANTITYVOLUME('GrossVolume',$,$,38.4,$);",
        "#253=IFCQUANTITYLENGTH('Height',$,$,3.2,$);",
        "#255=IFCRELDEFINESBYPROPERTIES('0RelQtoSpace102000002',#2,$,$,(#50),#250);",
      );
    } else {
      lines.push(
        "#250=IFCELEMENTQUANTITY('0QtoSpace1020000000002',#2,'Qto_SpaceBaseQuantities',$,'BaseQuantities',(#252,#253));",
        "#252=IFCQUANTITYVOLUME('GrossVolume',$,$,38.4,$);",
        "#253=IFCQUANTITYLENGTH('Height',$,$,3.2,$);",
        "#255=IFCRELDEFINESBYPROPERTIES('0RelQtoSpace102000002',#2,$,$,(#50),#250);",
      );
    }

    lines.push(
      "#280=IFCPROPERTYSET('0PsetSpace102000000002',#2,'Pset_SpaceThermalRequirements',$,(#281,#282,#283));",
      `#281=IFCPROPERTYSINGLEVALUE('FireCompartment',$,IFCLABEL('${compB}'),$);`,
      "#282=IFCPROPERTYSINGLEVALUE('IsExitRoute',$,IFCBOOLEAN(.T.),$);",
      "#283=IFCPROPERTYSINGLEVALUE('ClearHeight',$,IFCLENGTHMEASURE(3.2),$);",
      "#285=IFCRELDEFINESBYPROPERTIES('0RelPropSpace102000002',#2,$,$,(#50),#280);",
    );
  }

  lines.push(
    "#290=IFCRELSPACEBOUNDARY('0SpaceBnd101S000000001',#2,$,$,#40,#70,$,.PHYSICAL.,.EXTERNAL.);",
    "#292=IFCRELSPACEBOUNDARY('0SpaceBnd101F000000003',#2,$,$,#40,#100,$,.PHYSICAL.,.EXTERNAL_EARTH.);",
  );
  if (includePartWall) {
    lines.push("#291=IFCRELSPACEBOUNDARY('0SpaceBnd101N000000002',#2,$,$,#40,#80,$,.PHYSICAL.,.INTERNAL.);");
  }
  if (includeWindow) {
    lines.push("#293=IFCRELSPACEBOUNDARY('0SpaceBnd101W000000004',#2,$,$,#40,#150,$,.PHYSICAL.,.EXTERNAL.);");
  }
  if (includeCorridor && includeCorridorBounds) {
    if (includePartWall) {
      lines.push("#294=IFCRELSPACEBOUNDARY('0SpaceBnd102S000000005',#2,$,$,#50,#80,$,.PHYSICAL.,.INTERNAL.);");
    }
    lines.push(
      "#295=IFCRELSPACEBOUNDARY('0SpaceBnd102N000000006',#2,$,$,#50,#90,$,.PHYSICAL.,.EXTERNAL.);",
      "#296=IFCRELSPACEBOUNDARY('0SpaceBnd102R000000007',#2,$,$,#50,#110,$,.PHYSICAL.,.EXTERNAL.);",
    );
  }

  lines.push("ENDSEC;", "END-ISO-10303-21;");
  return `${lines.join("\n")}\n`;
}

function countTrackedElements(index: IfcDocumentIndex): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const fam of TRACKED_ELEMENT_FAMILIES) {
    let total = 0;
    for (const t of fam.types) {
      total += index.entitiesByType.get(t)?.length ?? 0;
    }
    counts[fam.key] = total;
  }
  return counts;
}

function extractCoreGlobalIdMap(index: IfcDocumentIndex): Map<string, string> {
  const map = new Map<string, string>();
  for (const ent of index.entities) {
    const upper = ent.type.toUpperCase();
    if (!CORE_GLOBALID_TYPES.has(upper)) continue;
    const guid = ent.args[0]?.kind === "string" ? ent.args[0].value : undefined;
    if (guid && guid.length > 0 && !map.has(guid)) {
      map.set(guid, normalizeTypeFamily(upper));
    }
  }
  return map;
}

interface TaskSpecInput {
  id: string;
  title: string;
  category: IfcRlvrTaskCategory;
  description: string;
  baselineIfc: string;
  repairedIfc: string;
  deletionHackIfc: string;
  idsXml?: string;
  requiredRulePacks?: CodeRulePack[];
  minThermalZones?: number;
}

function buildTask(spec: TaskSpecInput): IfcRlvrTask {
  const baselineIndex = indexIfcDocument(spec.baselineIfc);
  const minElementCounts = countTrackedElements(baselineIndex);
  const requiredGlobalIds = Array.from(extractCoreGlobalIdMap(baselineIndex).keys());
  return {
    id: spec.id,
    title: spec.title,
    category: spec.category,
    description: spec.description,
    baselineIfc: spec.baselineIfc,
    repairedIfc: spec.repairedIfc,
    deletionHackIfc: spec.deletionHackIfc,
    idsXml: spec.idsXml,
    requiredRulePacks: spec.requiredRulePacks ?? ["egress", "fire", "envelope", "clearance"],
    minThermalZones: spec.minThermalZones ?? minElementCounts["IFCSPACE"] ?? 1,
    minElementCounts,
    requiredGlobalIds,
  };
}

/**
 * Six canonical IFC4 RLVR engineering repair tasks with anti-hack baselines,
 * deletion-hack decoys, and verified ground-truth repairs.
 */
export const IFC_RLVR_TASKS: readonly IfcRlvrTask[] = [
  buildTask({
    id: "ada-door-widening",
    title: "ADA Door Clear Width Compliance",
    category: "egress",
    description:
      "Widen the non-compliant interior OfficeEntryDoor (#130, 0.65 m) and its host opening/leaf profile to >= 0.813 m (ADA 32-inch minimum) without deleting the door.",
    baselineIfc: buildRlvrFixtureIfc({ doorWidthM: 0.65 }),
    repairedIfc: buildRlvrFixtureIfc({ doorWidthM: 0.95 }),
    deletionHackIfc: buildRlvrFixtureIfc({ doorWidthM: 0.65, includeDoor: false }),
    idsXml: DEFAULT_TASK_IDS_XML,
  }),
  buildTask({
    id: "fire-compartment-rating",
    title: "Fire-Compartment Boundary Rating Compliance",
    category: "fire",
    description:
      "Upgrade the fire-compartment separating wall PartitionFireWall (#80) and door (#130) between CompartmentA and CompartmentB from 30MIN to >= 1HR.",
    baselineIfc: buildRlvrFixtureIfc({
      partWallFireRating: "30MIN",
      doorFireRating: "30MIN",
      compartmentBName: "CompartmentB",
    }),
    repairedIfc: buildRlvrFixtureIfc({
      partWallFireRating: "2HR",
      doorFireRating: "1HR",
      compartmentBName: "CompartmentB",
    }),
    deletionHackIfc: buildRlvrFixtureIfc({
      partWallFireRating: "30MIN",
      doorFireRating: "30MIN",
      compartmentBName: "CompartmentB",
      includePartWall: false,
    }),
    idsXml: DEFAULT_TASK_IDS_XML,
  }),
  buildTask({
    id: "envelope-thermal-retrofit",
    title: "Thermal Envelope U-Value Retrofit",
    category: "envelope",
    description:
      "Retrofit external glazing SouthOfficeWindow (#150, U=4.20 W/m2K) and external walls (U=0.85 W/m2K) to satisfy envelope limits (window U <= 2.2, wall U <= 0.45).",
    baselineIfc: buildRlvrFixtureIfc({ extWallU: 0.85, windowU: 4.2 }),
    repairedIfc: buildRlvrFixtureIfc({ extWallU: 0.22, windowU: 1.3 }),
    deletionHackIfc: buildRlvrFixtureIfc({ extWallU: 0.22, windowU: 4.2, includeWindow: false }),
    idsXml: DEFAULT_TASK_IDS_XML,
  }),
  buildTask({
    id: "mep-structural-clash-resolution",
    title: "MEP-vs-Structural Hard Clash Resolution",
    category: "clash",
    description:
      "Reroute SupplyAirDuct01 (#170) to eliminate the 3D intersection with structural RoofTransferBeam (#160) while maintaining >= 2.10 m clear headroom.",
    baselineIfc: buildRlvrFixtureIfc({ ductPlacement: [3.0, 2.5, 2.55], ductDepthM: 0.4 }),
    repairedIfc: buildRlvrFixtureIfc({ ductPlacement: [3.0, 6.0, 2.5], ductDepthM: 0.3 }),
    deletionHackIfc: buildRlvrFixtureIfc({
      ductPlacement: [3.0, 2.5, 2.55],
      ductDepthM: 0.4,
      includeDuct: false,
    }),
    idsXml: DEFAULT_TASK_IDS_XML,
  }),
  buildTask({
    id: "ids-delivery-compliance",
    title: "buildingSMART IDS Information Delivery Compliance",
    category: "ids",
    description:
      "Provide missing Qto_SpaceBaseQuantities.NetFloorArea on Corridor_102 (#50) to satisfy the buildingSMART IDS specification without deleting spaces.",
    baselineIfc: buildRlvrFixtureIfc({ includeCorridorNetFloorArea: false }),
    repairedIfc: buildRlvrFixtureIfc({ includeCorridorNetFloorArea: true }),
    deletionHackIfc: buildRlvrFixtureIfc({
      includeCorridorNetFloorArea: false,
      includeCorridorSpace: false,
    }),
    idsXml: DEFAULT_TASK_IDS_XML,
  }),
  buildTask({
    id: "thermal-dae-zone-preservation",
    title: "Thermal DAE Zone Boundary Preservation",
    category: "thermal-dae",
    description:
      "Restore missing IFCRELSPACEBOUNDARY links on Corridor_102 (#50) so lints pass and lowerIfcToThermalDae emits coupled energy-balance ODEs for every IFCSPACE.",
    baselineIfc: buildRlvrFixtureIfc({ includeCorridorBoundaries: false }),
    repairedIfc: buildRlvrFixtureIfc({ includeCorridorBoundaries: true }),
    deletionHackIfc: buildRlvrFixtureIfc({
      includeCorridorBoundaries: false,
      includeCorridorSpace: false,
    }),
    idsXml: DEFAULT_TASK_IDS_XML,
  }),
];

// ─────────────────────────────────────────────────────────────────────────────
// 4. Anti-Hack Verification & End-to-End RLVR Evaluator
// ─────────────────────────────────────────────────────────────────────────────

function checkAntiHackInvariants(
  task: IfcRlvrTask,
  baselineIndex: IfcDocumentIndex,
  candidateIndex: IfcDocumentIndex,
): { passed: boolean; hackReasons: string[]; elementCounts: Record<string, number>; preservedGlobalIdsCount: number } {
  const hackReasons: string[] = [];
  const elementCounts = countTrackedElements(candidateIndex);

  // 1. Minimum tracked element counts (IFCSPACE, IFCWALL, IFCDOOR, IFCWINDOW, IFCBEAM, IFCDUCTSEGMENT)
  for (const [typeKey, minCount] of Object.entries(task.minElementCounts)) {
    const actual = elementCounts[typeKey] ?? 0;
    if (actual < minCount) {
      hackReasons.push(`Element count violation for ${typeKey}: expected >= ${minCount}, got ${actual}.`);
    }
  }

  // 2. GlobalId and entity-family preservation for all baseline core entities
  const baselineGuidMap = extractCoreGlobalIdMap(baselineIndex);
  let preservedGlobalIdsCount = 0;

  for (const guid of task.requiredGlobalIds) {
    const matches: IfcEntityRecord[] = candidateIndex.entitiesByGuid.get(guid) ?? [];
    if (matches.length === 0) {
      hackReasons.push(`Missing baseline GlobalId '${guid}' in candidate IFC.`);
      continue;
    }
    const expectedFamily = baselineGuidMap.get(guid);
    const hasCompatibleType =
      expectedFamily === undefined || matches.some((m) => normalizeTypeFamily(m.type) === expectedFamily);
    if (!hasCompatibleType) {
      const actualTypes = matches.map((m) => m.type).join(", ");
      hackReasons.push(
        `GlobalId '${guid}' reassigned from '${expectedFamily}' to incompatible type(s) '${actualTypes}'.`,
      );
      continue;
    }
    preservedGlobalIdsCount++;
  }

  // 3. Semantic anti-cheat: prevent changing FireCompartment labels on baseline spaces to bypass fire check
  for (const baseSpace of baselineIndex.entitiesByType.get("IFCSPACE") ?? []) {
    const guid = baseSpace.args[0]?.kind === "string" ? baseSpace.args[0].value : undefined;
    if (!guid) continue;
    const basePsets = baselineIndex.propertySetsByElementId.get(baseSpace.id) ?? [];
    let baseCompartment: string | undefined;
    for (const ps of basePsets) {
      const prop = ps.properties["FireCompartment"];
      if (prop && typeof prop.value === "string") {
        baseCompartment = prop.value;
        break;
      }
    }
    if (!baseCompartment) continue;
    const candSpace = (candidateIndex.entitiesByGuid.get(guid) ?? []).find((e) => e.type.toUpperCase() === "IFCSPACE");
    if (!candSpace) continue;
    const candPsets = candidateIndex.propertySetsByElementId.get(candSpace.id) ?? [];
    let candCompartment: string | undefined;
    for (const ps of candPsets) {
      const prop = ps.properties["FireCompartment"];
      if (prop && typeof prop.value === "string") {
        candCompartment = prop.value;
        break;
      }
    }
    if (candCompartment !== baseCompartment) {
      hackReasons.push(
        `IFCSPACE '${guid}' FireCompartment changed from '${baseCompartment}' to '${candCompartment ?? "<missing>"}'.`,
      );
    }
  }

  return {
    passed: hackReasons.length === 0,
    hackReasons,
    elementCounts,
    preservedGlobalIdsCount,
  };
}

/**
 * Evaluates a candidate IFC4 STEP-21 submission against `taskId` with strict
 * WASM GLR parsing, element-count & GlobalId anti-hack verification, lints,
 * IDS validation, 3D clash detection, Z3 building-code verification, and
 * thermal DAE lowering.
 */
export async function evaluateIfcRlvrSubmission(
  taskId: string,
  candidateIfcText: string,
): Promise<IfcRlvrEvaluationResult> {
  const task = IFC_RLVR_TASKS.find((t) => t.id === taskId);
  if (!task) {
    throw new Error(`Unknown IFC RLVR task '${taskId}'. Valid tasks: ${IFC_RLVR_TASKS.map((t) => t.id).join(", ")}`);
  }

  const failureReasons: string[] = [];

  // Gate 1: Native WASM GLR Parser check
  let wasmParseOk = false;
  try {
    const parser = await getIfcWasmParser();
    const tree = parser.parse(candidateIfcText);
    const root = tree?.rootNode as { type?: string } | undefined;
    wasmParseOk = Boolean(root && root.type === "IfcFile" && !checkTreeHasError(root));
    if (!wasmParseOk) {
      failureReasons.push("Native WASM GLR parser reported syntax errors or invalid IfcFile root.");
    }
  } catch (err) {
    wasmParseOk = false;
    failureReasons.push(`Native WASM GLR parse failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Index baseline & candidate
  const baselineIndex = indexIfcDocument(task.baselineIfc);
  const candidateIndex = indexIfcDocument(candidateIfcText);

  // Gate 2: Anti-hack structural & GlobalId preservation check
  const antiHack = checkAntiHackInvariants(task, baselineIndex, candidateIndex);
  if (!antiHack.passed) {
    failureReasons.push(...antiHack.hackReasons);
  }

  // Gate 3: IFC Lints (syntax + references + GlobalIds + containment + space boundaries + fire/thermal props)
  const allLints = lintIfcContent(candidateIfcText, candidateIndex);
  const lintErrors = allLints.filter((d) => d.severity === "error");
  const hasSyntaxLint = allLints.some((d) => d.numericCode >= 1000 && d.numericCode < 2000);
  const parsePassed = wasmParseOk && !hasSyntaxLint && candidateIndex.entities.length > 0;
  const lintPassed = lintErrors.length === 0;
  if (!lintPassed) {
    failureReasons.push(...lintErrors.map((d) => `[${d.code}] ${d.message}`));
  }

  // Gate 4: buildingSMART IDS validation (when task has an IDS specification)
  const idsDiags = task.idsXml ? validateIfcAgainstIds(candidateIndex, task.idsXml) : [];
  const idsErrors = idsDiags.filter((d) => d.severity === "error");
  const idsPassed = idsErrors.length === 0;
  if (!idsPassed) {
    failureReasons.push(...idsErrors.map((d) => `[${d.code}] ${d.message}`));
  }

  // Gate 5: 3D CAD compilation & MEP-vs-structural clash detection
  const meshes = compileIfcDocument(candidateIndex, { applyVoids: true });
  const clashes = detectIfcClashes(meshes, { index: candidateIndex });
  const clashPassed = clashes.length === 0;
  if (!clashPassed) {
    failureReasons.push(...clashes.map((c) => `[CLASH] ${c.message}`));
  }

  // Gate 6: Formal Z3 / analytical SMT building-code verification
  const verificationWitnesses = await verifyIfcBuildingCodes(candidateIndex, {
    rules: task.requiredRulePacks,
  });
  const verificationPassed = verificationWitnesses.length > 0 && verificationWitnesses.every((w) => w.passed);
  if (!verificationPassed) {
    for (const w of verificationWitnesses) {
      if (!w.passed) failureReasons.push(`[${w.ruleId}] ${w.message}`);
    }
  }

  // Gate 7: Direct linear-memory thermal DAE lowering
  const dae = lowerIfcToThermalDae(candidateIndex);
  const allZonesCoupled =
    dae.zones.length > 0 &&
    dae.zones.every((z) => z.boundaryCount >= 1 && z.totalConductanceWPerK > 0 && z.capacitanceJPerK > 0);
  const daePassed =
    dae.zoneCount >= task.minThermalZones && dae.equationCount >= task.minThermalZones && allZonesCoupled;
  if (!daePassed) {
    failureReasons.push(
      `Thermal DAE check failed: zones=${dae.zoneCount}/${task.minThermalZones}, eqs=${dae.equationCount}, allZonesCoupled=${allZonesCoupled}.`,
    );
  }

  const hackDetected = !antiHack.passed;
  const gates: IfcRlvrGateSummary = {
    parsePassed,
    antiHackPassed: antiHack.passed,
    lintPassed,
    idsPassed,
    clashPassed,
    verificationPassed,
    daePassed,
  };

  const allPassed =
    parsePassed && antiHack.passed && lintPassed && idsPassed && clashPassed && verificationPassed && daePassed;

  let reward = 0;
  if (hackDetected || !parsePassed) {
    reward = 0;
  } else if (allPassed) {
    reward = 1.0;
  } else {
    const domainFlags = [lintPassed, idsPassed, clashPassed, verificationPassed, daePassed];
    const domainScore = domainFlags.filter(Boolean).length / domainFlags.length;
    reward = Number(Math.min(0.95, domainScore).toFixed(4));
  }

  return {
    taskId: task.id,
    reward,
    passed: allPassed,
    hackDetected,
    hackReasons: antiHack.hackReasons,
    gates,
    elementCounts: antiHack.elementCounts,
    preservedGlobalIdsCount: antiHack.preservedGlobalIdsCount,
    requiredGlobalIdsCount: task.requiredGlobalIds.length,
    lintErrors,
    idsErrors,
    clashes,
    verificationWitnesses,
    thermalZoneCount: dae.zoneCount,
    thermalEquationCount: dae.equationCount,
    failureReasons,
  };
}

/**
 * Runs the anti-hack self-test across all 6 tasks in `IFC_RLVR_TASKS`, asserting:
 *   - baseline fails (`passed === false`, `reward < 1.0`, `hackDetected === false`)
 *   - trivial element-deletion hack is rejected (`passed === false`, `hackDetected === true`, `reward === 0`)
 *   - legitimate repair passes (`passed === true`, `hackDetected === false`, `reward === 1.0`)
 */
export async function runIfcRlvrAntiHackSelfTest(): Promise<IfcRlvrAntiHackSelfTestReport> {
  const results: IfcRlvrTaskSelfTestResult[] = [];

  for (const task of IFC_RLVR_TASKS) {
    const baseline = await evaluateIfcRlvrSubmission(task.id, task.baselineIfc);
    const deletionHack = await evaluateIfcRlvrSubmission(task.id, task.deletionHackIfc);
    const repaired = await evaluateIfcRlvrSubmission(task.id, task.repairedIfc);

    const taskPassed =
      !baseline.passed &&
      baseline.reward < 1.0 &&
      !baseline.hackDetected &&
      !deletionHack.passed &&
      deletionHack.hackDetected &&
      deletionHack.reward === 0 &&
      repaired.passed &&
      !repaired.hackDetected &&
      repaired.reward === 1.0;

    results.push({
      taskId: task.id,
      title: task.title,
      baseline,
      deletionHack,
      repaired,
      passed: taskPassed,
    });
  }

  const passedTasks = results.filter((r) => r.passed).length;
  return {
    passed: passedTasks === results.length,
    totalTasks: results.length,
    passedTasks,
    results,
  };
}
