// SPDX-License-Identifier: AGPL-3.0-or-later

import { SmtWitnessRefiner } from "@modelscript/formal";
import { ProofManifestGenerator } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  buildMisraComplianceReport,
  lookupMisraRule,
  MISRA_RULE_CATALOG,
  parseMisraDeviations,
  toMisraSarif,
  verifyMisraCertificate,
  type MisraInputDiagnostic,
} from "../src/formal/misra-compliance.js";
import { verifyCRoutine, verifyCRoutineCFG } from "../src/formal/verifier.js";
import { lintCSource } from "../src/lints/rules.js";
import { validateC } from "../src/lsp.js";

describe("@modelscript/c MISRA Compliance Matrix, Deviations & Polyspace Certificates", () => {
  test("MISRA_RULE_CATALOG maps all C_VERIFY_*, M8401-M8410, MISRA_*, and HDL_* codes", () => {
    const cVerifyCodes = [
      "C_VERIFY_DIV_BY_ZERO",
      "C_VERIFY_NULL_DEREF",
      "C_VERIFY_UNINIT_PTR_DEREF",
      "C_VERIFY_USE_AFTER_FREE",
      "C_VERIFY_DOUBLE_FREE",
      "C_VERIFY_STACK_ESCAPE",
      "C_VERIFY_ARRAY_OUT_OF_BOUNDS",
      "C_VERIFY_PTR_OOB",
      "C_VERIFY_INT_OVERFLOW",
      "C_VERIFY_SHIFT_UB",
      "C_VERIFY_MATH_DOMAIN",
    ] as const;

    for (const code of cVerifyCodes) {
      const entry = MISRA_RULE_CATALOG[code];
      assert.ok(entry, `Missing catalog entry for ${code}`);
      assert.match(entry.ruleId, /^MISRA-/);
      assert.ok(entry.amendment === "MISRA C:2012" || entry.amendment === "MISRA C:2023");
      assert.ok(entry.category === "Mandatory" || entry.category === "Required" || entry.category === "Advisory");
      assert.ok(entry.decidability === "Decidable" || entry.decidability === "Undecidable");
      assert.ok(entry.title.length > 0);
    }

    for (let n = 8401; n <= 8410; n++) {
      const key = `M${n}`;
      const entry = MISRA_RULE_CATALOG[key];
      assert.ok(entry, `Missing catalog entry for ${key}`);
      assert.equal(lookupMisraRule(n).ruleId, entry.ruleId, `Numeric code ${n} should normalize to ${key}`);
    }

    assert.equal(MISRA_RULE_CATALOG["M8401"]?.category, "Mandatory");
    assert.equal(MISRA_RULE_CATALOG["M8409"]?.category, "Mandatory");
    assert.equal(MISRA_RULE_CATALOG["M8405"]?.category, "Advisory");
    assert.equal(MISRA_RULE_CATALOG["M8410"]?.category, "Required");

    assert.equal(MISRA_RULE_CATALOG["MISRA_22_2"]?.category, "Mandatory");
    assert.equal(MISRA_RULE_CATALOG["MISRA_21_17"]?.amendment, "MISRA C:2023");
    assert.equal(MISRA_RULE_CATALOG["MISRA_21_17"]?.category, "Mandatory");
    assert.equal(MISRA_RULE_CATALOG["MISRA_17_2"]?.ruleId, "MISRA-17.2");
    assert.equal(MISRA_RULE_CATALOG["MISRA_1_3"]?.ruleId, "MISRA-1.3");
    assert.equal(lookupMisraRule("MISRA_16_4").ruleId, "MISRA-16.4");

    assert.equal(MISRA_RULE_CATALOG["HDL_X_PROPAGATION"]?.ruleId, "MISRA-9.1");
    assert.equal(MISRA_RULE_CATALOG["HDL_INFERRED_LATCH"]?.ruleId, "MISRA-15.7");
    assert.equal(MISRA_RULE_CATALOG["HDL_BITWIDTH_TRUNCATION"]?.ruleId, "MISRA-10.3");
    assert.equal(MISRA_RULE_CATALOG["HDL_SHIFT_UB"]?.ruleId, "MISRA-12.2");
  });

  test("parseMisraDeviations parses block and line directives with same-line and next-line scope", () => {
    const src = [
      "int f(int cond) {",
      "  int a = 3.14; /* modelscript-deviate MISRA-10.3: fixed-point Q16 scaling */",
      "  /* modelscript-deviate MISRA-13.4: intentional status latch */",
      "  if (cond = 1) { return a; }",
      "  // modelscript-deviate MISRA-18.1: ring buffer wraparound",
      "  int b = 1; // modelscript-deviate MISRA-2.2: debug shadow copy",
      '  const char *s = "/* modelscript-deviate MISRA-22.2: ignored inside string */";',
      "  return b;",
      "}",
    ].join("\n");

    const deviations = parseMisraDeviations(src);
    assert.equal(deviations.length, 4);

    assert.equal(deviations[0]?.ruleId, "MISRA-10.3");
    assert.equal(deviations[0]?.scope, "same-line");
    assert.equal(deviations[0]?.targetLine, 2);
    assert.equal(deviations[0]?.commentStyle, "block");
    assert.equal(deviations[0]?.justification, "fixed-point Q16 scaling");

    assert.equal(deviations[1]?.ruleId, "MISRA-13.4");
    assert.equal(deviations[1]?.scope, "next-line");
    assert.equal(deviations[1]?.commentLine, 3);
    assert.equal(deviations[1]?.targetLine, 4);

    assert.equal(deviations[2]?.ruleId, "MISRA-18.1");
    assert.equal(deviations[2]?.scope, "next-line");
    assert.equal(deviations[2]?.commentStyle, "line");
    assert.equal(deviations[2]?.targetLine, 6);

    assert.equal(deviations[3]?.ruleId, "MISRA-2.2");
    assert.equal(deviations[3]?.scope, "same-line");
    assert.equal(deviations[3]?.targetLine, 6);
  });

  test("approved deviation on Required and Advisory rules suppresses failures and records audit log", () => {
    const src = [
      "int compute(int flag) {",
      "  int q = 3.5; /* modelscript-deviate MISRA-10.3: intentional quantization */",
      "  // modelscript-deviate MISRA-13.4: intentional inline status assignment",
      "  if (flag = 1) {",
      "    return q;",
      "  }",
      "  return 0;",
      "}",
    ].join("\n");

    const lintDiags = lintCSource(src);
    assert.equal(lintDiags.length, 2, `Expected M8410 and M8405, got ${JSON.stringify(lintDiags)}`);

    const report = buildMisraComplianceReport(src, lintDiags, { fileUri: "controller.c" });

    assert.equal(report.isCompliant, true);
    assert.equal(report.activeFindings.length, 0);
    assert.equal(report.rejectedDeviations.length, 0);
    assert.equal(report.suppressedFindings.length, 2);
    assert.equal(report.approvedDeviations.length, 2);
    assert.equal(report.tallies.deviated, 2);
    assert.equal(report.tallies.red, 0);
    assert.equal(report.tallies.orange, 0);

    const reqAudit = report.approvedDeviations.find((d) => d.misra.ruleId === "MISRA-10.3");
    assert.ok(reqAudit);
    assert.equal(reqAudit.misra.category, "Required");
    assert.equal(reqAudit.suppressedDiagnostics.length, 1);
    assert.equal(reqAudit.suppressedDiagnostics[0]?.code, "M8410");

    const advAudit = report.approvedDeviations.find((d) => d.misra.ruleId === "MISRA-13.4");
    assert.ok(advAudit);
    assert.equal(advAudit.misra.category, "Advisory");
    assert.equal(advAudit.suppressedDiagnostics.length, 1);
    assert.equal(advAudit.suppressedDiagnostics[0]?.code, "M8405");
  });

  test("deviation attempt on Mandatory rules (MISRA-22.2, MISRA-21.17, MISRA-9.1, MISRA-17.4) is rejected", () => {
    const src = [
      "int bad_fn() {",
      "  int *p = malloc(4);",
      "  free(p);",
      "  /* modelscript-deviate MISRA-22.2: attempting to waive double free */",
      "  free(p);",
      "  // modelscript-deviate MISRA-21.17: attempting to waive strcpy bounds",
      "  int x;",
      "  /* modelscript-deviate MISRA-9.1: attempting to waive uninitialized read */",
      "  int y = x + 1;",
      "}",
    ].join("\n");

    const verifyRes = verifyCRoutine(src);
    const extraDiags: MisraInputDiagnostic[] = [
      ...verifyRes.diagnostics,
      {
        code: "MISRA_21_17",
        severity: "error",
        message: "Buffer overflow in string operation.",
        line: 7,
        col: 3,
      },
      ...lintCSource(src),
    ];

    const report = buildMisraComplianceReport(src, extraDiags, { fileUri: "unsafe.c" });

    assert.equal(report.isCompliant, false);
    assert.equal(report.approvedDeviations.length, 0);
    assert.equal(report.suppressedFindings.length, 0);
    assert.equal(report.rejectedDeviations.length, 3);

    const rejectedRules = report.rejectedDeviations.map((r) => r.misra.ruleId);
    assert.ok(rejectedRules.includes("MISRA-22.2"));
    assert.ok(rejectedRules.includes("MISRA-21.17"));
    assert.ok(rejectedRules.includes("MISRA-9.1"));

    for (const rej of report.rejectedDeviations) {
      assert.equal(rej.code, "MISRA_MANDATORY_DEVIATION_FORBIDDEN");
    }

    const forbiddenFindings = report.activeFindings.filter((f) => f.code === "MISRA_MANDATORY_DEVIATION_FORBIDDEN");
    assert.equal(forbiddenFindings.length, 3);
    for (const f of forbiddenFindings) {
      assert.equal(f.color, "red");
    }

    // Underlying Mandatory violations must remain active (never suppressed)
    assert.ok(report.activeFindings.some((f) => f.code === "C_VERIFY_DOUBLE_FREE" || f.code === "MISRA_21_17"));
    assert.ok(report.activeFindings.some((f) => f.code === "M8409"));
  });

  test("Polyspace Green/Red/Orange/Gray tallies, SARIF 2.1.0 output, and tamper-evident proof manifest", () => {
    const safeSrc = `
int safe_scale(int x, int d) {
  return x / d;
}
`;
    const unsatRefiner = new SmtWitnessRefiner((check) => {
      if (check.category !== "division_by_zero") return null;
      return {
        errorConstraints: [
          {
            expr: {
              kind: "add",
              left: { kind: "sqr", child: { kind: "var", name: "d" } },
              right: { kind: "const", value: 1 },
            },
            rel: "==",
            rhs: 0,
          },
        ],
      };
    });
    const cfgRes = verifyCRoutineCFG(safeSrc, {
      inputIntervals: { d: { min: -2, max: 2 } },
      witnessRefiner: unsatRefiner,
    });
    assert.ok(cfgRes.summary.provenSafeCount > 0, "Expected proven-safe RTE checks from CFG solver");

    const mixedSrc = [
      "int mixed(int flag, int maybe_zero) {",
      "  int *n = NULL;",
      "  *n = 1;",
      "  int r = 10 / maybe_zero;",
      "  int q = 1.25; /* modelscript-deviate MISRA-10.3: fixed point */",
      "  return r + q;",
      "  flag = 99;",
      "}",
    ].join("\n");

    const mixedDiags: MisraInputDiagnostic[] = [
      ...verifyCRoutine(mixedSrc, { inputIntervals: { maybe_zero: { min: -2, max: 2 } } }).diagnostics,
      ...lintCSource(mixedSrc),
    ];

    const report = buildMisraComplianceReport(mixedSrc, mixedDiags, {
      fileUri: "src/mixed.c",
      gitCommitSha: "abc123def",
      verificationSummary: cfgRes.summary,
    });

    assert.equal(report.isCompliant, false);
    assert.ok(report.tallies.green >= cfgRes.summary.provenSafeCount, "Expected green proven-safe checks");
    assert.ok(report.tallies.red >= 1, "Expected red definite null dereference");
    assert.ok(report.tallies.orange >= 1, "Expected orange potential div-by-zero");
    assert.ok(report.tallies.gray >= 1, "Expected gray unreachable code after return");
    assert.equal(report.tallies.deviated, 1, "Expected 1 deviated Required rule");
    assert.equal(
      report.tallies.total,
      report.tallies.green + report.tallies.red + report.tallies.orange + report.tallies.gray + report.tallies.deviated,
    );

    // Verify SARIF 2.1.0 output
    const sarif = toMisraSarif(report);
    assert.equal(sarif.$schema, "https://json.schemastore.org/sarif-2.1.0.json");
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs.length, 1);

    const run = sarif.runs[0];
    assert.ok(run);
    assert.ok(run.tool.driver.rules.length > 0);
    for (const rule of run.tool.driver.rules) {
      assert.ok(rule.properties?.["misraRuleId"]);
      assert.ok(rule.properties?.["amendment"]);
      assert.ok(rule.properties?.["category"]);
      assert.ok(rule.properties?.["decidability"]);
    }

    const colorsSeen = new Set(run.results.map((r) => r.properties?.["polyspaceColor"]));
    assert.ok(colorsSeen.has("green"));
    assert.ok(colorsSeen.has("red"));
    assert.ok(colorsSeen.has("orange"));
    assert.ok(colorsSeen.has("gray"));
    assert.ok(colorsSeen.has("deviated"));

    const deviatedResult = run.results.find((r) => r.properties?.["polyspaceColor"] === "deviated");
    assert.ok(deviatedResult);
    assert.equal(deviatedResult.level, "none");
    assert.equal(deviatedResult.suppressions?.[0]?.kind, "inSource");
    assert.equal(deviatedResult.suppressions?.[0]?.justification, "fixed point");

    assert.deepEqual(run.properties?.["polyspaceTallies"], report.tallies);

    // Verify ProofManifest cryptographic integrity & tamper detection
    const runtimeCheck = ProofManifestGenerator.verifyManifest(report.proofManifest);
    assert.equal(runtimeCheck.isValid, true);
    assert.equal(verifyMisraCertificate(report).isValid, true);
    assert.equal(report.proofManifest.isCertifiedCompliant, false);

    // Tamper with tallies -> certificate verification fails
    const tamperedTalliesReport = {
      ...report,
      tallies: { ...report.tallies, red: 0 },
      isCompliant: true,
    };
    assert.equal(verifyMisraCertificate(tamperedTalliesReport).isValid, false);

    // Tamper with compositeRootHash -> ProofManifestGenerator.verifyManifest fails
    const tamperedManifest = {
      ...report.proofManifest,
      compositeRootHash: "0".repeat(64),
    };
    assert.equal(ProofManifestGenerator.verifyManifest(tamperedManifest).isValid, false);
  });

  test("clean compliant C module produces CERTIFIED_SAFE ProofManifest with SHA-256 verification", () => {
    const cleanSrc = `
int add_positive(int a, int b) {
  return a + b;
}
`;
    const cfgRes = verifyCRoutineCFG(cleanSrc, {
      inputIntervals: { a: { min: 0, max: 100 }, b: { min: 0, max: 100 } },
    });
    const report = buildMisraComplianceReport(cleanSrc, cfgRes.routineResult.diagnostics, {
      fileUri: "clean.c",
      verificationSummary: cfgRes.summary,
    });

    assert.equal(report.isCompliant, true);
    assert.equal(report.proofManifest.isCertifiedCompliant, true);
    assert.equal(report.proofManifest.signatureAlgorithm, "sha256");
    assert.equal(ProofManifestGenerator.verifyManifest(report.proofManifest).isValid, true);
    assert.equal(verifyMisraCertificate(report).isValid, true);
  });

  test("validateC surfaces MISRA diagnostics under source 'c-misra' when misra option is enabled", () => {
    const src = `
#define ADD(a, b) a + b
int fact(int n) {
  if (n <= 1) return 1;
  return n * fact(n - 1);
}
`;
    const baseline = validateC(src);
    assert.equal(
      baseline.some((d) => d.source === "c-misra"),
      false,
    );

    const misraDiags = validateC(src, { misra: true });
    assert.ok(
      misraDiags.some((d) => d.source === "c-misra" && d.code === "MISRA_17_2_RECURSION"),
      `Expected MISRA_17_2_RECURSION under c-misra, got: ${JSON.stringify(misraDiags)}`,
    );
    assert.ok(
      misraDiags.some((d) => d.source === "c-misra" && d.code === "MISRA_DIR_4_9"),
      `Expected MISRA_DIR_4_9 under c-misra, got: ${JSON.stringify(misraDiags)}`,
    );
  });
});
