// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  decodeSpfString,
  extractParamList,
  extractParamNumber,
  extractParamRef,
  extractParamString,
  extractPropertyScalar,
  parseSpfArgs,
  splitSpfArgs,
  validateIfcGuid,
} from "../src/ifc-utils.js";
import {
  getAllAttributes,
  getEntityDoc,
  IFC_ENUMS,
  IFC_PSET_CATALOG,
  IFC_QTO_CATALOG,
  IFC_SCHEMA_ENTITIES,
  isSubtypeOf,
  parseIfcHeader,
  scanIfcEntities,
} from "../src/schema.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const simpleBuildingText = readFileSync(resolve(__dirname, "../examples/simple-building.ifc"), "utf8");

describe("IFC SPF utilities (ifc-utils)", () => {
  it("validates 22-character IFC base64 GUIDs", () => {
    assert.equal(validateIfcGuid("0YvctVUKr0kugbFTf53O9A"), true);
    assert.equal(validateIfcGuid("0WallSouth000000000001"), true);
    assert.equal(validateIfcGuid("4YvctVUKr0kugbFTf53O9E"), true);
    assert.equal(validateIfcGuid("abcDEF0123456789_$ABCD"), true);

    assert.equal(validateIfcGuid(""), false);
    assert.equal(validateIfcGuid("0YvctVUKr0kugbFTf53O9"), false); // 21 chars
    assert.equal(validateIfcGuid("0YvctVUKr0kugbFTf53O9AA"), false); // 23 chars
    assert.equal(validateIfcGuid("0YvctVUKr0kugbFTf53O9+"), false); // invalid '+'
    assert.equal(validateIfcGuid("0YvctVUKr0kugbFTf53O9/"), false); // invalid '/'
    assert.equal(validateIfcGuid("0YvctVUK-0kugbFTf53O9A"), false); // invalid '-'
  });

  it("decodes SPF strings with '' escapes and \\X2\\...\\X0\\ UTF-16BE sequences", () => {
    assert.equal(decodeSpfString("'SimpleWall'"), "SimpleWall");
    assert.equal(decodeSpfString("'Architect''s Office'"), "Architect's Office");
    assert.equal(decodeSpfString("''"), "");
    assert.equal(decodeSpfString("'B\\X2\\00FC\\X0\\ro'"), "Büro");
    assert.equal(decodeSpfString("'\\X2\\4E2D6587\\X0\\ Room'"), "中文 Room");
    assert.equal(decodeSpfString("'\\X2\\D83DDE00\\X0\\'"), "😀");
    assert.equal(decodeSpfString("'\\X\\E4\\S\\d'"), "ää");
    assert.equal(decodeSpfString("'Line1\\N\\Line2\\T\\End\\\\'"), "Line1\nLine2\tEnd\\");
  });

  it("splits top-level SPF arguments without breaking on nested parens or strings", () => {
    const raw = "'0Wall,1',(1.0,(2.0,3.0)),'It''s (#99)',IFCLABEL('A,B'),$,*";
    const parts = splitSpfArgs(raw);
    assert.deepEqual(parts, ["'0Wall,1'", "(1.0,(2.0,3.0))", "'It''s (#99)'", "IFCLABEL('A,B')", "$", "*"]);
    assert.deepEqual(splitSpfArgs("   "), []);
  });

  it("parses SPF parameters and extracts typed values cleanly", () => {
    const args = parseSpfArgs("'Name',#42,100,3.5,.STANDARD.,$,*,IFCLABEL('2HR'),IFCBOOLEAN(.T.),(#10,#20)");
    assert.equal(args.length, 10);
    assert.equal(extractParamString(args[0]), "Name");
    assert.equal(extractParamRef(args[1]), 42);
    assert.deepEqual(args[2], { kind: "number", value: 100, isInteger: true });
    assert.equal(extractParamNumber(args[3]), 3.5);
    assert.deepEqual(args[4], { kind: "enum", value: "STANDARD" });
    assert.equal(args[5], null);
    assert.deepEqual(args[6], { kind: "derived" });
    assert.equal(extractParamString(args[7]), "2HR");
    assert.deepEqual(extractPropertyScalar(args[8]), { value: true, valueType: "IFCBOOLEAN" });
    assert.equal(extractParamList(args[9]).length, 2);
    assert.equal(extractParamRef(extractParamList(args[9])[1]), 20);
  });
});

