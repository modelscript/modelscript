// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { indexIfcDocument } from "../src/indexing.js";
import { generateIdsAuditReport, parseIdsXml, validateIfcAgainstIds } from "../src/lints/index.js";
import type {
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcParamValue,
  IfcPropertySet,
  IfcPropertyValue,
  IfcQuantitySet,
  IfcQuantityValue,
} from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

/**
 * Lightweight standalone IFC SPF -> IfcDocumentIndex fixture builder for tests
 * so IDS tests run without requiring Track A's indexing module.
 */
function buildTestIfcIndex(content: string): IfcDocumentIndex {
  const entities: IfcEntityRecord[] = [];
  const entitiesById = new Map<number, IfcEntityRecord>();
  const entitiesByGuid = new Map<string, IfcEntityRecord[]>();
  const entitiesByType = new Map<string, IfcEntityRecord[]>();

  const parseArgs = (raw: string): IfcParamValue[] => {
    const args: IfcParamValue[] = [];
    let i = 0;
    const len = raw.length;
    const skipWs = () => {
      while (i < len && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\n" || raw[i] === "\r")) i++;
    };
    const parseOne = (): IfcParamValue => {
      skipWs();
      if (i >= len) return null;
      const ch = raw[i]!;
      if (ch === "$") {
        i++;
        return null;
      }
      if (ch === "*") {
        i++;
        return { kind: "derived" };
      }
      if (ch === "#") {
        const start = i++;
        while (i < len && raw[i]! >= "0" && raw[i]! <= "9") i++;
        const s = raw.slice(start, i);
        return { kind: "ref", id: Number(s.slice(1)), raw: s };
      }
      if (ch === "'") {
        i++;
        let val = "";
        while (i < len) {
          if (raw[i] === "'" && raw[i + 1] === "'") {
            val += "'";
            i += 2;
          } else if (raw[i] === "'") {
            i++;
            break;
          } else {
            val += raw[i++];
          }
        }
        return { kind: "string", value: val };
      }
      if (ch === ".") {
        const end = raw.indexOf(".", i + 1);
        const val = raw.slice(i + 1, end);
        i = end + 1;
        return { kind: "enum", value: val.toUpperCase() };
      }
      if (ch === "(") {
        i++;
        const items: IfcParamValue[] = [];
        skipWs();
        while (i < len && raw[i] !== ")") {
          items.push(parseOne());
          skipWs();
          if (raw[i] === ",") i++;
          skipWs();
        }
        if (raw[i] === ")") i++;
        return { kind: "list", items };
      }
      if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z")) {
        const start = i;
        while (i < len && /[A-Za-z0-9_]/.test(raw[i]!)) i++;
        const kw = raw.slice(start, i).toUpperCase();
        skipWs();
        if (raw[i] === "(") {
          i++;
          const inner = parseOne();
          skipWs();
          if (raw[i] === ")") i++;
          return { kind: "typed", type: kw, value: inner };
        }
        return { kind: "enum", value: kw };
      }
      const start = i;
      while (i < len && raw[i] !== "," && raw[i] !== ")" && raw[i] !== " ") i++;
      const tok = raw.slice(start, i);
      return { kind: "number", value: Number(tok) };
    };

    skipWs();
    while (i < len) {
      args.push(parseOne());
      skipWs();
      if (raw[i] === ",") i++;
      skipWs();
    }
    return args;
  };

  const schemaMatch = /FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i.exec(content);
  const schema = schemaMatch?.[1] ?? "IFC4";

  const lines = content.split(/\r?\n/);
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!.trim();
    if (!line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    const paren = line.indexOf("(", eq);
    const semi = line.lastIndexOf(");");
    if (eq === -1 || paren === -1 || semi === -1) continue;
    const rawId = line.slice(0, eq).trim();
    const id = Number(rawId.slice(1));
    const type = line
      .slice(eq + 1, paren)
      .trim()
      .toUpperCase();
    const argsRaw = line.slice(paren + 1, semi);
    const args = parseArgs(argsRaw);
    const ent: IfcEntityRecord = {
      id,
      rawId,
      type,
      argsRaw,
      args,
      startOffset: 0,
      endOffset: line.length,
      line: li + 1,
    };
    entities.push(ent);
    entitiesById.set(id, ent);
    const arr = entitiesByType.get(type) ?? [];
    arr.push(ent);
    entitiesByType.set(type, arr);
    if (args[0]?.kind === "string") {
      const g = entitiesByGuid.get(args[0].value) ?? [];
      g.push(ent);
      entitiesByGuid.set(args[0].value, g);
    }
  }

  const unwrap = (v: IfcParamValue | undefined): { value: string | number | boolean | null; valueType?: string } => {
    if (!v) return { value: null };
    if (v.kind === "typed") {
      const inner = unwrap(v.value);
      return { value: inner.value, valueType: v.type };
    }
    if (v.kind === "string" || v.kind === "number") return { value: v.value };
    if (v.kind === "enum") {
      if (v.value === "T") return { value: true };
      if (v.value === "F") return { value: false };
      return { value: v.value };
    }
    return { value: null };
  };

  const propertySetsByElementId = new Map<number, IfcPropertySet[]>();
  const quantitiesByElementId = new Map<number, IfcQuantitySet[]>();
  for (const rel of entitiesByType.get("IFCRELDEFINESBYPROPERTIES") ?? []) {
    const defRef = rel.args[5];
    const relList = rel.args[4];
    if (defRef?.kind !== "ref" || relList?.kind !== "list") continue;
    const defEnt = entitiesById.get(defRef.id);
    if (!defEnt) continue;

    if (defEnt.type === "IFCPROPERTYSET") {
      const props: Record<string, IfcPropertyValue> = {};
      const propList = defEnt.args[4];
      if (propList?.kind === "list") {
        for (const item of propList.items) {
          if (item?.kind !== "ref") continue;
          const pEnt = entitiesById.get(item.id);
          if (!pEnt || pEnt.type !== "IFCPROPERTYSINGLEVALUE") continue;
          const pName = pEnt.args[0]?.kind === "string" ? pEnt.args[0].value : "";
          const { value, valueType } = unwrap(pEnt.args[2]);
          props[pName] = { name: pName, value, valueType, entityId: pEnt.id };
        }
      }
      const pset: IfcPropertySet = {
        id: defEnt.id,
        name: defEnt.args[2]?.kind === "string" ? defEnt.args[2].value : "",
        properties: props,
      };
      for (const target of relList.items) {
        if (target?.kind !== "ref") continue;
        const arr = propertySetsByElementId.get(target.id) ?? [];
        arr.push(pset);
        propertySetsByElementId.set(target.id, arr);
      }
    } else if (defEnt.type === "IFCELEMENTQUANTITY") {
      const qtos: Record<string, IfcQuantityValue> = {};
      const qList = defEnt.args[5];
      if (qList?.kind === "list") {
        for (const item of qList.items) {
          if (item?.kind !== "ref") continue;
          const qEnt = entitiesById.get(item.id);
          if (!qEnt) continue;
          const qName = qEnt.args[0]?.kind === "string" ? qEnt.args[0].value : "";
          const qVal = qEnt.args[3]?.kind === "number" ? qEnt.args[3].value : 0;
          const kind: IfcQuantityValue["kind"] =
            qEnt.type === "IFCQUANTITYAREA" ? "area" : qEnt.type === "IFCQUANTITYVOLUME" ? "volume" : "length";
          qtos[qName] = { name: qName, kind, value: qVal, entityId: qEnt.id };
        }
      }
      const qset: IfcQuantitySet = {
        id: defEnt.id,
        name: defEnt.args[2]?.kind === "string" ? defEnt.args[2].value : "",
        quantities: qtos,
      };
      for (const target of relList.items) {
        if (target?.kind !== "ref") continue;
        const arr = quantitiesByElementId.get(target.id) ?? [];
        arr.push(qset);
        quantitiesByElementId.set(target.id, arr);
      }
    }
  }

  const containedInStoreyByElementId = new Map<number, number>();
  for (const rel of entitiesByType.get("IFCRELCONTAINEDINSPATIALSTRUCTURE") ?? []) {
    const storey = rel.args[5];
    const elems = rel.args[4];
    if (storey?.kind === "ref" && elems?.kind === "list") {
      for (const e of elems.items) {
        if (e?.kind === "ref") containedInStoreyByElementId.set(e.id, storey.id);
      }
    }
  }

  return {
    schema,
    header: { descriptions: [], schemas: [schema] },
    entities,
    entitiesById,
    entitiesByGuid,
    entitiesByType,
    spatialTree: [],
    containedInStoreyByElementId,
    propertySetsByElementId,
    quantitiesByElementId,
    voidsByElementId: new Map(),
    fillsByOpeningId: new Map(),
    spaceBoundaries: [],
    portConnections: [],
    systemsByElementId: new Map(),
    materialsByElementId: new Map(),
    classificationsByElementId: new Map(),
    units: { lengthToMeter: 1, areaToSqMeter: 1, volumeToCubicMeter: 1, angleToRadian: 1 },
  };
}

