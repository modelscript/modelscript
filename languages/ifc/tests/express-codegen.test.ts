// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runGenerateCli } from "../scripts/generate-ifc-schema.js";
import { emitTypeScriptSchemaModule, parseExpressSchema, type ExpressSchemaAst } from "../src/schema-gen/index.js";
import type { IfcSchemaEntityDef } from "../src/schema.js";
import { IFC_ENUMS } from "../src/schema.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../..");

const IFC_EXPRESS_EXCERPT = `
(*
  Authentic IFC4 / IFC4X3_ADD2 EXPRESS excerpt for parser & codegen verification.
  (* Nested block comment: EXPRESS supports (* arbitrary nesting *) inside comments! *)
*)
SCHEMA IFC4X3_ADD2;

-- Defined scalar and measured types
TYPE IfcGloballyUniqueId = STRING(22) FIXED;
END_TYPE;

TYPE IfcLabel = STRING(255);
END_TYPE;

TYPE IfcText = STRING;
END_TYPE;

TYPE IfcLengthMeasure = REAL;
END_TYPE;

TYPE IfcParameterValue = REAL;
END_TYPE;

TYPE IfcPositiveLengthMeasure = IfcLengthMeasure;
 WHERE
  WR1 : SELF > 0.;
END_TYPE;

TYPE IfcCompoundPlaneAngleMeasure = LIST [3:4] OF INTEGER;
 WHERE
  MinutesInRange : ABS(SELF[2]) < 60;
  SecondsInRange : ABS(SELF[3]) < 60;
END_TYPE;

-- Enumeration types
TYPE IfcWallTypeEnum = ENUMERATION OF
  (MOVABLE
  ,PARAPET
  ,PARTITIONING
  ,PLUMBINGWALL
  ,SHEAR
  ,SOLIDWALL
  ,STANDARD
  ,POLYGONAL
  ,ELEMENTEDWALL
  ,RETAININGWALL
  ,WAVEWALL
  ,USERDEFINED
  ,NOTDEFINED);
END_TYPE;

TYPE IfcAlignmentTypeEnum = ENUMERATION OF
  (USERDEFINED
  ,NOTDEFINED);
END_TYPE;

-- Select type
TYPE IfcTrimmingSelect = SELECT
  (IfcCartesianPoint
  ,IfcParameterValue);
END_TYPE;

-- Entities: Kernel & Spatial / Building / Geometry / Alignment
ENTITY IfcRoot
 ABSTRACT SUPERTYPE OF (ONEOF
  (IfcObjectDefinition
  ,IfcPropertyDefinition
  ,IfcRelationship));
  GlobalId : IfcGloballyUniqueId;
  OwnerHistory : OPTIONAL IfcOwnerHistory;
  Name : OPTIONAL IfcLabel;
  Description : OPTIONAL IfcText;
 UNIQUE
  UR1 : GlobalId;
END_ENTITY;

ENTITY IfcObjectDefinition
 ABSTRACT SUPERTYPE OF (ONEOF
  (IfcContext
  ,IfcObject
  ,IfcTypeObject))
 SUBTYPE OF (IfcRoot);
 INVERSE
  HasAssignments : SET [0:?] OF IfcRelAssigns FOR RelatedObjects;
  Decomposes : SET [0:1] OF IfcRelAggregates FOR RelatedObjects;
  IsDecomposedBy : SET [0:?] OF IfcRelAggregates FOR RelatingObject;
END_ENTITY;

ENTITY IfcObject
 ABSTRACT SUPERTYPE OF (ONEOF
  (IfcProduct))
 SUBTYPE OF (IfcObjectDefinition);
  ObjectType : OPTIONAL IfcLabel;
END_ENTITY;

ENTITY IfcProduct
 ABSTRACT SUPERTYPE OF (ONEOF
  (IfcElement
  ,IfcPositioningElement))
 SUBTYPE OF (IfcObject);
  ObjectPlacement : OPTIONAL IfcObjectPlacement;
  Representation : OPTIONAL IfcProductRepresentation;
 INVERSE
  ReferencedBy : SET [0:?] OF IfcRelAssignsToProduct FOR RelatingProduct;
 WHERE
  PlacementForShapeRepresentation : (EXISTS(Representation) AND EXISTS(ObjectPlacement)) OR (NOT(EXISTS(Representation)));
END_ENTITY;

ENTITY IfcWall
 SUBTYPE OF (IfcBuildingElement);
  PredefinedType : OPTIONAL IfcWallTypeEnum;
 WHERE
  CorrectPredefinedType : NOT(EXISTS(PredefinedType)) OR (PredefinedType <> IfcWallTypeEnum.USERDEFINED) OR ((PredefinedType = IfcWallTypeEnum.USERDEFINED) AND EXISTS(SELF\\IfcObject.ObjectType));
END_ENTITY;

ENTITY IfcCartesianPoint
 SUBTYPE OF (IfcPoint);
  Coordinates : LIST [1:3] OF IfcLengthMeasure;
 DERIVE
  Dim : INTEGER := SIZEOF(Coordinates);
END_ENTITY;

ENTITY IfcDirection
 SUBTYPE OF (IfcGeometricRepresentationItem);
  DirectionRatios : LIST [2:3] OF REAL;
 DERIVE
  Dim : INTEGER := SIZEOF(DirectionRatios);
 WHERE
  MagnitudeGreaterZero : SIZEOF(QUERY(Tmp <* DirectionRatios | Tmp <> 0.0)) > 0;
END_ENTITY;

ENTITY IfcExtrudedAreaSolid
 SUBTYPE OF (IfcSweptAreaSolid);
  ExtrudedDirection : IfcDirection;
  Depth : IfcPositiveLengthMeasure;
 DERIVE
  SELF\\IfcSweptAreaSolid.Dim : INTEGER := 3;
 WHERE
  PositiveLengthMeasure : Depth > 0.0;
  ValidExtrusionDirection : IfcDotProduct(IfcRepresentationItem.DirectionRatios, ExtrudedDirection.DirectionRatios) <> 0.0;
END_ENTITY;

-- IFC4X3 Infrastructure Alignment
ENTITY IfcAlignment
 SUBTYPE OF (IfcLinearPositioningElement);
  PredefinedType : OPTIONAL IfcAlignmentTypeEnum;
  Segments : OPTIONAL ARRAY [1:3] OF UNIQUE IfcAlignmentSegment;
 DERIVE
  HasValidSegments : BOOLEAN := TRUE;
 INVERSE
  HorizontalProjection : SET [0:1] OF IfcAlignmentHorizontal FOR RelatingAlignment;
 WHERE
  ConsistentType : EXISTS(PredefinedType) OR TRUE;
END_ENTITY;

(* Helper function in EXPRESS that parser should cleanly skip *)
FUNCTION IfcDotProduct(Arg1, Arg2 : IfcDirection) : REAL;
  RETURN (0.0);
END_FUNCTION;

END_SCHEMA;
`;