describe("IFC4 + IFC4X3_ADD2 Schema Registry (schema)", () => {
  it("contains 180+ IFC4 and IFC4X3_ADD2 entities, enums, Psets, and Qtos", () => {
    const entityCount = Object.keys(IFC_SCHEMA_ENTITIES).length;
    assert.ok(entityCount >= 180, `Expected >= 180 IFC entities, got ${entityCount}`);
    assert.ok("IFCALIGNMENT" in IFC_SCHEMA_ENTITIES);
    assert.ok("IFCALIGNMENTHORIZONTALSEGMENT" in IFC_SCHEMA_ENTITIES);
    assert.ok("IFCBRIDGE" in IFC_SCHEMA_ENTITIES);
    assert.ok("IFCDISTRIBUTIONPORT" in IFC_SCHEMA_ENTITIES);
    assert.ok(IFC_ENUMS["IfcWallTypeEnum"]?.includes("STANDARD"));
    assert.ok(IFC_PSET_CATALOG["Pset_WallCommon"]?.some((p) => p.name === "ThermalTransmittance"));
    assert.ok(IFC_QTO_CATALOG["Qto_SpaceBaseQuantities"]?.some((q) => q.name === "NetFloorArea"));
  });

  it("resolves EXPRESS inheritance hierarchy via isSubtypeOf", () => {
    assert.equal(isSubtypeOf("IFCWALLSTANDARDCASE", "IFCBUILDINGELEMENT"), true);
    assert.equal(isSubtypeOf("IfcWallStandardCase", "ifcroot"), true);
    assert.equal(isSubtypeOf("IFCWALL", "IFCWALL"), true);
    assert.equal(isSubtypeOf("IFCDUCTSEGMENT", "IFCDISTRIBUTIONFLOWELEMENT"), true);
    assert.equal(isSubtypeOf("IFCALIGNMENT", "IFCPOSITIONINGELEMENT"), true);
    assert.equal(isSubtypeOf("IFCRELSPACEBOUNDARY2NDLEVEL", "IFCRELSPACEBOUNDARY"), true);
    assert.equal(isSubtypeOf("IFCWALL", "IFCSLAB"), false);
    assert.equal(isSubtypeOf("UNKNOWN_ENTITY", "IFCROOT"), false);
  });

  it("flattens inherited positional attributes in EXPRESS order via getAllAttributes", () => {
    const wallAttrs = getAllAttributes("IFCWALL");
    assert.deepEqual(
      wallAttrs.map((a) => a.name),
      [
        "GlobalId",
        "OwnerHistory",
        "Name",
        "Description",
        "ObjectType",
        "ObjectPlacement",
        "Representation",
        "Tag",
        "PredefinedType",
      ],
    );
    assert.equal(wallAttrs[0]?.optional, false);
    assert.equal(wallAttrs[8]?.optional, true);

    const spaceAttrs = getAllAttributes("IFCSPACE");
    assert.deepEqual(
      spaceAttrs.map((a) => a.name),
      [
        "GlobalId",
        "OwnerHistory",
        "Name",
        "Description",
        "ObjectType",
        "ObjectPlacement",
        "Representation",
        "LongName",
        "CompositionType",
        "PredefinedType",
        "ElevationWithFlooring",
      ],
    );

    assert.equal(getAllAttributes("NONEXISTENT").length, 0);
    assert.ok((getEntityDoc("IFCWALL") ?? "").length > 10);
  });

  it("parses header metadata and scans entities from simple-building.ifc", () => {
    const header = parseIfcHeader(simpleBuildingText);
    assert.deepEqual(header.schemas, ["IFC4"]);
    assert.equal(header.fileName, "simple-building.ifc");
    assert.equal(header.implementationLevel, "2;1");
    assert.equal(header.author, "ModelScript Architect");
    assert.equal(header.organization, "ModelScript AEC");
    assert.deepEqual(header.descriptions, ["ViewDefinition [CoordinationView_V2.0]"]);

    const entities = scanIfcEntities(simpleBuildingText);
    assert.ok(entities.length > 100);
    const project = entities.find((e) => e.id === 1);
    assert.ok(project);
    assert.equal(project.type, "IFCPROJECT");
    assert.equal(project.line, 8);
    assert.equal(extractParamString(project.args[2]), "SimpleTwoStoreyBuilding");
  });

  it("ignores comments and #id patterns inside string literals when scanning", () => {
    const snippet = `ISO-10303-21;
HEADER;
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
/* #999=IFCWALL('fake',$,$,$,$,$,$,$,$); */
#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9A',$,'#888=FAKE()',$,$,$,$,$,$);
ENDSEC;
END-ISO-10303-21;`;
    const entities = scanIfcEntities(snippet);
    assert.equal(entities.length, 1);
    assert.equal(entities[0]?.id, 1);
    assert.equal(extractParamString(entities[0]?.args[2]), "#888=FAKE()");
  });
});
