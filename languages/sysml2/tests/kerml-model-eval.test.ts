// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { formatSysML2Value } from "../src/exact-value.js";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";
import { SysML2ModelEvaluator } from "../src/model-evaluator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

async function loadModelDb(source: string) {
  const { parser } = await createWasmParser(sysmlWasm);
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser);
  const uri = "file:///workspace/ModelEvalTest.sysml";
  ws.register(
    uri,
    () => {
      const tree = parser.parse(source);
      return tree ? (tree.rootNode as any) : null;
    },
    source,
  );
  const unified = await ws.getIndexAsync();
  const qe = createSysML2QueryEngine(unified, {
    getText: (s, e, entry) => (entry?.resourceId === uri ? source.slice(s, e) : null),
    getNode: () => null,
  });
  return qe.toQueryDB();
}

describe("Model-Level KerML / SysML v2 Evaluator", () => {
  it("evaluates featuring-context :>> rollups, exact-multiplicity wheel rollups, calc def, and lambdas", async () => {
    const src = `
      package Demo {
        part def Wheel {
          attribute mass = 24;
        }
        part def Vehicle {
          attribute baseMass = 1000.5;
          part wheels : Wheel[4];
          attribute totalMass = baseMass + sum(wheels.mass);
          attribute evens = (1..10)->select { in x; x % 2 == 0 };
          attribute doubled = (23, 24)->collect { in m; m * 2 };
          attribute allPositive = (1..5)->forAll { in x; x > 0 };
        }
        part car : Vehicle[1] {
          attribute :>> baseMass = 1200.0;
        }
        attribute carTotal = car.totalMass;
        attribute openCar : Vehicle;

        calc def Power {
          in torque;
          in rpm;
          torque * rpm / 9549.0
        }
        attribute peakPower = Power(rpm = 6000, torque = 250);
      }
    `;

    const db = await loadModelDb(src);
    const ev = new SysML2ModelEvaluator(db);

    const carTotalSym = ev.resolveQualified("Demo::carTotal")!;
    assert.ok(carTotalSym);
    const carTotal = ev.evaluateFeature(carTotalSym);
    assert.strictEqual(formatSysML2Value(carTotal), "1296");

    const vehTotalSym = ev.resolveQualified("Demo::Vehicle::totalMass")!;
    const vehTotal = ev.evaluateFeature(vehTotalSym);
    assert.strictEqual(formatSysML2Value(vehTotal), "1096.5");

    const evensSym = ev.resolveQualified("Demo::Vehicle::evens")!;
    assert.strictEqual(formatSysML2Value(ev.evaluateFeature(evensSym)), "(2, 4, 6, 8, 10)");

    const doubledSym = ev.resolveQualified("Demo::Vehicle::doubled")!;
    assert.strictEqual(formatSysML2Value(ev.evaluateFeature(doubledSym)), "(46, 48)");

    const allPosSym = ev.resolveQualified("Demo::Vehicle::allPositive")!;
    assert.strictEqual(formatSysML2Value(ev.evaluateFeature(allPosSym)), "true");

    const peakSym = ev.resolveQualified("Demo::peakPower")!;
    assert.strictEqual(formatSysML2Value(ev.evaluateFeature(peakSym)), "500000/3183");

    // Package-owned part without [1] yields implicit_open_multiplicity undecided
    const openRead = ev.evaluateExpression("openCar.baseMass");
    assert.strictEqual(openRead.kind, "undecided");
    if (openRead.kind === "undecided") {
      assert.strictEqual(openRead.reason, "implicit_open_multiplicity");
      assert.ok(openRead.message.includes("[1]"));
    }
  });

  it("evaluates bind connectors, new T(...) constructors, open-world istype, and metadata reflection", async () => {
    const src = `
      package KermlFeatures {
        part def Point {
          attribute x;
          attribute y = 10;
        }
        part def Linked {
          attribute a = 42;
          attribute b;
          bind b = a;
        }
        part linked : Linked[1];
        attribute boundVal = linked.b;
        attribute pt = new Point(x = 7);
        attribute ptX = pt.x;
        attribute ptY = pt.y;
        attribute isPt = pt istype Point;
      }
    `;

    const db = await loadModelDb(src);
    const ev = new SysML2ModelEvaluator(db);

    const boundVal = ev.evaluateFeature(ev.resolveQualified("KermlFeatures::boundVal")!);
    assert.strictEqual(formatSysML2Value(boundVal), "42");

    const ptX = ev.evaluateFeature(ev.resolveQualified("KermlFeatures::ptX")!);
    const ptY = ev.evaluateFeature(ev.resolveQualified("KermlFeatures::ptY")!);
    assert.strictEqual(formatSysML2Value(ptX), "7");
    assert.strictEqual(formatSysML2Value(ptY), "10");

    const isPt = ev.evaluateFeature(ev.resolveQualified("KermlFeatures::isPt")!);
    assert.strictEqual(formatSysML2Value(isPt), "true");

    // Metadata reflection on Linked
    const metaRefl = ev.evaluateExpression("Linked.metadata");
    assert.strictEqual(metaRefl.kind, "sequence");
    if (metaRefl.kind === "sequence") {
      assert.ok(metaRefl.items.length >= 1);
    }
  });

  it("uses effective :>> names in getQualifiedName, evaluates ownedFeature/all queries, and emits EvaluationReport", async () => {
    const src = `
      package QueryDemo {
        part def Wheel;
        part def Engine;
        part def Vehicle {
          attribute baseMass = 100;
          part frontWheel : Wheel[1];
          part rearWheel : Wheel[1];
          part motor : Engine[1];
        }
        part car : Vehicle[1] {
          attribute :>> baseMass = 250;
        }
        part def BrokenBase {
          attribute x = unknownBase;
        }
        part broken : BrokenBase[1];
      }
    `;
    const db = await loadModelDb(src);
    const ev = new SysML2ModelEvaluator(db);

    const allFeatures = ev.evaluateAllFeatures();
    assert.ok(allFeatures.some((f) => f.fqn === "QueryDemo::car::baseMass" && formatSysML2Value(f.value) === "250"));
    assert.ok(!allFeatures.some((f) => f.fqn.includes("AttributeUsage")));

    // ownedFeature(...) + select { in p; p istype ... }
    const wheelsRes = ev.evaluateExpression(
      "ownedFeature(QueryDemo::Vehicle)->select { in p; p istype QueryDemo::Wheel }",
    );
    assert.strictEqual(wheelsRes.kind, "sequence");
    if (wheelsRes.kind === "sequence") {
      assert.strictEqual(wheelsRes.items.length, 2);
    }

    const allWheels = ev.evaluateExpression("all(QueryDemo::Wheel)");
    assert.strictEqual(allWheels.kind, "sequence");
    if (allWheels.kind === "sequence") {
      assert.strictEqual(allWheels.items.length, 2);
    }

    // EvaluationReport captures dependency provenance and inherited default failures
    const okRep = ev.evaluateExpressionReport("car.baseMass");
    assert.strictEqual(formatSysML2Value(okRep.value), "250");
    assert.ok(okRep.dependencies.length >= 1);
    assert.strictEqual(okRep.intoCheckedResult().ok, true);

    const failRep = ev.evaluateExpressionReport("broken.x");
    assert.strictEqual(failRep.value.kind, "undecided");
    assert.strictEqual(failRep.hiddenDefaultFailures.length >= 1, true);
    assert.strictEqual(failRep.intoCheckedResult().ok, false);

    // excludes(...) intrinsic and redefines / textual-rep filtering in extractBodyResultExpressionText
    const exclRes = ev.evaluateExpression("excludes((1, 2, 3), 4)");
    assert.deepStrictEqual(exclRes, { kind: "boolean", value: true });

    const bindingDb = await loadModelDb(`
      package BindingConstraintBodyTest {
        private import ScalarValues::*;
        constraint def LimitCheck {
          attribute x : Real;
          x <= 10.0
        }
        part def Sys {
          constraint c1 : LimitCheck {
            redefines x = 5.0;
          }
          assert constraint oclCheck {
            rep inOCL language "ocl" /* self.x > 0.0 */
          }
        }
      }
    `);
    const bindingEv = new SysML2ModelEvaluator(bindingDb);
    const { extractBodyResultExpressionText } = await import("../src/model-evaluator.js");
    for (const sym of bindingDb.allEntries()) {
      if (sym.name === "c1" || sym.name === "oclCheck") {
        assert.strictEqual(extractBodyResultExpressionText(bindingDb, sym), null);
      }
    }
    assert.strictEqual(bindingEv.evaluateExpression("includes((10, 20), 20)").kind, "boolean");
  });

  it("evaluates block-body lambda local attribute declarations in forAll, select, collect, reject, exists, and reduce", async () => {
    const db = await loadModelDb(`
      package LambdaLocalsTest {
        private import ScalarValues::*;
        part def Dummy { attribute n : Natural = 1; }
      }
    `);
    const ev = new SysML2ModelEvaluator(db);

    const forAllRes = ev.evaluateExpression(
      "(1..3)->forAll { in i : Natural; private attribute doubled = i * 2; doubled >= 2 }",
    );
    assert.deepStrictEqual(forAllRes, { kind: "boolean", value: true });

    const selectSizeRes = ev.evaluateExpression(
      "(1..4)->select { in x : Natural; private attribute sq = x * x; sq > 4 }->size()",
    );
    assert.deepStrictEqual(selectSizeRes, { kind: "integer", value: 2n });

    const collectRes = ev.evaluateExpression(
      "(1..3)->collect { in x : Natural; attribute a = x + 1; private attribute b : Natural = a * 2; b }",
    );
    assert.deepStrictEqual(collectRes, {
      kind: "sequence",
      items: [
        { kind: "integer", value: 4n },
        { kind: "integer", value: 6n },
        { kind: "integer", value: 8n },
      ],
    });

    const rejectRes = ev.evaluateExpression(
      "(1..4)->reject { in x; protected attribute 'sq val' : Integer = x * x; 'sq val' <= 4 }->size()",
    );
    assert.deepStrictEqual(rejectRes, { kind: "integer", value: 2n });

    const existsRes = ev.evaluateExpression(
      "(1..3)->exists { in i; public attribute shifted = i + 10; shifted == 12 }",
    );
    assert.deepStrictEqual(existsRes, { kind: "boolean", value: true });

    const reduceRes = ev.evaluateExpression("(1..4)->reduce { in acc; in x; attribute stepSum = acc + x; stepSum }");
    assert.deepStrictEqual(reduceRes, { kind: "integer", value: 10n });
  });

  it("evaluates TimeOf, DurationOf, and exact/approx vector geometry intrinsics (dot, cross, norm)", async () => {
    const src = `
      package GeometryAndTimeDemo {
        private import ScalarValues::*;
        metadata def Time {
          attribute start : Real;
          attribute duration : Real;
        }
        action def Maintenance {
          attribute startTime = 10;
          attribute endTime = 25;
        }
        action maintenance : Maintenance[1];
        action explicitDur {
          attribute startTime = 5;
          attribute duration = 12;
        }
        action metaAnnotated {
          @Time {
            start = 100;
            duration = 30;
          }
        }
        action unboundTask;

        attribute maintStart = TimeOf(maintenance);
        attribute maintDur = DurationOf(maintenance);
        attribute expDur = DurationOf(explicitDur);
        attribute metaStart = TimeOf(metaAnnotated);
        attribute metaDur = DurationOf(metaAnnotated);

        attribute dotVal = dot((1, 2, 3), (4, 5, 6));
        attribute crossVal = cross((1, 0, 0), (0, 1, 0));
        attribute normExact = norm((3, 4));
        attribute normRat = norm((3.0 / 2.0, 2.0));
        attribute normApprox = norm((1, 1));
      }
    `;
    const db = await loadModelDb(src);
    const ev = new SysML2ModelEvaluator(db);

    assert.strictEqual(
      formatSysML2Value(ev.evaluateFeature(ev.resolveQualified("GeometryAndTimeDemo::maintStart")!)),
      "10",
    );
    assert.strictEqual(
      formatSysML2Value(ev.evaluateFeature(ev.resolveQualified("GeometryAndTimeDemo::maintDur")!)),
      "15",
    );
    assert.strictEqual(
      formatSysML2Value(ev.evaluateFeature(ev.resolveQualified("GeometryAndTimeDemo::expDur")!)),
      "12",
    );
    assert.strictEqual(
      formatSysML2Value(ev.evaluateFeature(ev.resolveQualified("GeometryAndTimeDemo::metaStart")!)),
      "100",
    );
    assert.strictEqual(
      formatSysML2Value(ev.evaluateFeature(ev.resolveQualified("GeometryAndTimeDemo::metaDur")!)),
      "30",
    );

    const unboundTime = ev.evaluateExpression("TimeOf(unboundTask)", ev.resolveQualified("GeometryAndTimeDemo")!);
    assert.strictEqual(unboundTime.kind, "undecided");
    if (unboundTime.kind === "undecided") {
      assert.strictEqual(unboundTime.reason, "unbound_feature");
    }

    const dotVal = ev.evaluateFeature(ev.resolveQualified("GeometryAndTimeDemo::dotVal")!);
    assert.deepStrictEqual(dotVal, { kind: "integer", value: 32n });

    const crossVal = ev.evaluateFeature(ev.resolveQualified("GeometryAndTimeDemo::crossVal")!);
    assert.strictEqual(formatSysML2Value(crossVal), "(0, 0, 1)");

    const normExact = ev.evaluateFeature(ev.resolveQualified("GeometryAndTimeDemo::normExact")!);
    assert.deepStrictEqual(normExact, { kind: "integer", value: 5n });

    const normRat = ev.evaluateFeature(ev.resolveQualified("GeometryAndTimeDemo::normRat")!);
    assert.strictEqual(normRat.kind, "rational");
    if (normRat.kind === "rational") {
      assert.strictEqual(normRat.value.num, 5n);
      assert.strictEqual(normRat.value.den, 2n);
    }
    assert.strictEqual(formatSysML2Value(normRat), "2.5");

    const normApprox = ev.evaluateFeature(ev.resolveQualified("GeometryAndTimeDemo::normApprox")!);
    assert.strictEqual(normApprox.kind, "approx");
    if (normApprox.kind === "approx") {
      assert.ok(Math.abs(normApprox.value - Math.SQRT2) < 1e-12);
    }

    // Mismatched vector lengths stay conservatively undecided
    const badDot = ev.evaluateExpression("dot((1, 2), (1, 2, 3))");
    assert.strictEqual(badDot.kind, "undecided");

    // Unit-scaled quantity dot product
    const qtyDot = ev.evaluateExpression("dot((1 [m], 200 [cm]), (3 [N], 4 [N]))");
    assert.strictEqual(qtyDot.kind, "quantity");
    if (qtyDot.kind === "quantity") {
      assert.strictEqual(formatSysML2Value(qtyDot), "11 [m^2*kg*s^-2]");
    }
  });
});
