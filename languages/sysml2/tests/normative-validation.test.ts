// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";
import { runNormativeValidationChecks } from "../src/sota-lints.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

async function loadModelDb(source: string) {
  const { parser } = await createWasmParser(sysmlWasm);
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser);
  const uri = "file:///workspace/NormativeTest.sysml";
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

describe("Normative OMG Static Validation Rules", () => {
  it("flags non-default feature value overriding (:>>) and multiplicity bound errors", async () => {
    const src = `
      package NormativeBoundsAndRedef {
        private import ScalarValues::*;
        part def Base {
          attribute fixedMass : Real = 100.0;
          attribute defMass : Real default = 50.0;
        }
        part bad : Base[1] {
          attribute :>> fixedMass = 200.0;
          attribute :>> defMass = 75.0;
        }
        part def Wheel;
        attribute spares = 2 - 3;
        part wheels : Wheel[5..2];
        part spare : Wheel[spares];
      }
    `;
    const db = await loadModelDb(src);
    const diags = runNormativeValidationChecks(db);
    const rules = diags.map((d) => d.rule);

    assert.ok(
      rules.includes("validate-feature-value-overriding"),
      `Expected feature overriding diag, got ${rules.join(",")}`,
    );
    assert.ok(
      diags.filter((d) => d.rule === "validate-multiplicity-bounds").length >= 2,
      "Expected both [5..2] and [spares] multiplicity violations",
    );
  });

  it("flags constructor argument type mismatch and body-context legality violations", async () => {
    const src = `
      package NormativeCtorAndBody {
        private import ScalarValues::*;
        part def Iso8601DateTime {
          attribute encoding : String;
        }
        attribute badCtor = new Iso8601DateTime(3);
        part def Vehicle {
          transition first parked then driving;
        }
        part def Gearbox {
          variant part manual;
        }
      }
    `;
    const db = await loadModelDb(src);
    const diags = runNormativeValidationChecks(db);
    const rules = diags.map((d) => d.rule);

    assert.ok(rules.includes("validate-constructor-arg-type"), `Expected constructor mismatch, got ${rules.join(",")}`);
    assert.ok(
      diags.filter((d) => d.rule === "validate-body-context-legality").length >= 2,
      `Expected body-context violations for transition and variant, got ${rules.join(",")}`,
    );
  });

  it("flags redefinition multiplicity widening (3020) and flow item type mismatches (3021)", async () => {
    const src = `
      package NormativeRedefMultAndFlow {
        private import ScalarValues::*;

        part def Wheel;
        part def Vehicle {
          part wheels : Wheel[1..4];
          part spare : Wheel[*];
        }
        part badCar : Vehicle {
          part :>> wheels : Wheel[0..6];
          part :>> spare : Wheel[0..2];
        }
        part goodCar : Vehicle {
          part :>> wheels : Wheel[2..3];
        }

        part def Source {
          out attribute numOut : Real;
        }
        part def Dest {
          in attribute numIn : Real;
        }
        part src : Source;
        part dst : Dest;
        flow of String from src.numOut to dst.numIn;
        flow of Real from src.numOut to dst.numIn;
      }
    `;
    const db = await loadModelDb(src);
    const diags = runNormativeValidationChecks(db);

    const redefDiags = diags.filter((d) => d.rule === "validate-redefinition-multiplicity-narrowing");
    assert.strictEqual(
      redefDiags.length,
      1,
      `Expected 1 redefinition multiplicity widening diag, got ${JSON.stringify(redefDiags)}`,
    );
    assert.strictEqual(redefDiags[0]!.code, 3020);

    const flowDiags = diags.filter((d) => d.rule === "validate-flow-item-type-conformance");
    assert.strictEqual(
      flowDiags.length,
      1,
      `Expected 1 flow item type mismatch diag, got ${JSON.stringify(flowDiags)}`,
    );
    assert.strictEqual(flowDiags[0]!.code, 3021);
  });

  it("flags incompatible specialization kinds (4030) and invalid conjugation targets (4031)", async () => {
    const src = `
      package NormativeSpecAndConj {
        port def PowerPort;
        part def Motor;
        part def BadMotor :> PowerPort;
        part def System {
          port pGood : ~PowerPort;
          port pBad : ~Motor;
        }
      }
    `;
    const db = await loadModelDb(src);
    const diags = runNormativeValidationChecks(db);

    const specDiags = diags.filter((d) => d.rule === "validate-specialization-kind-compatibility");
    assert.strictEqual(specDiags.length, 1, `Expected 1 specialization kind error, got ${JSON.stringify(specDiags)}`);
    assert.strictEqual(specDiags[0]!.code, 4030);

    const conjDiags = diags.filter((d) => d.rule === "validate-conjugation-target");
    assert.strictEqual(conjDiags.length, 1, `Expected 1 conjugation target error, got ${JSON.stringify(conjDiags)}`);
    assert.strictEqual(conjDiags[0]!.code, 4031);
  });

  it("flags cyclic subsetting and redefinition chains (4032)", async () => {
    const src = `
      package NormativeCyclicRedef {
        part def Wheel;
        part def Vehicle {
          part a : Wheel redefines b;
          part b : Wheel redefines a;
        }
      }
    `;
    const db = await loadModelDb(src);
    const diags = runNormativeValidationChecks(db);

    const cycleDiags = diags.filter((d) => d.rule === "validate-cyclic-subsetting-redefinition");
    assert.ok(cycleDiags.length >= 1, `Expected cyclic subsetting error, got ${JSON.stringify(cycleDiags)}`);
    assert.strictEqual(cycleDiags[0]!.code, 4032);
  });

  it("flags reassignment of readonly features (4033)", async () => {
    const src = `
      package NormativeReadonly {
        private import ScalarValues::*;
        part def Base {
          readonly attribute serialNum : Integer = 1001;
          attribute mutableVal : Integer default = 10;
        }
        part sub : Base {
          attribute :>> serialNum = 2002;
          attribute :>> mutableVal = 20;
        }
      }
    `;
    const db = await loadModelDb(src);
    const diags = runNormativeValidationChecks(db);

    const roDiags = diags.filter((d) => d.rule === "validate-readonly-reassignment");
    assert.strictEqual(roDiags.length, 1, `Expected 1 readonly reassignment error, got ${JSON.stringify(roDiags)}`);
    assert.strictEqual(roDiags[0]!.code, 4033);
  });
});
