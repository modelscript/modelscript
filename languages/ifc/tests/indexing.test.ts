// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { DslIndexFileContext } from "@modelscript/dsl";
import type { SymbolEntry, SymbolIndex } from "@modelscript/runtime";
import { indexIfcDocument, indexIfcFileSync, localToMapCoordinates, mapToLocalCoordinates } from "../src/indexing.js";
import { validateIfcAgainstIds } from "../src/lints/ids-validator.js";
import type { IfcDocumentIndex } from "../src/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const simpleBuildingText = readFileSync(resolve(__dirname, "../examples/simple-building.ifc"), "utf8");
const nonCompliantText = readFileSync(resolve(__dirname, "../examples/noncompliant-clash.ifc"), "utf8");

function createMockIndexContext(
  uri: string,
  text: string,
): {
  ctx: DslIndexFileContext;
  fileIndex: SymbolIndex;
  models: Map<string, unknown>;
} {
  const fileIndex: SymbolIndex = {
    symbols: new Map(),
    byName: new Map(),
    childrenOf: new Map(),
  };
  const models = new Map<string, unknown>();
  let nextId = 1;

  const ctx: DslIndexFileContext = {
    uri,
    text,
    extension: ".ifc",
    language: "ifc",
    emitSymbol: (sym) => {
      const id = nextId++;
      const entry: SymbolEntry = {
        id,
        kind: sym.kind,
        name: sym.name,
        ruleName: sym.ruleName ?? "ifc",
        namePath: sym.namePath ?? sym.name,
        startOffset: sym.startOffset ?? 0,
        endOffset: sym.endOffset ?? 0,
        parentId: sym.parentId ?? null,
        exports: sym.exports ?? [],
        inherits: sym.inherits ?? [],
        metadata: sym.metadata ?? {},
        fieldRanges: sym.fieldRanges,
        fieldName: null,
        resourceId: uri,
        language: "ifc",
      };
      fileIndex.symbols.set(id, entry);
      const list = fileIndex.byName.get(sym.name) ?? [];
      list.push(id);
      fileIndex.byName.set(sym.name, list);
      for (const alias of sym.aliases ?? []) {
        const aList = fileIndex.byName.get(alias) ?? [];
        aList.push(id);
        fileIndex.byName.set(alias, aList);
      }
      const children = fileIndex.childrenOf.get(entry.parentId) ?? [];
      children.push(id);
      fileIndex.childrenOf.set(entry.parentId, children);
      return id;
    },
    addSymbol: (name, kind, parentId = null, startOffset = 0, endOffset = 0, metadata, options) =>
      ctx.emitSymbol({
        name,
        kind,
        parentId,
        startOffset,
        endOffset,
        metadata,
        ...options,
      }),
    getFileIndex: () => fileIndex,
    setParsedModel: (model, key = "default") => {
      models.set(key, model);
    },
    getParsedModel: <T = unknown>(_targetUri: string, key = "default") => models.get(key) as T | undefined,
    getDocumentText: () => text,
    listDocumentUris: () => [uri],
    findCompanionUri: () => undefined,
  };

  return { ctx, fileIndex, models };
}