describe("buildingSMART IDS Validator", () => {
  it("parses sample-requirements.ids cleanly", () => {
    const idsXml = fs.readFileSync(path.join(EXAMPLES_DIR, "sample-requirements.ids"), "utf-8");
    const specs = parseIdsXml(idsXml);
    assert.equal(specs.length, 2);
    assert.equal(specs[0]!.name, "Wall Fire Rating Requirement");
    assert.deepEqual(specs[0]!.ifcVersion, ["IFC4"]);
    assert.equal(specs[0]!.applicability.minOccurs, 1);
    assert.equal(specs[0]!.applicability.maxOccurs, "unbounded");
    assert.equal(specs[0]!.applicability.facets[0]!.kind, "entity");
    assert.equal(specs[0]!.requirements[0]!.kind, "property");

    assert.equal(specs[1]!.name, "Space Net Floor Area Quantity Requirement");
    assert.equal(specs[1]!.requirements[0]!.kind, "property");
  });

  it("passes simple-building.ifc against sample-requirements.ids with zero failures", () => {
    const ifcContent = fs.readFileSync(path.join(EXAMPLES_DIR, "simple-building.ifc"), "utf-8");
    const idsXml = fs.readFileSync(path.join(EXAMPLES_DIR, "sample-requirements.ids"), "utf-8");
    const index = buildTestIfcIndex(ifcContent);

    const diags = validateIfcAgainstIds(index, idsXml);
    assert.equal(diags.length, 0, `Expected 0 IDS failures, got: ${JSON.stringify(diags, null, 2)}`);
  });

  it("flags IDS failures on #80 (Wall FireRating) and #40 (Space NetFloorArea) in noncompliant-clash.ifc", () => {
    const ifcContent = fs.readFileSync(path.join(EXAMPLES_DIR, "noncompliant-clash.ifc"), "utf-8");
    const idsXml = fs.readFileSync(path.join(EXAMPLES_DIR, "sample-requirements.ids"), "utf-8");
    const index = buildTestIfcIndex(ifcContent);

    const diags = validateIfcAgainstIds(index, idsXml);
    assert.ok(diags.every((d) => d.code === "IFC5001"));
    assert.ok(
      diags.some((d) => d.entityId === 80 && d.message.includes("FireRating")),
      "Expected IDS failure on #80",
    );
    assert.ok(
      diags.some((d) => d.entityId === 40 && d.message.includes("NetFloorArea")),
      "Expected IDS failure on #40",
    );
    assert.ok(
      diags.some((d) => d.entityId === 50 && d.message.includes("NetFloorArea")),
      "Expected IDS failure on #50",
    );
  });

  it("evaluates restriction/enumeration/pattern/bounds, attribute, material, classification, partOf, and minOccurs", () => {
    const ifcContent = fs.readFileSync(path.join(EXAMPLES_DIR, "simple-building.ifc"), "utf-8");
    const index = buildTestIfcIndex(ifcContent);
    // Attach material and classification to wall #70 and wall #80
    index.materialsByElementId.set(70, ["ReinforcedConcrete"]);
    index.materialsByElementId.set(80, ["GypsumDrywall"]);
    index.classificationsByElementId.set(70, [{ system: "Uniclass2015", itemReference: "EF_25_10", name: "Walls" }]);
    index.classificationsByElementId.set(80, [
      { system: "Uniclass2015", itemReference: "EF_25_10", name: "Partitions" },
    ]);

    const idsXml = `<?xml version="1.0" encoding="UTF-8"?>
<ids:ids xmlns:ids="http://standards.buildingsmart.org/IDS" xmlns:xs="http://www.w3.org/2001/XMLSchema">
  <ids:specifications>
    <ids:specification name="Standard Wall Envelope &amp; Naming Rules" ifcVersion="IFC4">
      <ids:applicability minOccurs="1">
        <ids:entity>
          <ids:name><ids:simpleValue>IFCWALL</ids:simpleValue></ids:name>
          <ids:predefinedType><ids:simpleValue>STANDARD</ids:simpleValue></ids:predefinedType>
        </ids:entity>
      </ids:applicability>
      <ids:requirements>
        <ids:attribute>
          <ids:name><ids:simpleValue>Tag</ids:simpleValue></ids:name>
          <ids:value>
            <ids:restriction base="xs:string">
              <xs:pattern value="W-(EXT|INT)-[0-9]{2}" />
            </ids:restriction>
          </ids:value>
        </ids:attribute>
        <ids:property>
          <ids:propertySet><ids:simpleValue>Pset_WallCommon</ids:simpleValue></ids:propertySet>
          <ids:baseName><ids:simpleValue>FireRating</ids:simpleValue></ids:baseName>
          <ids:value>
            <ids:restriction base="xs:string">
              <xs:enumeration value="1HR" />
              <xs:enumeration value="2HR" />
            </ids:restriction>
          </ids:value>
        </ids:property>
        <ids:property>
          <ids:propertySet><ids:simpleValue>Pset_WallCommon</ids:simpleValue></ids:propertySet>
          <ids:baseName><ids:simpleValue>ThermalTransmittance</ids:simpleValue></ids:baseName>
          <ids:value>
            <ids:restriction base="xs:double">
              <xs:minInclusive value="0.1" />
              <xs:maxInclusive value="1.5" />
            </ids:restriction>
          </ids:value>
        </ids:property>
        <ids:partOf relation="IFCRELCONTAINEDINSPATIALSTRUCTURE">
          <ids:entity>
            <ids:name><ids:simpleValue>IFCBUILDINGSTOREY</ids:simpleValue></ids:name>
          </ids:entity>
        </ids:partOf>
        <ids:material cardinality="optional">
          <ids:value>
            <ids:restriction base="xs:string">
              <xs:enumeration value="ReinforcedConcrete" />
              <xs:enumeration value="GypsumDrywall" />
            </ids:restriction>
          </ids:value>
        </ids:material>
      </ids:requirements>
    </ids:specification>
    <ids:specification name="Wall Classification &amp; Prohibited Check" ifcVersion="IFC4">
      <ids:applicability minOccurs="1">
        <ids:entity>
          <ids:name><ids:simpleValue>IFCWALL</ids:simpleValue></ids:name>
        </ids:entity>
      </ids:applicability>
      <ids:requirements>
        <ids:classification>
          <ids:system><ids:simpleValue>Uniclass2015</ids:simpleValue></ids:system>
          <ids:value>
            <ids:restriction base="xs:string">
              <xs:pattern value="EF_25_[0-9]{2}" />
            </ids:restriction>
          </ids:value>
        </ids:classification>
      </ids:requirements>
    </ids:specification>
    <ids:specification name="Required Column Presence" ifcVersion="IFC4">
      <ids:applicability minOccurs="1">
        <ids:entity>
          <ids:name><ids:simpleValue>IFCCOLUMN</ids:simpleValue></ids:name>
        </ids:entity>
      </ids:applicability>
      <ids:requirements />
    </ids:specification>
  </ids:specifications>
</ids:ids>`;

    const diags = validateIfcAgainstIds(index, idsXml);
    // Spec 1 passes completely (all 3 walls match Tag pattern, FireRating enum, ThermalTransmittance [0.1..1.5], partOf storey, optional material on #70 & #80)
    assert.equal(
      diags.some((d) => d.message.includes("Standard Wall Envelope & Naming Rules")),
      false,
      `Expected Spec 1 to pass, got: ${JSON.stringify(diags)}`,
    );
    // Spec 2 fails only on #90 (which had no classification assigned)
    const spec2Fails = diags.filter((d) => d.message.includes("Wall Classification"));
    assert.equal(spec2Fails.length, 1);
    assert.equal(spec2Fails[0]!.entityId, 90);
    // Spec 3 fails minOccurs=1 because simple-building.ifc has 0 IFCCOLUMN entities
    assert.ok(
      diags.some((d) => d.message.includes("Required Column Presence") && d.message.includes("Expected at least 1")),
    );
  });

  it("normalizes MILLIMETRE property bounds to SI meters and generates JSON + HTML IDS audit reports", () => {
    const mmDoorsText = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');
FILE_NAME('doors.ifc','2026-01-01T00:00:00',('Author'),('Org'),'Pre','Orig','Auth');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9L',$,'MMProject',$,$,$,$,$,#2);
#2=IFCUNITASSIGNMENT((#3));
#3=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);
#10=IFCDOOR('1000000000000000000001',$,'PassDoor',$,$,$,$,$,2100.0,900.0,.DOOR.,$,$);
#11=IFCDOOR('1000000000000000000002',$,'LowDoor',$,$,$,$,$,1800.0,900.0,.DOOR.,$,$);
#20=IFCPROPERTYSINGLEVALUE('ClearHeight',$,IFCPOSITIVELENGTHMEASURE(2100.0),$);
#21=IFCPROPERTYSINGLEVALUE('ClearHeight',$,IFCPOSITIVELENGTHMEASURE(1800.0),$);
#22=IFCPROPERTYSET('2000000000000000000001',$,'Pset_DoorCommon',$,(#20));
#23=IFCPROPERTYSET('2000000000000000000002',$,'Pset_DoorCommon',$,(#21));
#24=IFCRELDEFINESBYPROPERTIES('3000000000000000000001',$,$,$,(#10),#22);
#25=IFCRELDEFINESBYPROPERTIES('3000000000000000000002',$,$,$,(#11),#23);
ENDSEC;
END-ISO-10303-21;`;

    const index = indexIfcDocument(mmDoorsText);
    const idsXml = `<?xml version="1.0" encoding="UTF-8"?>
<ids:ids xmlns:ids="http://standards.buildingsmart.org/IDS" xmlns:xs="http://www.w3.org/2001/XMLSchema">
  <ids:specifications>
    <ids:specification name="DoorClearHeightSI" ifcVersion="IFC4">
      <ids:applicability minOccurs="1" maxOccurs="unbounded">
        <ids:entity><ids:name><ids:simpleValue>IFCDOOR</ids:simpleValue></ids:name></ids:entity>
      </ids:applicability>
      <ids:requirements>
        <ids:property dataType="IFCPOSITIVELENGTHMEASURE" cardinality="required">
          <ids:propertySet><ids:simpleValue>Pset_DoorCommon</ids:simpleValue></ids:propertySet>
          <ids:baseName><ids:simpleValue>ClearHeight</ids:simpleValue></ids:baseName>
          <ids:value>
            <xs:restriction base="xs:double">
              <xs:minInclusive value="2.0"/>
            </xs:restriction>
          </ids:value>
        </ids:property>
      </ids:requirements>
    </ids:specification>
  </ids:specifications>
</ids:ids>`;

    const report = generateIdsAuditReport(index, idsXml);
    assert.equal(report.totalSpecifications, 1);
    assert.equal(report.passedSpecifications, 0);
    assert.equal(report.failedSpecifications, 1);
    assert.equal(report.totalChecks, 2);
    assert.equal(report.failedChecks, 1);
    assert.equal(report.passRate, 0.5);
    assert.equal(report.diagnostics[0]!.entityId, 11);
    assert.ok(report.html.includes("IDS 1.0 Audit Report"));
    assert.ok(report.html.includes("DoorClearHeightSI"));
  });
});
