// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  compileWcojMatcher,
  invertExpression,
  planWcojPattern,
  runCPA,
  tggCompute,
  tggDefaultVal,
  tggEq,
  tggForEach,
  tggFormatUri,
  tggInvertible,
  tggMapList,
  tggPath,
  tggReconcilePhysics,
  tggRule,
  tggTypeMap,
  verifyRuleLosslessness,
} from "@modelscript/dsl";
import { compileTGGRules } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import assert from "node:assert";
import { describe, it } from "node:test";

const expect = (val: any) => ({
  toBe: (expected: any) => assert.strictEqual(val, expected),
  toEqual: (expected: any) => assert.deepStrictEqual(val, expected),
  toBeDefined: () => assert.notStrictEqual(val, undefined),
  toContain: (str: string) => assert.ok(String(val).includes(str)),
  notToContain: (str: string) => assert.ok(!String(val).includes(str)),
  toBeGreaterThanOrEqual: (min: number) => assert.ok(Number(val) >= min),
});

describe("AOT TGG Compiler", () => {
  it("should compile declarative TGG rules into AssemblyScript dispatch tables", () => {
    const rules = [
      tggRule({
        name: "PartDefToModelicaModel",
        source: ($, v) =>
          $.PartDefinition({
            declaredName: v("className"),
            isAbstract: v("abstractFlag"),
          }),
        target: ($, v) =>
          $.ClassDefinition({
            name: v("className"),
            classKind: v("modelKind"),
            isPartial: v("abstractFlag"),
          }),
        where: (v) => [
          tggEq(v("className"), v("className")),
          tggEq(v("abstractFlag"), v("isPartial")),
          tggDefaultVal(v("modelKind"), "block"),
        ],
      }),
      tggRule({
        name: "AttributeToParameter",
        source: ($, v) =>
          $.AttributeUsage({
            name: v("attrName"),
            typeSpecifier: v("attrType"),
            defaultValue: v("valExpr"),
          }),
        target: ($, v) =>
          $.ComponentDeclaration({
            name: v("attrName"),
            typeSpecifier: v("mappedType"),
            variability: "parameter",
            binding: v("valExpr"),
          }),
        where: (v) => [tggTypeMap(v("attrType"), v("mappedType"), "modelica")],
      }),
    ];

    const result = compileTGGRules(rules);

    expect(result.ruleCount).toBe(2);
    expect(result.ruleNames).toEqual(["PartDefToModelicaModel", "AttributeToParameter"]);

    // Verify generated functions
    expect(result.sourceCode).toContain("export function tgg_forward_PartDefToModelicaModel");
    expect(result.sourceCode).toContain("export function tgg_backward_PartDefToModelicaModel");
    expect(result.sourceCode).toContain("export function tgg_propagate_PartDefToModelicaModel");

    expect(result.sourceCode).toContain("export function tgg_forward_AttributeToParameter");
    expect(result.sourceCode).toContain("export function tgg_backward_AttributeToParameter");

    // Verify dispatch tables
    expect(result.sourceCode).toContain("export function tgg_forward_dispatch");
    expect(result.sourceCode).toContain("export function tgg_backward_dispatch");
    expect(result.sourceCode).toContain("export function tgg_propagate_all_stale");

    // Verify correspondence index integration
    expect(result.sourceCode).toContain(
      "corr.addLink(sourceNodeId, targetNodeId, 0, CORR_FLAG_SYNCED, 0, parentSlot);",
    );
    expect(result.sourceCode).toContain("corr.clearStale(slot);");
    expect(result.sourceCode).toContain("corr.findBySource(sourceNodeId);");
  });

  it("should compile formatUri, mapList, compute, path, forEach, invertible, and real conflict reconciliation", () => {
    const rules = [
      tggRule({
        name: "ComplexConstraintRule",
        source: ($, v) =>
          $.PartDefinition({
            id: v("srcId"),
            items: v("srcItems"),
            rawMass: v("mass_kg"),
            subParts: v("parts"),
            nestedVal: v("srcPathRoot"),
          }),
        target: ($, v) =>
          $.ClassDefinition({
            uri: v("tgtUri"),
            elements: v("tgtItems"),
            computedVal: v("derivedVal"),
            scaledMass: v("mass_g"),
            resolvedRef: v("tgtRef"),
          }),
        where: (v) => [
          tggFormatUri(v("srcId"), "http://example.org/ont#", v("tgtUri")),
          tggMapList(v("srcItems"), v("tgtItems"), (item) => item),
          tggCompute(v("derivedVal"), "computeComplexity", v("srcId")),
          tggPath(v("srcPathRoot"), "port.connector.type", v("tgtRef")),
          tggForEach(v("parts"), v("item"), [tggEq(v("srcId"), v("tgtUri"))]),
          tggInvertible("mass_g = mass_kg * 1000.0 + 0.0"),
          tggReconcilePhysics(v("mass_kg"), v("mass_g"), { min: 0.0, max: 10000.0, tolerance: 1e-3 }),
        ],
      }),
    ];

    const result = compileTGGRules(rules);
    const code = result.sourceCode;

    // formatUri bijective hash XOR + transfer
    expect(code).toContain('// Format URI: __var_tgtUri = "http://example.org/ont#" + __var_srcId');
    expect(code).toContain(
      '// Reverse Format URI: strip prefix "http://example.org/ont#" from __var_tgtUri -> __var_srcId',
    );

    // mapList child list mapping + appendChild
    expect(code).toContain("graph.model.appendChild(targetNodeId, __mapped_fwd_");
    expect(code).toContain("graph.model.appendChild(sourceNodeId, __mapped_bwd_");

    // compute query invocation
    expect(code).toContain("graph.model.compute(sourceNodeId,");

    // path multi-hop traversal
    expect(code).toContain("graph.model.resolveHash(__pathCurr_fwd_");

    // forEach loop and inner constraint emission
    expect(code).toContain("while (__child_");

    // invertible forward and auto-inverted backward numeric transform
    expect(code).toContain("* 1000");
    expect(code).toContain("/ 1000");

    // Conflict reconciliation reads real f64 properties and writes back reconciled values (no hardcoded 0.0, 0.0)
    expect(code).toContain("tgg_reconcile_physics_simplex(slot, __srcVal, __tgtVal,");
    expect(code).notToContain("0.0, 0.0, corr");
    expect(code).toContain("let __srcVal = graph.model.getProperty<f64>(sourceNodeId,");
    expect(code).toContain("let __tgtVal = graph.model.getProperty<f64>(targetNodeId,");

    // Stale attribute propagation in tgg_propagate_ComplexConstraintRule
    expect(code).toContain("__invSrc_prop_0_5");
    expect(code).toContain("__uriVal_prop_0_0");
  });

  it("should resolve distinct bound variables in multi-variable invertible expressions and initialize WCOJ iterators", () => {
    const rules = [
      tggRule({
        name: "ForceLawRule",
        source: ($, v) =>
          $.MechanicalBody({
            mass: v("m"),
            accel: v("a"),
          }),
        target: ($, v) =>
          $.ForceLoad({
            force: v("f"),
          }),
        where: () => [tggInvertible("f = m * a", "m = f / a")],
      }),
    ];

    const compiled = compileTGGRules(rules);
    // 'm' resolves to the primary local variable and 'a' resolves to a separate property load on sourceNodeId
    expect(compiled.sourceCode).toContain("__invSrc_fwd_0_0 * graph.model.getProperty<f64>(sourceNodeId,");

    // WCOJ matcher initializes LeapfrogIterators from DPO edges before intersection
    const plan = planWcojPattern({
      name: "TriangleJoin",
      variables: ["u", "v", "w"],
      edges: [
        { fromVar: "u", toVar: "v", edgeType: "Connect" },
        { fromVar: "v", toVar: "w", edgeType: "Connect" },
        { fromVar: "w", toVar: "u", edgeType: "Connect" },
      ],
    });
    const wcojCode = compileWcojMatcher(plan);
    expect(wcojCode).toContain("leapfrog_init_from_dpo_edges(iter1Ptr, graphPtr,");
    expect(wcojCode).toContain("leapfrog_init_from_dpo_edges(iter2Ptr, graphPtr,");
    expect(wcojCode).toContain("leapfrog_init_from_dpo_edges(iter3Ptr, graphPtr,");
    expect(wcojCode).toContain("leapfrog_intersect_3(iter1Ptr, iter2Ptr, iter3Ptr, resultZSetPtr)");
  });

  it("inverts commutative 2-step affine expressions and detects shared-vertex CPA cycles without cross-language false positives", () => {
    const inv1 = invertExpression("f = 1.8 * c + 32");
    expect(inv1.isInvertible).toBe(true);
    expect(inv1.sourceVar).toBe("c");
    expect(inv1.targetVar).toBe("f");
    expect(inv1.invertedExpr).toBe("(f - 32) / 1.8");

    const inv2 = invertExpression("y = 100 - 2.5 * x");
    expect(inv2.isInvertible).toBe(true);
    expect(inv2.sourceVar).toBe("x");
    expect(inv2.invertedExpr).toBe("(100 - y) / 2.5");

    const inv3 = invertExpression("y = 10 + x * 4");
    expect(inv3.isInvertible).toBe(true);
    expect(inv3.sourceVar).toBe("x");
    expect(inv3.invertedExpr).toBe("(y - 10) / 4");

    // Cross-language rules sharing a generic node type name ("Component") in incompatible language directions should NOT trigger a false cycle
    const noCycleReport = runCPA([
      {
        name: "SysmlToSspComponent",
        sourceLang: "sysml2",
        targetLang: "ssp",
        source: ($) => $.PartUsage({ name: "x" }),
        target: ($) => $.Component({ name: "x" }),
      },
      {
        name: "StepToSysmlComponent",
        sourceLang: "step",
        targetLang: "sysml2",
        source: ($) => $.Component({ name: "x" }),
        target: ($) => $.PartUsage({ name: "x" }),
      },
    ]);
    expect(noCycleReport.cycles.length).toBe(0);

    // Two distinct cycles sharing a common vertex A (A -> B -> A and A -> C -> A) should both be detected
    const multiCycleReport = runCPA([
      {
        name: "R_AB",
        source: ($) => $.NodeA({ name: "x" }),
        target: ($) => $.NodeB({ name: "x" }),
      },
      {
        name: "R_BA",
        source: ($) => $.NodeB({ name: "x" }),
        target: ($) => $.NodeA({ name: "x" }),
      },
      {
        name: "R_AC",
        source: ($) => $.NodeA({ name: "x" }),
        target: ($) => $.NodeC({ name: "x" }),
      },
      {
        name: "R_CA",
        source: ($) => $.NodeC({ name: "x" }),
        target: ($) => $.NodeA({ name: "x" }),
      },
    ]);
    expect(multiCycleReport.cycles.length).toBeGreaterThanOrEqual(2);

    // Losslessness verifier should recognize renamed pattern variables (mass: v("m"), accel: v("a"))
    // in multi-variable invertible constraints ("F = m * a")
    const losslessReport = verifyRuleLosslessness(
      tggRule({
        name: "NewtonForceRule",
        source: ($, v) => $.RigidBody({ mass: v("m"), accel: v("a") }),
        target: ($, v) => $.ForceLoad({ force: v("F") }),
        where: () => [tggInvertible("F = m * a")],
      }),
    );
    expect(losslessReport.status).toBe("PROVEN_LOSSLESS");
    expect(losslessReport.leakedAttributes.length).toBe(0);
  });

  it("should resolve syntaxTypes from grammar.symToInt, emit ArenaStringPool URI ops, and invert general affine units", () => {
    const rules = [
      tggRule({
        name: "SyntaxTypedUriRule",
        source: ($, v) => $.PartDefinition({ id: v("srcId"), tempF: v("tf") }),
        target: ($, v) => $.ClassDefinition({ iri: v("tgtIri"), tempC: v("tc") }),
        where: (v) => [tggFormatUri(v("srcId"), "urn:ms:", v("tgtIri")), tggInvertible("tc = (tf - 32) / 1.8")],
      }),
    ];

    const compiled = compileTGGRules(rules, {
      syntaxTypes: {
        PartDefinition: 42,
        ClassDefinition: 77,
      },
    });

    expect(compiled.sourceCode).toContain("case 42:");
    expect(compiled.sourceCode).toContain("case 77:");
    expect(compiled.sourceCode).toContain("stringPool_concatRawIds(arena.stringPoolPtr,");
    expect(compiled.sourceCode).toContain("stringPool_stripPrefixId(arena.stringPoolPtr,");

    const invUnit = invertExpression("(tf - 32) / 1.8", "tc");
    expect(invUnit.isInvertible).toBe(true);
    expect(invUnit.kind).toBe("unit");
    expect(invUnit.invertedExpr).toBe("tc * 1.8 + 32");

    const invShift = invertExpression("p + 101325", "pAbs");
    expect(invShift.isInvertible).toBe(true);
    expect(invShift.kind).toBe("affine");
    expect(invShift.invertedExpr).toBe("pAbs - 101325");
  });

  it("checks schemaRegistry attributes in verifySuiteLosslessness", async () => {
    const { verifySuiteLosslessness } = await import("@modelscript/dsl/codegen/rewriting/compile_tgg.js");
    const rule = tggRule({
      name: "BlockToClass",
      source: ($, v) => $.Block({ name: v("n") }),
      target: ($, v) => $.Class({ name: v("n") }),
    });
    const clean = verifySuiteLosslessness([rule], { Block: ["name"] });
    expect(clean.isFullyLossless).toBe(true);
    expect(clean.leakedRuleCount).toBe(0);

    const leaked = verifySuiteLosslessness([rule], { Block: ["name", "documentation"] });
    expect(leaked.isFullyLossless).toBe(false);
    expect(leaked.leakedRuleCount).toBe(1);
    expect(leaked.reports[0]?.leakedAttributes.includes("documentation")).toBe(true);
  });

  it("emits f64 property accessors with !isNaN checks, runtime context parent guards, and bidirectional propagate", () => {
    const rule = tggRule({
      name: "ThermalSensorRule",
      sourceLang: "sysml2",
      targetLang: "modelica",
      context: {
        source: ($) => $.PartDefinition({}),
        target: ($) => $.ClassDefinition({}),
      },
      source: ($, v) => $.AttributeUsage({ name: v("n"), temp: v("t"), offset: 0 }),
      target: ($, v) => $.ComponentDeclaration({ name: v("n"), temp: v("tOut"), offset: 0 }),
      where: (v) => [tggCompute(v("t"), "t * 1.0"), tggEq(v("t"), v("tOut"))],
    });

    const compiled = compileTGGRules([rule]);
    // Numeric properties ('temp', 'offset') use f64 accessors with !isNaN guards (preserving 0.0)
    expect(compiled.sourceCode).toContain("getProperty<f64>(sourceNodeId,");
    expect(compiled.sourceCode).toContain("setProperty<f64>(targetNodeId,");
    expect(compiled.sourceCode).toContain("!isNaN(");
    // String/ID properties ('name') remain u32
    expect(compiled.sourceCode).toContain("getProperty<u32>(sourceNodeId,");

    // Context parent-type guards emitted in forward & backward
    expect(compiled.sourceCode).toContain("let __ctxSrcNode = corr.getSource(parentSlot);");
    expect(compiled.sourceCode).toContain("let __ctxTgtNode = corr.getTarget(parentSlot);");

    // Bidirectional propagate support with backwards-compatible default direction: u32 = 0
    expect(compiled.sourceCode).toContain("direction: u32 = 0");
    expect(compiled.sourceCode).toContain("if (direction == 1)");
    expect(compiled.sourceCode).toContain("tgg_propagate_all_stale(");
  });
});