describe("IFC Document Indexer (indexing)", () => {
  it("indexes simple-building.ifc spatial hierarchy, properties, quantities, voids, boundaries, and MEP ports", () => {
    const idx = indexIfcDocument(simpleBuildingText);

    assert.equal(idx.schema, "IFC4");
    assert.equal(idx.entitiesById.get(1)?.type, "IFCPROJECT");
    assert.equal(idx.entitiesByType.get("IFCWALL")?.length, 3);
    assert.equal(idx.entitiesByGuid.get("0WallSouth000000000001")?.length, 1);

    // Units
    assert.deepEqual(idx.units, {
      lengthToMeter: 1,
      areaToSqMeter: 1,
      volumeToCubicMeter: 1,
      angleToRadian: 1,
    });

    // Spatial tree: Project -> Site -> Building -> 2 Storeys -> 3 Spaces
    assert.equal(idx.spatialTree.length, 1);
    const project = idx.spatialTree[0]!;
    assert.equal(project.name, "SimpleTwoStoreyBuilding");
    assert.equal(project.children.length, 1);
    const site = project.children[0]!;
    assert.equal(site.ifcType, "IFCSITE");
    const building = site.children[0]!;
    assert.equal(building.ifcType, "IFCBUILDING");
    assert.equal(building.children.length, 2);

    const groundFloor = building.children[0]!;
    const level1 = building.children[1]!;
    assert.equal(groundFloor.name, "Ground Floor");
    assert.equal(groundFloor.elevationM, 0);
    assert.equal(groundFloor.children.length, 2);
    assert.deepEqual(groundFloor.containedElementIds, [70, 80, 90, 100, 130, 150, 160, 170]);

    assert.equal(level1.name, "Level 1");
    assert.equal(level1.elevationM, 3);
    assert.equal(level1.children.length, 1);
    assert.equal(level1.children[0]?.name, "Meeting_201");
    assert.deepEqual(level1.containedElementIds, [110]);

    // Storey containment lookup
    assert.equal(idx.containedInStoreyByElementId.get(70), 24);
    assert.equal(idx.containedInStoreyByElementId.get(110), 26);

    // Property sets
    const wallPsets = idx.propertySetsByElementId.get(70) ?? [];
    assert.equal(wallPsets.length, 1);
    assert.equal(wallPsets[0]?.name, "Pset_WallCommon");
    assert.equal(wallPsets[0]?.properties["FireRating"]?.value, "2HR");
    assert.equal(wallPsets[0]?.properties["ThermalTransmittance"]?.value, 0.22);
    assert.equal(wallPsets[0]?.properties["IsExternal"]?.value, true);
    assert.equal(wallPsets[0]?.properties["LoadBearing"]?.value, true);

    const space102Psets = idx.propertySetsByElementId.get(50) ?? [];
    assert.equal(space102Psets[0]?.properties["IsExitRoute"]?.value, true);

    // Quantities
    const space101Qtos = idx.quantitiesByElementId.get(40) ?? [];
    assert.equal(space101Qtos.length, 1);
    assert.equal(space101Qtos[0]?.name, "Qto_SpaceBaseQuantities");
    assert.equal(space101Qtos[0]?.quantities["NetFloorArea"]?.value, 30);
    assert.equal(space101Qtos[0]?.quantities["NetFloorArea"]?.kind, "area");
    assert.equal(space101Qtos[0]?.quantities["GrossVolume"]?.value, 90);
    assert.equal(space101Qtos[0]?.quantities["Height"]?.value, 3);

    // Voids & Fills
    assert.deepEqual(idx.voidsByElementId.get(80), [120]);
    assert.deepEqual(idx.fillsByOpeningId.get(120), [130]);
    assert.deepEqual(idx.voidsByElementId.get(70), [140]);
    assert.deepEqual(idx.fillsByOpeningId.get(140), [150]);

    // Space boundaries
    assert.equal(idx.spaceBoundaries.length, 7);
    const b0 = idx.spaceBoundaries[0]!;
    assert.equal(b0.spaceId, 40);
    assert.equal(b0.relatedElementId, 70);
    assert.equal(b0.physicalOrVirtual, "PHYSICAL");
    assert.equal(b0.internalOrExternal, "EXTERNAL");

    // MEP port connections & systems
    assert.equal(idx.portConnections.length, 1);
    assert.deepEqual(idx.portConnections[0], {
      relId: 182,
      relatingPortId: 178,
      relatedPortId: 179,
      relatingElementId: 160,
      relatedElementId: 170,
      flowDirection: "SINK",
      systemId: 183,
    });
    assert.deepEqual(idx.systemsByElementId.get(160), [183]);
    assert.deepEqual(idx.systemsByElementId.get(170), [183]);
  });

  it("indexes noncompliant-clash.ifc detecting duplicate GUIDs, orphaned walls, and dangling refs", () => {
    const idx = indexIfcDocument(nonCompliantText);

    // Duplicate GUID shared between #70 (IFCWALL) and #100 (IFCBEAM)
    const dupGuidRecords = idx.entitiesByGuid.get("0WallSouth000000000001") ?? [];
    assert.equal(dupGuidRecords.length, 2);
    assert.deepEqual(
      dupGuidRecords.map((r) => [r.id, r.type]),
      [
        [70, "IFCWALL"],
        [100, "IFCBEAM"],
      ],
    );

    // Orphaned wall #90 is not contained in any storey
    assert.equal(idx.containedInStoreyByElementId.get(90), undefined);
    // Dangling ref #9999 does not crash indexer and is absent from entitiesById
    assert.equal(idx.entitiesById.get(9999), undefined);
    const groundFloor = idx.spatialTree[0]?.children[0]?.children[0]?.children[0];
    assert.ok(groundFloor?.containedElementIds.includes(9999));
  });

  it("normalizes MILLI, FOOT, and DEGREE units and indexes materials, classifications, and rich property types", () => {
    const synthetic = `ISO-10303-21;
HEADER;
FILE_SCHEMA(('IFC4X3_ADD2'));
ENDSEC;
DATA;
#1=IFCPROJECT('0Proj00000000000000001',$,'ImperialProj',$,$,$,$,$,#10);
#10=IFCUNITASSIGNMENT((#11,#12));
#11=IFCCONVERSIONBASEDUNIT(#13,.LENGTHUNIT.,'FOOT',#14);
#12=IFCCONVERSIONBASEDUNIT(#15,.PLANEANGLEUNIT.,'DEGREE',#16);
#13=IFCDIMENSIONALEXPONENTS(1,0,0,0,0,0,0);
#14=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(304.8),#17);
#15=IFCDIMENSIONALEXPONENTS(0,0,0,0,0,0,0);
#16=IFCMEASUREWITHUNIT(IFCPLANEANGLEMEASURE(0.017453292519943295),#18);
#17=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);
#18=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCBUILDINGSTOREY('0Stor00000000000000001',$,'Level 2',$,$,$,$,$,.ELEMENT.,10.0);
#21=IFCRELAGGREGATES('0RelA00000000000000001',$,$,$,#1,(#20));
#30=IFCWALL('0Wall00000000000000001',$,'MasonryWall',$,$,$,$,$,.STANDARD.);
#31=IFCRELCONTAINEDINSPATIALSTRUCTURE('0RelC00000000000000001',$,$,$,(#30),#20);
#40=IFCMATERIAL('Concrete C30/37',$,'Concrete');
#41=IFCMATERIAL('Mineral Wool',$,'Insulation');
#42=IFCMATERIALLAYER(#40,0.2,$,'Core',$,$,$);
#43=IFCMATERIALLAYER(#41,0.1,$,'Insul',$,$,$);
#44=IFCMATERIALLAYERSET((#42,#43),'InsulatedConcreteWall',$);
#45=IFCMATERIALLAYERSETUSAGE(#44,.AXIS2.,.POSITIVE.,0.0,$);
#46=IFCRELASSOCIATESMATERIAL('0RelM00000000000000001',$,$,$,(#30),#45);
#50=IFCCLASSIFICATION('NBS','2015',$,'Uniclass 2015',$,$,$);
#51=IFCCLASSIFICATIONREFERENCE($,'Ss_25_10_30','External walls',#50,$,$);
#52=IFCRELASSOCIATESCLASSIFICATION('0RelK00000000000000001',$,$,$,(#30),#51);
#60=IFCPROPERTYSINGLEVALUE('Code',$,IFCLABEL('W1'),$);
#61=IFCPROPERTYENUMERATEDVALUE('Finish',$,(IFCLABEL('Brick'),IFCLABEL('Plaster')),$);
#62=IFCPROPERTYBOUNDEDVALUE('UValueRange',$,IFCTHERMALTRANSMITTANCEMEASURE(0.30),IFCTHERMALTRANSMITTANCEMEASURE(0.18),$,$);
#63=IFCPROPERTYLISTVALUE('Layers',$,(IFCLABEL('A'),IFCLABEL('B')),$);
#64=IFCPROPERTYSET('0Pset00000000000000001',$,'Pset_Custom',$,(#60,#61,#62,#63));
#65=IFCRELDEFINESBYPROPERTIES('0RelP00000000000000001',$,$,$,(#30),#64);
ENDSEC;
END-ISO-10303-21;`;

    const idx = indexIfcDocument(synthetic);
    assert.equal(idx.schema, "IFC4X3_ADD2");
    assert.ok(Math.abs(idx.units.lengthToMeter - 0.3048) < 1e-9);
    assert.ok(Math.abs(idx.units.areaToSqMeter - 0.3048 * 0.3048) < 1e-9);
    assert.ok(Math.abs(idx.units.angleToRadian - Math.PI / 180) < 1e-12);

    const storey = idx.spatialTree[0]?.children[0];
    assert.ok(storey);
    assert.ok(Math.abs((storey.elevationM ?? 0) - 3.048) < 1e-9);

    assert.deepEqual(idx.materialsByElementId.get(30), ["Concrete C30/37", "Mineral Wool"]);
    assert.deepEqual(idx.classificationsByElementId.get(30), [
      { system: "Uniclass 2015", itemReference: "Ss_25_10_30", name: "External walls" },
    ]);

    const pset = idx.propertySetsByElementId.get(30)?.[0];
    assert.ok(pset);
    assert.equal(pset.properties["Code"]?.value, "W1");
    assert.equal(pset.properties["Finish"]?.value, "Brick, Plaster");
    assert.equal(pset.properties["UValueRange"]?.value, "[0.18, 0.3]");
    assert.equal(pset.properties["Layers"]?.value, "A, B");
  });

  it("emits SymbolEntry items and stores parsed model via indexIfcFileSync", () => {
    const { ctx, fileIndex, models } = createMockIndexContext("file:///simple-building.ifc", simpleBuildingText);
    const symbols = indexIfcFileSync(ctx);

    assert.ok(symbols.length > 100);
    const storedModel = models.get("ifc") as IfcDocumentIndex | undefined;
    assert.ok(storedModel);
    assert.equal(storedModel.spatialTree.length, 1);

    assert.ok(symbols.some((s) => s.kind === "Package" && s.name === "Ground Floor"));
    assert.ok(symbols.some((s) => s.kind === "Component" && s.name === "SouthExteriorWall"));
    assert.ok(symbols.some((s) => s.kind === "Type" && s.name === "Pset_WallCommon"));
    assert.ok(symbols.some((s) => s.kind === "Entity" && s.name === "#70"));
    assert.ok((fileIndex.byName.get("#70")?.length ?? 0) >= 1);
    assert.ok((fileIndex.byName.get("0WallSouth000000000001")?.length ?? 0) >= 1);
  });

  it("inherits Psets, materials, and PredefinedType via IFCRELDEFINESBYTYPE with occurrence override and IDS support", () => {
    const ifcWithTypes = `ISO-10303-21;
HEADER;
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0Proj00000000000000001',$,'Proj',$,$,$,$,$,#2);
#2=IFCUNITASSIGNMENT((#3));
#3=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#10=IFCSITE('0Site00000000000000001',$,'Site',$,$,$,$,$,.ELEMENT.,$,$,$,$,$);
#11=IFCBUILDING('0Bldg00000000000000001',$,'Bldg',$,$,$,$,$,.ELEMENT.,$,$,$);
#12=IFCBUILDINGSTOREY('0Stor00000000000000001',$,'L1',$,$,$,$,$,.ELEMENT.,0.0);
#13=IFCRELAGGREGATES('0RA1000000000000000001',$,$,$,#1,(#10));
#14=IFCRELAGGREGATES('0RA2000000000000000002',$,$,$,#10,(#11));
#15=IFCRELAGGREGATES('0RA3000000000000000003',$,$,$,#11,(#12));
#20=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('2HR'),$);
#21=IFCPROPERTYSINGLEVALUE('IsExternal',$,IFCBOOLEAN(.T.),$);
#22=IFCPROPERTYSET('0PsetType0000000000001',$,'Pset_WallCommon',$,(#20,#21));
#23=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('1HR'),$);
#24=IFCPROPERTYSET('0PsetOcc00000000000001',$,'Pset_WallCommon',$,(#23));
#25=IFCWALLTYPE('0WallType0000000000001',$,'Ext200',$,$,(#22),$,$,$,.SOLIDWALL.);
#26=IFCMATERIAL('Reinforced Concrete',$,'Concrete');
#27=IFCRELASSOCIATESMATERIAL('0RelMatT00000000000001',$,$,$,(#25),#26);
#30=IFCWALL('0WallOccA0000000000001',$,'WallA',$,$,$,$,$,$);
#31=IFCWALL('0WallOccB0000000000002',$,'WallB',$,$,$,$,$,.NOTDEFINED.);
#32=IFCRELCONTAINEDINSPATIALSTRUCTURE('0RelCont00000000000001',$,$,$,(#30,#31),#12);
#33=IFCRELDEFINESBYTYPE('0RelType00000000000001',$,$,$,(#30,#31),#25);
#34=IFCRELDEFINESBYPROPERTIES('0RelPropOcc00000000001',$,$,$,(#31),#24);
ENDSEC;
END-ISO-10303-21;`;

    const idx = indexIfcDocument(ifcWithTypes);
    assert.equal(idx.typeByElementId?.get(30), 25);
    assert.equal(idx.typeByElementId?.get(31), 25);
    assert.equal(idx.predefinedTypeByElementId?.get(30), "SOLIDWALL");
    assert.equal(idx.predefinedTypeByElementId?.get(31), "SOLIDWALL");
    assert.deepEqual(idx.materialsByElementId.get(30), ["Reinforced Concrete"]);

    const psetsA = idx.propertySetsByElementId.get(30) ?? [];
    assert.equal(psetsA[0]?.properties["FireRating"]?.value, "2HR");
    assert.equal(psetsA[0]?.properties["IsExternal"]?.value, true);

    // Occurrence overrides FireRating to 1HR while still inheriting IsExternal=true from type
    const psetsB = idx.propertySetsByElementId.get(31) ?? [];
    assert.equal(psetsB[0]?.properties["FireRating"]?.value, "1HR");
    assert.equal(psetsB[0]?.properties["IsExternal"]?.value, true);

    const idsXml = `<?xml version="1.0" encoding="UTF-8"?>
<ids xmlns="http://standards.buildingsmart.org/IDS">
  <specifications>
    <specification name="SolidWallFireCheck" ifcVersion="IFC4">
      <applicability minOccurs="1" maxOccurs="unbounded">
        <entity>
          <name><simpleValue>IFCWALL</simpleValue></name>
          <predefinedType><simpleValue>SOLIDWALL</simpleValue></predefinedType>
        </entity>
      </applicability>
      <requirements>
        <property cardinality="required">
          <propertySet><simpleValue>Pset_WallCommon</simpleValue></propertySet>
          <baseName><simpleValue>IsExternal</simpleValue></baseName>
        </property>
      </requirements>
    </specification>
  </specifications>
</ids>`;
    const idsDiags = validateIfcAgainstIds(idx, idsXml);
    assert.equal(idsDiags.filter((d) => d.severity === "error").length, 0);
  });

  it("extracts IFCMAPCONVERSION / IFCPROJECTEDCRS georeferencing and transforms local/map coordinates", () => {
    const georefIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [ReferenceView_V1.2]'),'2;1');
FILE_NAME('georef.ifc','2026-01-01T00:00:00',('Author'),('Org'),'Pre','Orig','Auth');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9L',$,'GeorefProj',$,$,$,$,(#2),#3);
#2=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#4,$);
#3=IFCUNITASSIGNMENT((#5));
#4=IFCAXIS2PLACEMENT3D(#6,$,$);
#5=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#6=IFCCARTESIANPOINT((0.,0.,0.));
#10=IFCPROJECTEDCRS('EPSG:32632','WGS 84 / UTM zone 32N','WGS84','DHHN92','Transverse Mercator','32N',#5);
#11=IFCMAPCONVERSION(#2,#10,500000.0,4500000.0,120.5,0.0,1.0,1.0);
ENDSEC;
END-ISO-10303-21;`;

    const idx = indexIfcDocument(georefIfc);
    assert.ok(idx.georeferencing);
    assert.equal(idx.georeferencing.crsName, "EPSG:32632");
    assert.equal(idx.georeferencing.geodeticDatum, "WGS84");
    assert.equal(idx.georeferencing.eastings, 500000.0);
    assert.equal(idx.georeferencing.northings, 4500000.0);
    assert.equal(idx.georeferencing.orthogonalHeight, 120.5);

    // 90 deg CCW rotation (abscissa=0, ordinate=1): local (10, 0, 5) -> (-0, +10) -> (500000, 4500010, 125.5)
    const mapPt = localToMapCoordinates(idx, [10, 0, 5]);
    assert.ok(Math.abs(mapPt[0] - 500000) < 1e-6);
    assert.ok(Math.abs(mapPt[1] - 4500010) < 1e-6);
    assert.ok(Math.abs(mapPt[2] - 125.5) < 1e-6);

    const localBack = mapToLocalCoordinates(idx, mapPt);
    assert.ok(Math.abs(localBack[0] - 10) < 1e-6);
    assert.ok(Math.abs(localBack[1] - 0) < 1e-6);
    assert.ok(Math.abs(localBack[2] - 5) < 1e-6);
  });
});