describe("ISO 10303-11 EXPRESS parser & TypeScript codegen", () => {
  it("parses schema name, types, enums, selects, entities, DERIVE, INVERSE, UNIQUE, WHERE, and nested comments", () => {
    const ast: ExpressSchemaAst = parseExpressSchema(IFC_EXPRESS_EXCERPT);

    assert.equal(ast.schemaName, "IFC4X3_ADD2");
    assert.equal(ast.auxiliaryDeclarations.length, 1);
    assert.deepEqual(ast.auxiliaryDeclarations[0], { kind: "FUNCTION", name: "IfcDotProduct" });

    // Types
    const guidType = ast.types.find((t) => t.name === "IfcGloballyUniqueId");
    assert.ok(guidType);
    assert.equal(guidType.kind, "defined");
    assert.equal(guidType.underlyingType?.baseType, "STRING");
    assert.equal(guidType.underlyingType?.widthSpec, "(22) FIXED");

    const posLenType = ast.types.find((t) => t.name === "IfcPositiveLengthMeasure");
    assert.ok(posLenType);
    assert.equal(posLenType.kind, "defined");
    assert.equal(posLenType.underlyingType?.baseType, "IfcLengthMeasure");
    assert.equal(posLenType.whereRules.length, 1);
    assert.equal(posLenType.whereRules[0]?.name, "WR1");
    assert.equal(posLenType.whereRules[0]?.expression, "SELF > 0.");

    const compoundAngle = ast.types.find((t) => t.name === "IfcCompoundPlaneAngleMeasure");
    assert.ok(compoundAngle);
    assert.equal(compoundAngle.underlyingType?.isCollection, true);
    assert.equal(compoundAngle.underlyingType?.baseType, "INTEGER");
    assert.deepEqual(compoundAngle.underlyingType?.collections[0], {
      kind: "LIST",
      lowerBound: "3",
      upperBound: "4",
    });
    assert.equal(compoundAngle.whereRules.length, 2);

    // Enums & Selects
    const wallEnum = ast.types.find((t) => t.name === "IfcWallTypeEnum");
    assert.ok(wallEnum);
    assert.equal(wallEnum.kind, "enumeration");
    assert.deepEqual(wallEnum.enumValues, IFC_ENUMS.IfcWallTypeEnum);

    const trimSelect = ast.types.find((t) => t.name === "IfcTrimmingSelect");
    assert.ok(trimSelect);
    assert.equal(trimSelect.kind, "select");
    assert.deepEqual(trimSelect.selectTypes, ["IfcCartesianPoint", "IfcParameterValue"]);

    // Entities
    const ifcRoot = ast.entities.find((e) => e.name === "IfcRoot");
    assert.ok(ifcRoot);
    assert.equal(ifcRoot.isAbstract, true);
    assert.deepEqual(ifcRoot.supertypeOf, ["IfcObjectDefinition", "IfcPropertyDefinition", "IfcRelationship"]);
    assert.deepEqual(ifcRoot.subtypeOf, []);
    assert.equal(ifcRoot.attributes.length, 4);
    assert.deepEqual(
      ifcRoot.attributes.map((a) => ({ name: a.name, type: a.type.baseType, optional: a.optional })),
      [
        { name: "GlobalId", type: "IfcGloballyUniqueId", optional: false },
        { name: "OwnerHistory", type: "IfcOwnerHistory", optional: true },
        { name: "Name", type: "IfcLabel", optional: true },
        { name: "Description", type: "IfcText", optional: true },
      ],
    );
    assert.deepEqual(ifcRoot.uniqueRules, [{ name: "UR1", attributes: ["GlobalId"] }]);

    const ifcObjDef = ast.entities.find((e) => e.name === "IfcObjectDefinition");
    assert.ok(ifcObjDef);
    assert.equal(ifcObjDef.isAbstract, true);
    assert.deepEqual(ifcObjDef.subtypeOf, ["IfcRoot"]);
    assert.equal(ifcObjDef.inverseAttributes.length, 3);
    assert.deepEqual(ifcObjDef.inverseAttributes[0], {
      name: "HasAssignments",
      collection: { kind: "SET", lowerBound: "0", upperBound: "?" },
      entityName: "IfcRelAssigns",
      forAttribute: "RelatedObjects",
    });

    const ifcProduct = ast.entities.find((e) => e.name === "IfcProduct");
    assert.ok(ifcProduct);
    assert.equal(ifcProduct.isAbstract, true);
    assert.deepEqual(ifcProduct.subtypeOf, ["IfcObject"]);
    assert.equal(ifcProduct.attributes.length, 2);
    assert.equal(ifcProduct.inverseAttributes.length, 1);
    assert.equal(ifcProduct.whereRules[0]?.name, "PlacementForShapeRepresentation");

    const ifcWall = ast.entities.find((e) => e.name === "IfcWall");
    assert.ok(ifcWall);
    assert.equal(ifcWall.isAbstract, false);
    assert.deepEqual(ifcWall.subtypeOf, ["IfcBuildingElement"]);
    assert.equal(ifcWall.attributes[0]?.name, "PredefinedType");
    assert.equal(ifcWall.attributes[0]?.type.baseType, "IfcWallTypeEnum");
    assert.equal(ifcWall.attributes[0]?.optional, true);

    const ifcExtruded = ast.entities.find((e) => e.name === "IfcExtrudedAreaSolid");
    assert.ok(ifcExtruded);
    assert.deepEqual(ifcExtruded.subtypeOf, ["IfcSweptAreaSolid"]);
    assert.equal(ifcExtruded.attributes.length, 2);
    assert.equal(ifcExtruded.attributes[1]?.name, "Depth");
    assert.equal(ifcExtruded.attributes[1]?.type.baseType, "IfcPositiveLengthMeasure");
    assert.equal(ifcExtruded.deriveAttributes.length, 1);
    assert.equal(ifcExtruded.deriveAttributes[0]?.isRedeclaration, true);
    assert.equal(ifcExtruded.deriveAttributes[0]?.redeclaredFrom, "IfcSweptAreaSolid");
    assert.equal(ifcExtruded.deriveAttributes[0]?.name, "Dim");
    assert.equal(ifcExtruded.deriveAttributes[0]?.expression, "3");
    assert.ok(ifcExtruded.whereRules.some((r) => r.name === "PositiveLengthMeasure"));
    assert.ok(ifcExtruded.whereRules.some((r) => r.name === "ValidExtrusionDirection"));

    const ifcAlignment = ast.entities.find((e) => e.name === "IfcAlignment");
    assert.ok(ifcAlignment);
    assert.deepEqual(ifcAlignment.subtypeOf, ["IfcLinearPositioningElement"]);
    assert.equal(ifcAlignment.attributes[1]?.type.isCollection, true);
    assert.equal(ifcAlignment.attributes[1]?.type.collections[0]?.kind, "ARRAY");
    assert.equal(ifcAlignment.attributes[1]?.type.collections[0]?.unique, true);
    assert.equal(ifcAlignment.deriveAttributes[0]?.name, "HasValidSegments");
    assert.equal(ifcAlignment.inverseAttributes[0]?.entityName, "IfcAlignmentHorizontal");
  });

  it("emits valid TypeScript matching IfcSchemaEntityDef & IFC_ENUMS, compiles with tsc, and imports cleanly", async () => {
    const ast = parseExpressSchema(IFC_EXPRESS_EXCERPT);
    const emittedTs = emitTypeScriptSchemaModule(ast);

    const tmpDir = mkdtempSync(resolve(__dirname, ".tmp-codegen-"));
    const generatedFile = resolve(tmpDir, "generated-schema.ts");

    try {
      writeFileSync(generatedFile, emittedTs, "utf8");

      // 1. Verify strict TypeScript type-checking with tsc
      const tscBin = resolve(repoRoot, "node_modules/.bin/tsc");
      execFileSync(
        tscBin,
        [
          "--noEmit",
          "--strict",
          "--exactOptionalPropertyTypes",
          "--skipLibCheck",
          "--types",
          "node",
          "--target",
          "ES2022",
          "--module",
          "NodeNext",
          "--moduleResolution",
          "NodeNext",
          generatedFile,
        ],
        { cwd: repoRoot, stdio: "pipe", timeout: 20000 },
      );

      // 2. Dynamically import & evaluate generated module
      const mod = (await import(pathToFileURL(generatedFile).href)) as {
        GENERATED_SCHEMA_NAME: string;
        GENERATED_IFC_ENTITIES: Record<string, IfcSchemaEntityDef>;
        GENERATED_IFC_ENUMS: Record<string, string[]>;
        GENERATED_IFC_SELECTS: Record<string, string[]>;
        GENERATED_IFC_WHERE_RULES: Record<string, Record<string, string>>;
      };

      assert.equal(mod.GENERATED_SCHEMA_NAME, "IFC4X3_ADD2");

      // Entity metadata parity with IfcSchemaEntityDef
      const rootDef: IfcSchemaEntityDef | undefined = mod.GENERATED_IFC_ENTITIES.IFCROOT;
      assert.ok(rootDef);
      assert.equal(rootDef.abstract, true);
      assert.equal(rootDef.supertype, undefined);
      assert.equal(rootDef.attributes.length, 4);
      assert.deepEqual(rootDef.attributes[0], {
        name: "GlobalId",
        type: "IfcGloballyUniqueId",
        optional: false,
      });

      const wallDef = mod.GENERATED_IFC_ENTITIES.IFCWALL;
      assert.ok(wallDef);
      assert.equal(wallDef.supertype, "IFCBUILDINGELEMENT");
      assert.equal(wallDef.abstract, undefined);
      assert.deepEqual(wallDef.attributes, [{ name: "PredefinedType", type: "IfcWallTypeEnum", optional: true }]);

      const extrudedDef = mod.GENERATED_IFC_ENTITIES.IFCEXTRUDEDAREASOLID;
      assert.ok(extrudedDef);
      assert.equal(extrudedDef.supertype, "IFCSWEPTAREASOLID");
      assert.deepEqual(extrudedDef.attributes, [
        { name: "ExtrudedDirection", type: "IfcDirection", optional: false },
        { name: "Depth", type: "IfcPositiveLengthMeasure", optional: false },
      ]);

      const alignmentDef = mod.GENERATED_IFC_ENTITIES.IFCALIGNMENT;
      assert.ok(alignmentDef);
      assert.equal(alignmentDef.supertype, "IFCLINEARPOSITIONINGELEMENT");
      assert.equal(alignmentDef.attributes[1]?.isList, true);
      assert.equal(alignmentDef.attributes[1]?.type, "IfcAlignmentSegment");

      // Enum & Select parity
      assert.deepEqual(mod.GENERATED_IFC_ENUMS.IfcWallTypeEnum, IFC_ENUMS.IfcWallTypeEnum);
      assert.deepEqual(mod.GENERATED_IFC_ENUMS.IfcAlignmentTypeEnum, ["USERDEFINED", "NOTDEFINED"]);
      assert.deepEqual(mod.GENERATED_IFC_SELECTS.IfcTrimmingSelect, ["IfcCartesianPoint", "IfcParameterValue"]);

      // WHERE rules
      assert.equal(mod.GENERATED_IFC_WHERE_RULES.IfcPositiveLengthMeasure?.WR1, "SELF > 0.");
      assert.equal(mod.GENERATED_IFC_WHERE_RULES.IfcExtrudedAreaSolid?.PositiveLengthMeasure, "Depth > 0.0");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles CLI script invocation and missing-arguments usage error", () => {
    const tmpDir = mkdtempSync(resolve(__dirname, ".tmp-cli-"));
    const expPath = resolve(tmpDir, "mini.exp");
    const outPath = resolve(tmpDir, "nested/mini-schema.ts");

    try {
      // Missing args returns exit code 1
      assert.equal(runGenerateCli([]), 1);
      assert.equal(runGenerateCli(["only-one-arg.exp"]), 1);

      writeFileSync(
        expPath,
        `SCHEMA MINI;
         TYPE MyEnum = ENUMERATION OF (A, B); END_TYPE;
         ENTITY MyBase ABSTRACT; Name : OPTIONAL STRING; END_ENTITY;
         END_SCHEMA;`,
        "utf8",
      );

      assert.equal(runGenerateCli([expPath, outPath]), 0);
      const output = readFileSync(outPath, "utf8");
      assert.ok(output.includes('GENERATED_SCHEMA_NAME: string = "MINI"'));
      assert.ok(output.includes('"MYBASE"'));
      assert.ok(output.includes('"MyEnum": ["A","B"]'));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("ignores comment markers inside string literals and rejects unterminated block comments", () => {
    const ast = parseExpressSchema(`
      SCHEMA STR_TEST;
      ENTITY TestEntity;
        Tag : STRING;
      WHERE
        WR1 : Tag <> '(* not a comment -- still string *)';
      END_ENTITY;
      END_SCHEMA;
    `);
    assert.equal(ast.entities[0]?.whereRules[0]?.expression, "Tag <> '(* not a comment -- still string *)'");

    assert.throws(
      () => parseExpressSchema("SCHEMA BAD; (* unterminated (* nested *) END_SCHEMA;"),
      /Unterminated EXPRESS block comment/,
    );
  });
});
