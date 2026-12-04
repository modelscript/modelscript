// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SysMLBuilder } from "../src/builder/builder.js";
import { SysMLPrinter } from "../src/builder/printer.js";
import { areDimensionsEqual, inferExpressionDimension, MASS } from "../src/dimensions.js";
import {
  createSysML2QueryEngine,
  createSysML2WorkspaceIndex,
  getSysmlParser,
  loadEmbeddedKerMLStdlib,
} from "../src/factory.js";
import { formatSysmlSource } from "../src/formatter.js";
import {
  defAttrs,
  definitionStructuralQueries,
  evaluateResultExpression,
  satisfyRequirementQueries,
  stateQueries,
  usageAttrs,
  usageQueries,
} from "../src/queries.js";
import {
  checkImportResolution,
  checkPortConjugationMismatch,
  inferExpressionType,
  resolvePathInScope,
} from "../src/type-checker.js";
import { sysml2Writeback } from "../src/writeback.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.tables.bin");

async function buildTestEnv(source: string) {
  const { parser } = await createWasmParser(sysmlWasm);
  const workspaceIndex = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(workspaceIndex, parser);
  const uri = "file:///workspace/Track3Test.sysml";
  const tree = parser.parse(source);
  workspaceIndex.register(uri, () => (tree ? (tree.rootNode as any) : null));
  const index = await workspaceIndex.getIndexAsync();
  const queryEngine = createSysML2QueryEngine(index);
  const db = queryEngine.toQueryDB();
  return { parser, index, queryEngine, db, rootNode: tree?.rootNode ?? null, uri };
}

describe("Track 3 SysML v2 Hardening", () => {
  it("propagates defKind and usageKind through defAttrs, usageAttrs, and semantic queries", async () => {
    const partSym = defAttrs("part")({ declaredName: "Vehicle" });
    const attrSym = usageAttrs("attribute")({ declaredName: "mass" });
    assert.equal(partSym.attributes.defKind, "part");
    assert.equal(attrSym.attributes.usageKind, "attribute");

    const source = `
      package KindCheck {
        part def Vehicle {
          attribute mass : Real = 100.0;
        }
        calc def Sum {
          in a : Real;
          in b : Real;
          return : Real = a + b;
        }
      }
    `;
    const { db } = await buildTestEnv(source);
    const vehicle = db.byName("Vehicle").find((s) => s.ruleName === "PartDefinition");
    const mass = db.byName("mass").find((s) => s.ruleName === "AttributeUsage");
    const sum = db.byName("Sum").find((s) => s.ruleName === "CalculationDefinition");
    assert.ok(vehicle && mass && sum);
    assert.equal(definitionStructuralQueries.defKind(db, vehicle), "part");
    assert.equal(definitionStructuralQueries.defKind(db, sum), "calc");
    assert.equal(usageQueries.usageKind(db, mass), "attribute");
  });

  it("resolves ConjugatedPortTyping (~Port) in usageQueries, type-checker, and dimensions", async () => {
    const source = `
      package PortCheck {
        import ISQ::*;
        port def BaseFlowPort {
          in item fuel : Mass;
          attribute voltage : Real = 12.0;
        }
        port def PowerPort :> BaseFlowPort;

        part def Pump {
          port pIn : PowerPort;
          port pOut : ~PowerPort;
          attribute vCheck : Real = pOut.voltage;
          attribute mCheck : Mass = pOut.fuel;
        }

        part def System {
          part p1 : Pump;
          part p2 : Pump;
          port extIn : PowerPort;
          connect p1.pOut to p2.pIn;
          connect self.extIn to p1.pIn;
        }
      }
    `;
    const { db } = await buildTestEnv(source);
    const pump = db.byName("Pump").find((s) => s.ruleName === "PartDefinition")!;
    const pOut = db.childrenOf(pump.id).find((c) => c.name === "pOut")!;
    const pIn = db.childrenOf(pump.id).find((c) => c.name === "pIn")!;
    assert.ok(pOut && pIn);

    assert.equal(usageQueries.typeSpecifier(db, pOut), "PowerPort");
    assert.equal(usageQueries.isConjugated(db, pOut), true);
    assert.equal(usageQueries.isConjugated(db, pIn), false);
    const resolvedPortDef = usageQueries.resolvedType(db, pOut);
    assert.equal(resolvedPortDef?.name, "PowerPort");

    // resolvePathInScope + inferExpressionType through ~PowerPort
    const resolvedFuel = resolvePathInScope(db, pump.id, "pOut.fuel");
    assert.equal(resolvedFuel?.name, "fuel");

    const vCheck = db.childrenOf(pump.id).find((c) => c.name === "vCheck")!;
    const vCst = db.cstNode(vCheck.id) as any;
    const vExpr =
      vCst?.children?.find((c: any) => c.type === "FeatureValue")?.childForFieldName?.("ownedRelatedElement") ?? vCst;
    const vType = inferExpressionType(db, vExpr, pump.id);
    assert.equal(vType.error, undefined);
    assert.equal(vType.typeName, "Real");

    const mCheck = db.childrenOf(pump.id).find((c) => c.name === "mCheck")!;
    const mCst = db.cstNode(mCheck.id) as any;
    const mDim = inferExpressionDimension(db, mCst, pump.id);
    assert.equal(mDim.error, undefined);
    assert.ok(mDim.dimension && areDimensionsEqual(mDim.dimension, MASS));

    // S3008: peer p1.pOut (~PowerPort) -> p2.pIn (PowerPort) is valid;
    // delegation self.extIn (PowerPort) -> p1.pIn (PowerPort) is valid despite both having '.'!
    const sys = db.byName("System").find((s) => s.ruleName === "PartDefinition")!;
    const conns = db.childrenOf(sys.id).filter((c) => c.ruleName === "ConnectionUsage");
    assert.equal(conns.length, 2);
    for (const conn of conns) {
      assert.equal(checkPortConjugationMismatch(db, conn), null);
    }

    // S3008: bad peer connection on inherited directed port def MUST be caught
    const badSource = `
      package BadPortCheck {
        port def BaseDir { in attribute x : Real; }
        port def SubDir :> BaseDir;
        part def Node { port p : SubDir; }
        part def Net {
          part a : Node;
          part b : Node;
          connect a.p to b.p;
        }
      }
    `;
    const badEnv = await buildTestEnv(badSource);
    const net = badEnv.db.byName("Net").find((s) => s.ruleName === "PartDefinition")!;
    const badConn = badEnv.db.childrenOf(net.id).find((c) => c.ruleName === "ConnectionUsage")!;
    const s3008 = checkPortConjugationMismatch(badEnv.db, badConn);
    assert.ok(s3008, "Inherited directed port peer connection without conjugation should trigger S3008");
  });

  it("evaluates MeasurementExpression unit scaling and chained Relational/Equality comparisons", async () => {
    const source = `
      package UnitEval {
        calc def MassOk { 500 [g] <= 1 [kg] }
        calc def MassTooHeavy { 1500 [g] <= 1 [kg] }
        calc def LengthEq { 100 [cm] == 1 [m] }
        calc def SpeedEq { 10 [m/s] == 36 [km/h] }
        calc def ChainRelTrue { 1 < 2 < 3 }
        calc def ChainRelFalse { 1 < 3 < 2 }
        calc def ChainEqTrue { 2 == 2 == 2 }
        calc def ChainEqFalse { 2 == 2 == 3 }
        calc def ChainedUnitCompare { 1 [m] < 200 [cm] < 3 [m] }
      }
    `;
    const { db } = await buildTestEnv(source);
    const evalCalc = (name: string) => {
      const sym = db.byName(name).find((s) => s.ruleName === "CalculationDefinition")!;
      assert.ok(sym, `Missing calc ${name}`);
      return evaluateResultExpression(db, sym);
    };
    assert.equal(evalCalc("MassOk"), true);
    assert.equal(evalCalc("MassTooHeavy"), false);
    assert.equal(evalCalc("LengthEq"), true);
    assert.equal(evalCalc("SpeedEq"), true);
    assert.equal(evalCalc("ChainRelTrue"), true);
    assert.equal(evalCalc("ChainRelFalse"), false);
    assert.equal(evalCalc("ChainEqTrue"), true);
    assert.equal(evalCalc("ChainEqFalse"), false);
    assert.equal(evalCalc("ChainedUnitCompare"), true);

    // Chained dimensional mismatch on 3rd operand must be caught in dimensions.ts
    const badDimSource = `
      package DimChain {
        attribute ok : Boolean = 1 [m] < 200 [cm] < 3 [m];
        attribute badRel : Boolean = 1 [m] < 2 [m] < 3 [kg];
        attribute badEq : Boolean = 1 [m] == 2 [m] == 3 [kg];
      }
    `;
    const dimEnv = await buildTestEnv(badDimSource);
    const pkg = dimEnv.db.byName("DimChain")[0]!;
    const okAttr = dimEnv.db.childrenOf(pkg.id).find((c) => c.name === "ok")!;
    const badRelAttr = dimEnv.db.childrenOf(pkg.id).find((c) => c.name === "badRel")!;
    const badEqAttr = dimEnv.db.childrenOf(pkg.id).find((c) => c.name === "badEq")!;

    assert.equal(inferExpressionDimension(dimEnv.db, dimEnv.db.cstNode(okAttr.id) as any, pkg.id).error, undefined);
    assert.ok(inferExpressionDimension(dimEnv.db, dimEnv.db.cstNode(badRelAttr.id) as any, pkg.id).error);
    assert.ok(inferExpressionDimension(dimEnv.db, dimEnv.db.cstNode(badEqAttr.id) as any, pkg.id).error);
  });

  it("handles recursive wildcard imports (Pkg::**) without false-positive S2005", async () => {
    const source = `
      package UserLib {
        package Sub {
          attribute def CustomMass;
        }
      }
      package Consumer {
        import ISQ::*;
        import ISQ::**;
        import UserLib::**;
        import DoesNotExist::**;
      }
    `;
    const { db } = await buildTestEnv(source);
    const consumer = db.byName("Consumer")[0]!;
    const imports = db.childrenOf(consumer.id).filter((c) => c.kind === "Import");
    assert.equal(imports.length, 4);
    assert.equal(checkImportResolution(db, imports[0]!), null);
    assert.equal(checkImportResolution(db, imports[1]!), null);
    assert.equal(checkImportResolution(db, imports[2]!), null);
    const missingDiag = checkImportResolution(db, imports[3]!);
    assert.ok(missingDiag, "Missing recursive wildcard import should still emit S2005");
  });

  it("resolves stateQueries (entryAction, doAction, exitAction) and satisfyRequirementQueries", async () => {
    const source = `
      package BehaviorPkg {
        requirement def MassReq {
          attribute maxMass : Real = 100.0;
        }
        part def Vehicle {
          attribute mass : Real = 80.0;
        }
        part vehicle : Vehicle;
        satisfy MassReq by vehicle;

        state def Controller {
          entry init;
          do {
            action monitor;
          }
          exit shutdown;
        }
        state def MinimalState {
          entry boot;
        }
      }
    `;
    const { db } = await buildTestEnv(source);
    const controller = db.byName("Controller").find((s) => s.ruleName === "StateDefinition")!;
    const entryAct = stateQueries.entryAction(db, controller);
    const doAct = stateQueries.doAction(db, controller);
    const exitAct = stateQueries.exitAction(db, controller);
    assert.ok(entryAct);
    assert.equal(entryAct.name, "init");
    assert.ok(doAct);
    assert.equal(doAct.name, "monitor");
    assert.ok(exitAct);
    assert.equal(exitAct.name, "shutdown");

    const minimal = db.byName("MinimalState").find((s) => s.ruleName === "StateDefinition")!;
    assert.ok(stateQueries.entryAction(db, minimal));
    assert.equal(stateQueries.doAction(db, minimal), null);
    assert.equal(stateQueries.exitAction(db, minimal), null);

    const pkg = db.byName("BehaviorPkg")[0]!;
    const sat = db.childrenOf(pkg.id).find((c) => c.ruleName === "SatisfyRequirementUsage")!;
    assert.ok(sat);
    const satReq = satisfyRequirementQueries.satisfiedRequirement(db, sat);
    const satSubj = satisfyRequirementQueries.satisfyingSubject(db, sat);
    assert.equal(satReq?.name, "MassReq");
    assert.equal(satSubj?.name, "vehicle");
  });

  it("formats array indexing (v1[0]), compound units, and specialization operators cleanly", () => {
    const src = [
      "package FmtTest{",
      "part def Sub:>Base{",
      "attribute x:>>y;",
      "part a::>b;",
      "attribute arr = v1[0];",
      "attribute f:Real=10[kg*m/s^2];",
      "}",
      "}",
    ].join("\n");

    const formatted = formatSysmlSource(src, { tabSize: 2 });
    assert.ok(formatted.includes("part def Sub :> Base {"));
    assert.ok(formatted.includes("attribute x :>> y;"));
    assert.ok(formatted.includes("part a ::> b;"));
    assert.ok(formatted.includes("attribute arr = v1[0];"), `Expected v1[0] without space, got:\n${formatted}`);
    assert.ok(formatted.includes("attribute f : Real = 10 [kg*m/s^2];"), `Expected 10 [kg*m/s^2], got:\n${formatted}`);
  });

  it("supports multi-line attribute spans and scoped lexical fallback in writeback", async () => {
    const source = `package WritebackTest {
  part def FirstPart {
    attribute mass : Real = 10.0 [kg];
  }
  part def SecondPart {
    attribute mass : Real =
      20.0 +
      5.0 [kg];
  }
}`;
    const { db, queryEngine, rootNode } = await buildTestEnv(source);
    const secondPart = db.byName("SecondPart").find((s) => s.ruleName === "PartDefinition")!;
    const secondMass = db.childrenOf(secondPart.id).find((c) => c.name === "mass")!;

    // Force lexical fallback by clearing fieldRanges and start/end offsets on a synthetic entry copy
    const fallbackEntry = {
      ...secondMass,
      startOffset: 0,
      endOffset: 0,
      fieldRanges: undefined,
    };
    const edit = sysml2Writeback({
      entry: fallbackEntry as any,
      fullText: source,
      newValue: "42.0",
      rootCst: rootNode,
      queryEngine,
    });
    assert.ok(edit && !Array.isArray(edit));
    const updated = source.slice(0, edit.startOffset) + edit.newText + source.slice(edit.endOffset);
    assert.ok(updated.includes("attribute mass : Real = 10.0 [kg];"), "FirstPart mass must remain untouched");
    assert.ok(updated.includes("42.0 [kg];"), `SecondPart multi-line mass should be updated, got:\n${updated}`);
    assert.ok(!updated.includes("20.0"), "Old multi-line value must be completely replaced");
  });

  it("prints parseable calc def, named connection, constant attribute, and unquoted expressions", () => {
    const pkg = SysMLBuilder.package("PrinterHardening")
      .addCalcDef("DoubleIt", (c) => {
        c.addAttribute("x", "Real").returns("Real").expression("x * 2");
      })
      .addPartDef("Device", (p) => {
        p.addAttribute("pi", "Real", 3.14159, undefined, { isConstant: true })
          .addAttribute("sum", "Real", "a + b")
          .addAttribute("label", "String", "Sensor")
          .addPort("outP", "DataPort")
          .addPort("inP", "DataPort")
          .addConnection("outP", "inP", "link1");
      });

    const source = pkg.toSource({ indent: 2, includeHeaderComment: false });
    assert.ok(source.includes("return : Real = x * 2;"), `Expected valid calc return, got:\n${source}`);
    assert.ok(
      source.includes("constant attribute pi : Real = 3.14159;"),
      `Expected constant attribute, got:\n${source}`,
    );
    assert.ok(source.includes("attribute sum : Real = a + b;"), `Expected unquoted expression, got:\n${source}`);
    assert.ok(source.includes('attribute label : String = "Sensor";'), `Expected quoted String, got:\n${source}`);
    assert.ok(source.includes("connection link1 connect outP to inP;"), `Expected named connection, got:\n${source}`);

    const parser = getSysmlParser();
    assert.ok(parser, "WASM parser should load");
    const tree = parser.parse(source);
    const hasErr =
      typeof tree?.rootNode?.hasError === "function"
        ? tree.rootNode.hasError()
        : Boolean((tree?.rootNode as any)?.hasError);
    assert.equal(hasErr, false, `Printed source must parse without errors:\n${source}`);

    // Also verify calc_def without returnType prints parseable ResultExpressionMember
    const calcNoRet = SysMLPrinter.print(
      {
        kind: "calc_def",
        name: "AnonRet",
        params: [{ name: "x", type: "Real" }],
        calcExpr: "x + 1",
        members: [],
      },
      { includeHeaderComment: false },
    );
    const tree2 = parser.parse(calcNoRet);
    const hasErr2 =
      typeof tree2?.rootNode?.hasError === "function"
        ? tree2.rootNode.hasError()
        : Boolean((tree2?.rootNode as any)?.hasError);
    assert.equal(hasErr2, false, `calc_def without returnType must parse without errors:\n${calcNoRet}`);
  });
});
