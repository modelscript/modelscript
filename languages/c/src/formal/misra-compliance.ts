// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MISRA C:2012 / C:2023 Compliance Matrix, In-Source Deviation Engine,
 * Polyspace-Style Check Classification (Green / Red / Orange / Gray),
 * SARIF 2.1.0 Export, and Tamper-Evident Proof Manifest Certificates.
 */

import { type VerificationSummary } from "@modelscript/formal";
import {
  ProofManifestGenerator,
  type DigitalThreadProofManifest,
  type ManifestSigningOptions,
  type ProofManifestItem,
  type SarifPhysicalLocation,
  type SarifReport,
  type SarifResult,
  type SarifRule,
} from "@modelscript/runtime";

export type MisraAmendment = "MISRA C:2012" | "MISRA C:2023";
export type MisraCategory = "Mandatory" | "Required" | "Advisory";
export type MisraDecidability = "Decidable" | "Undecidable";

export interface MisraRuleMetadata {
  readonly ruleId: string;
  readonly amendment: MisraAmendment;
  readonly category: MisraCategory;
  readonly decidability: MisraDecidability;
  readonly title: string;
}

export type PolyspaceColor = "green" | "red" | "orange" | "gray" | "deviated";

export interface PolyspaceTallies {
  readonly green: number;
  readonly red: number;
  readonly orange: number;
  readonly gray: number;
  readonly deviated: number;
  readonly total: number;
}

export interface MisraDeviation {
  readonly ruleId: string;
  readonly rawRuleRef: string;
  readonly justification: string;
  readonly commentLine: number;
  readonly targetLine: number;
  readonly scope: "same-line" | "next-line";
  readonly commentStyle: "block" | "line";
}

export interface MisraInputDiagnostic {
  readonly code: string | number;
  readonly message: string;
  readonly severity?: "error" | "warning" | "info" | "note" | undefined;
  readonly line?: number | undefined;
  readonly col?: number | undefined;
  readonly column?: number | undefined;
  readonly rule?: string | undefined;
  readonly uri?: string | undefined;
  readonly functionName?: string | undefined;
  readonly verdict?: "proven_safe" | "definite_bug" | "potential_bug" | "dead_code" | undefined;
  readonly interval?: { readonly min: number; readonly max: number } | undefined;
  readonly counterexample?: readonly unknown[] | undefined;
}

export interface MisraProvenCheck {
  readonly code: string;
  readonly message: string;
  readonly line?: number | undefined;
  readonly col?: number | undefined;
  readonly uri?: string | undefined;
}

export interface MisraFinding {
  readonly code: string;
  readonly message: string;
  readonly severity: "error" | "warning" | "info" | "note";
  readonly line: number;
  readonly col: number;
  readonly uri?: string | undefined;
  readonly functionName?: string | undefined;
  readonly misra: MisraRuleMetadata;
  readonly color: PolyspaceColor;
  readonly status: "violation" | "dead_code" | "deviated" | "proven_safe";
  readonly deviation?: MisraDeviation | undefined;
}

export interface MisraApprovedDeviation {
  readonly deviation: MisraDeviation;
  readonly misra: MisraRuleMetadata;
  readonly suppressedDiagnostics: readonly MisraFinding[];
  readonly recordedAt: string;
}

export interface MisraRejectedDeviation {
  readonly code: "MISRA_MANDATORY_DEVIATION_FORBIDDEN";
  readonly deviation: MisraDeviation;
  readonly misra: MisraRuleMetadata;
  readonly message: string;
  readonly line: number;
  readonly col: number;
}

export interface MisraComplianceOptions {
  readonly fileUri?: string | undefined;
  readonly gitCommitSha?: string | undefined;
  readonly signingOptions?: ManifestSigningOptions | undefined;
  readonly verificationSummary?: VerificationSummary | undefined;
  readonly provenSafeChecks?: readonly MisraProvenCheck[] | number | undefined;
  readonly unreachableLines?: readonly number[] | number | undefined;
  readonly generatedAt?: string | undefined;
}

export interface MisraComplianceReport {
  readonly fileUri: string;
  readonly sourceSha256: string;
  readonly generatedAt: string;
  readonly isCompliant: boolean;
  readonly tallies: PolyspaceTallies;
  readonly activeFindings: readonly MisraFinding[];
  readonly suppressedFindings: readonly MisraFinding[];
  readonly provenChecks: readonly MisraFinding[];
  readonly parsedDeviations: readonly MisraDeviation[];
  readonly approvedDeviations: readonly MisraApprovedDeviation[];
  readonly rejectedDeviations: readonly MisraRejectedDeviation[];
  readonly certificateDigest: string;
  readonly proofManifest: DigitalThreadProofManifest;
}

export interface MisraSarifRule extends SarifRule {
  properties?: Record<string, unknown> | undefined;
}

export interface MisraSarifSuppression {
  kind: "inSource" | "external";
  status?: "accepted" | "underReview" | "rejected" | undefined;
  justification?: string | undefined;
}

export interface MisraSarifResult extends SarifResult {
  kind?: "notApplicable" | "pass" | "fail" | "review" | "open" | "informational" | undefined;
  suppressions?: MisraSarifSuppression[] | undefined;
}

export interface MisraSarifReport extends SarifReport {
  runs: {
    tool: {
      driver: {
        name: string;
        version: string;
        informationUri: string;
        rules: MisraSarifRule[];
      };
    };
    results: MisraSarifResult[];
    properties?: Record<string, unknown> | undefined;
  }[];
}

/**
 * Canonical mapping from ModelScript C verifier (`C_VERIFY_*`), static linter (`M8401`–`M8410`),
 * MISRA rule codes (`MISRA_*`), and HDL verifier (`HDL_*`) diagnostics to MISRA C:2012 / C:2023 metadata.
 */
export const MISRA_RULE_CATALOG: Readonly<Record<string, MisraRuleMetadata>> = {
  // Formal C Verifier (`C_VERIFY_*`)
  C_VERIFY_DIV_BY_ZERO: {
    ruleId: "MISRA-1.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "There shall not be any occurrence of undefined or critical unspecified behaviour (division/modulo by zero)",
  },
  C_VERIFY_NULL_DEREF: {
    ruleId: "MISRA-1.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "There shall not be any occurrence of undefined or critical unspecified behaviour (null pointer dereference)",
  },
  C_VERIFY_UNINIT_PTR_DEREF: {
    ruleId: "MISRA-9.1",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "The value of an object with automatic storage duration shall not be read before it has been set",
  },
  C_VERIFY_USE_AFTER_FREE: {
    ruleId: "MISRA-22.2",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title:
      "A block of memory shall only be freed if it was allocated by means of a Standard Library function (use-after-free)",
  },
  C_VERIFY_DOUBLE_FREE: {
    ruleId: "MISRA-22.2",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "A block of memory shall only be freed if it was allocated by means of a Standard Library function",
  },
  C_VERIFY_STACK_ESCAPE: {
    ruleId: "MISRA-18.6",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "The address of an object with automatic storage shall not be copied to another object that persists after the first object has ceased to exist",
  },
  C_VERIFY_ARRAY_OUT_OF_BOUNDS: {
    ruleId: "MISRA-18.1",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "A pointer resulting from arithmetic on a pointer operand shall address an element of the same array as that pointer operand",
  },
  C_VERIFY_PTR_OOB: {
    ruleId: "MISRA-18.1",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "A pointer resulting from arithmetic on a pointer operand shall address an element of the same array as that pointer operand",
  },
  C_VERIFY_INT_OVERFLOW: {
    ruleId: "MISRA-1.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "There shall not be any occurrence of undefined or critical unspecified behaviour (signed integer overflow)",
  },
  C_VERIFY_SHIFT_UB: {
    ruleId: "MISRA-12.2",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "The right hand operand of a shift operator shall lie in the range zero to one less than the width in bits of the essential type of the left hand operand",
  },
  C_VERIFY_MATH_DOMAIN: {
    ruleId: "MISRA-4.11",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "The validity of values passed to library functions shall be checked",
  },

  // Static C Linter (`M8400`, `M8401`–`M8410`)
  M8400: {
    ruleId: "MISRA-1.1",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title:
      "The program shall contain no violations of the standard C syntax and constraints, and shall not exceed the implementation's translation limits",
  },
  M8401: {
    ruleId: "MISRA-9.1",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "The value of an object with automatic storage duration shall not be read before it has been set",
  },
  M8402: {
    ruleId: "MISRA-1.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "There shall not be any occurrence of undefined or critical unspecified behaviour (constant division/modulo by zero)",
  },
  M8403: {
    ruleId: "MISRA-18.1",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "A pointer resulting from arithmetic on a pointer operand shall address an element of the same array as that pointer operand",
  },
  M8404: {
    ruleId: "MISRA-2.1",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "A project shall not contain unreachable code",
  },
  M8405: {
    ruleId: "MISRA-13.4",
    amendment: "MISRA C:2012",
    category: "Advisory",
    decidability: "Decidable",
    title: "The result of an assignment operator should not be used",
  },
  M8406: {
    ruleId: "MISRA-17.2",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "Functions shall not call themselves, either directly or indirectly (algebraic/procedural cycle)",
  },
  M8407: {
    ruleId: "MISRA-1.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "There shall not be any occurrence of undefined or critical unspecified behaviour (NULL pointer dereference)",
  },
  M8408: {
    ruleId: "MISRA-8.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title: "All declarations of an object or function shall use the same names and type qualifiers",
  },
  M8409: {
    ruleId: "MISRA-17.4",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Decidable",
    title:
      "All exit paths from a function with non-void return type shall have an explicit return statement with an expression",
  },
  M8410: {
    ruleId: "MISRA-10.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title:
      "The value of an expression shall not be assigned to an object with a narrower essential type or of a different essential type category",
  },

  // Direct MISRA C:2012 / C:2023 Rule Codes (`MISRA_*`)
  MISRA_1_1: {
    ruleId: "MISRA-1.1",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title:
      "The program shall contain no violations of the standard C syntax and constraints, and shall not exceed the implementation's translation limits",
  },
  MISRA_1_3: {
    ruleId: "MISRA-1.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "There shall not be any occurrence of undefined or critical unspecified behaviour",
  },
  MISRA_2_1: {
    ruleId: "MISRA-2.1",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "A project shall not contain unreachable code",
  },
  MISRA_2_2: {
    ruleId: "MISRA-2.2",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "There shall be no dead code",
  },
  MISRA_2_3: {
    ruleId: "MISRA-2.3",
    amendment: "MISRA C:2012",
    category: "Advisory",
    decidability: "Decidable",
    title: "A project should not contain unused type declarations",
  },
  MISRA_2_5: {
    ruleId: "MISRA-2.5",
    amendment: "MISRA C:2012",
    category: "Advisory",
    decidability: "Decidable",
    title: "A project should not contain unused macro declarations",
  },
  MISRA_4_11: {
    ruleId: "MISRA-4.11",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "The validity of values passed to library functions shall be checked",
  },
  MISRA_8_3: {
    ruleId: "MISRA-8.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title: "All declarations of an object or function shall use the same names and type qualifiers",
  },
  MISRA_8_13: {
    ruleId: "MISRA-8.13",
    amendment: "MISRA C:2012",
    category: "Advisory",
    decidability: "Decidable",
    title: "A pointer should point to a const-qualified type whenever possible",
  },
  MISRA_9_1: {
    ruleId: "MISRA-9.1",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "The value of an object with automatic storage duration shall not be read before it has been set",
  },
  MISRA_10_3: {
    ruleId: "MISRA-10.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title:
      "The value of an expression shall not be assigned to an object with a narrower essential type or of a different essential type category",
  },
  MISRA_10_4: {
    ruleId: "MISRA-10.4",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title:
      "Both operands of an operator in which the usual arithmetic conversions are performed shall have the same essential type category",
  },
  MISRA_11_3: {
    ruleId: "MISRA-11.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title: "A cast shall not be performed between a pointer to object type and a pointer to a different object type",
  },
  MISRA_12_2: {
    ruleId: "MISRA-12.2",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "The right hand operand of a shift operator shall lie in the range zero to one less than the width in bits of the essential type of the left hand operand",
  },
  MISRA_12_5: {
    ruleId: "MISRA-12.5",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Decidable",
    title: "The sizeof operator shall not have an operand which is a function parameter declared as 'array of type'",
  },
  MISRA_13_4: {
    ruleId: "MISRA-13.4",
    amendment: "MISRA C:2012",
    category: "Advisory",
    decidability: "Decidable",
    title: "The result of an assignment operator should not be used",
  },
  MISRA_13_6: {
    ruleId: "MISRA-13.6",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Decidable",
    title: "The operand of the sizeof operator shall not contain any expression which has potential side effects",
  },
  MISRA_14_3: {
    ruleId: "MISRA-14.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "Controlling expressions shall not be invariant",
  },
  MISRA_15_5: {
    ruleId: "MISRA-15.5",
    amendment: "MISRA C:2012",
    category: "Advisory",
    decidability: "Decidable",
    title: "A function should have a single point of exit at the end",
  },
  MISRA_15_7: {
    ruleId: "MISRA-15.7",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title: "All if ... else if constructs shall be terminated with an else statement",
  },
  MISRA_17_2: {
    ruleId: "MISRA-17.2",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "Functions shall not call themselves, either directly or indirectly",
  },
  MISRA_17_3: {
    ruleId: "MISRA-17.3",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Decidable",
    title: "A function shall not be declared implicitly",
  },
  MISRA_17_4: {
    ruleId: "MISRA-17.4",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Decidable",
    title:
      "All exit paths from a function with non-void return type shall have an explicit return statement with an expression",
  },
  MISRA_17_6: {
    ruleId: "MISRA-17.6",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Decidable",
    title: "The declaration of an array parameter shall not contain the static keyword between the [ ]",
  },
  MISRA_18_1: {
    ruleId: "MISRA-18.1",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "A pointer resulting from arithmetic on a pointer operand shall address an element of the same array as that pointer operand",
  },
  MISRA_18_4: {
    ruleId: "MISRA-18.4",
    amendment: "MISRA C:2012",
    category: "Advisory",
    decidability: "Decidable",
    title: "The +, -, += and -= operators should not be applied to an expression of pointer type",
  },
  MISRA_18_6: {
    ruleId: "MISRA-18.6",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "The address of an object with automatic storage shall not be copied to another object that persists after the first object has ceased to exist",
  },
  MISRA_18_9: {
    ruleId: "MISRA-18.9",
    amendment: "MISRA C:2023",
    category: "Required",
    decidability: "Decidable",
    title: "An object with temporary lifetime shall not undergo array-to-pointer conversion",
  },
  MISRA_19_1: {
    ruleId: "MISRA-19.1",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "An object shall not be assigned or copied to an overlapping object",
  },
  MISRA_21_3: {
    ruleId: "MISRA-21.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title: "The memory allocation and deallocation functions of <stdlib.h> shall not be used",
  },
  MISRA_21_13: {
    ruleId: "MISRA-21.13",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "Any value passed to a function in <ctype.h> shall be representable as an unsigned char or be the value EOF",
  },
  MISRA_21_17: {
    ruleId: "MISRA-21.17",
    amendment: "MISRA C:2023",
    category: "Mandatory",
    decidability: "Undecidable",
    title:
      "Use of the string handling functions from <string.h> shall not result in accesses beyond the bounds of the objects referenced by their pointer parameters",
  },
  MISRA_21_18: {
    ruleId: "MISRA-21.18",
    amendment: "MISRA C:2023",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "The size argument passed to any function in <string.h> shall have an appropriate value",
  },
  MISRA_21_19: {
    ruleId: "MISRA-21.19",
    amendment: "MISRA C:2023",
    category: "Mandatory",
    decidability: "Undecidable",
    title:
      "The pointers returned by the Standard Library functions localeconv, getenv, setlocale or strerror shall only be used as if they have pointer to const-qualified type",
  },
  MISRA_21_20: {
    ruleId: "MISRA-21.20",
    amendment: "MISRA C:2023",
    category: "Mandatory",
    decidability: "Undecidable",
    title:
      "The pointer returned by the Standard Library functions asctime, ctime, gmtime, localtime, localeconv, getenv, setlocale or strerror shall not be used following a subsequent call to the same function",
  },
  MISRA_21_22: {
    ruleId: "MISRA-21.22",
    amendment: "MISRA C:2023",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "All operand arguments to any type-generic macro in <tgmath.h> shall have an appropriate essential type",
  },
  MISRA_22_1: {
    ruleId: "MISRA-22.1",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: "All resources obtained dynamically by means of Standard Library functions shall be explicitly released",
  },
  MISRA_22_2: {
    ruleId: "MISRA-22.2",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "A block of memory shall only be freed if it was allocated by means of a Standard Library function",
  },
  MISRA_22_4: {
    ruleId: "MISRA-22.4",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "There shall be no attempt to write to a stream which has been opened as read-only",
  },
  MISRA_22_5: {
    ruleId: "MISRA-22.5",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "A pointer to a FILE object shall not be dereferenced",
  },
  MISRA_22_6: {
    ruleId: "MISRA-22.6",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title: "The value of a pointer to a FILE object shall not be used after the associated stream has been closed",
  },
  MISRA_23_1: {
    ruleId: "MISRA-23.1",
    amendment: "MISRA C:2023",
    category: "Advisory",
    decidability: "Decidable",
    title: "A generic selection should only be expanded with a controlling expression that has a non-volatile type",
  },
  MISRA_MANDATORY_DEVIATION_FORBIDDEN: {
    ruleId: "MISRA-Compliance-2020",
    amendment: "MISRA C:2023",
    category: "Mandatory",
    decidability: "Decidable",
    title: "Deviations shall not be raised against Mandatory guidelines per MISRA Compliance:2020",
  },

  // Hardware Description / Verilog-to-C Synthesis Diagnostics (`HDL_*`)
  HDL_X_PROPAGATION: {
    ruleId: "MISRA-9.1",
    amendment: "MISRA C:2012",
    category: "Mandatory",
    decidability: "Undecidable",
    title:
      "The value of an object with automatic storage duration shall not be read before it has been set (X/Z propagation)",
  },
  HDL_INFERRED_LATCH: {
    ruleId: "MISRA-15.7",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title: "All if ... else if constructs shall be terminated with an else statement (inferred latch)",
  },
  HDL_BITWIDTH_TRUNCATION: {
    ruleId: "MISRA-10.3",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Decidable",
    title:
      "The value of an expression shall not be assigned to an object with a narrower essential type or of a different essential type category (bitwidth truncation)",
  },
  HDL_SHIFT_UB: {
    ruleId: "MISRA-12.2",
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title:
      "The right hand operand of a shift operator shall lie in the range zero to one less than the width in bits of the essential type of the left hand operand",
  },
};

function getCatalogEntry(key: string): MisraRuleMetadata | undefined {
  if (Object.prototype.hasOwnProperty.call(MISRA_RULE_CATALOG, key)) {
    return MISRA_RULE_CATALOG[key];
  }
  return undefined;
}

/**
 * Normalizes a diagnostic code (numeric `8401`, `"M8401"`, `"C_VERIFY_*"`, `"MISRA-10.3"`, `"MISRA_10_3"`, `"HDL_*"`).
 */
export function normalizeDiagnosticCode(code: string | number): string {
  const raw = String(code).trim();
  if (/^\d{4}$/.test(raw)) {
    return `M${raw}`;
  }
  return raw;
}

/**
 * Normalizes a MISRA rule identifier token such as `misra-10.3`, `MISRA_10_3`, or `MISRA-C:2012-10.3` into `MISRA-10.3`.
 */
export function normalizeMisraRuleId(ruleRef: string): string {
  const trimmed = ruleRef.trim();
  const stripped = trimmed.replace(/^MISRA[-_](?:C:(?:2012|2023)[-_])?(?:Dir[-_])?/i, "").replace(/_/g, ".");
  if (/^\d+(?:\.\d+)+$/.test(stripped)) {
    return `MISRA-${stripped}`;
  }
  const catalogMatch = getCatalogEntry(trimmed);
  if (catalogMatch) {
    return catalogMatch.ruleId;
  }
  return trimmed.toUpperCase().startsWith("MISRA-") ? `MISRA-${trimmed.slice(6)}` : trimmed;
}

/**
 * Looks up MISRA rule metadata by MISRA rule ID (e.g. `"MISRA-22.2"`).
 */
export function lookupMisraRuleByRuleId(ruleId: string): MisraRuleMetadata | undefined {
  const norm = normalizeMisraRuleId(ruleId);
  const underscoreKey = norm.replace(/^MISRA-/i, "MISRA_").replace(/\./g, "_");
  const direct = getCatalogEntry(underscoreKey);
  if (direct) return direct;

  for (const entry of Object.values(MISRA_RULE_CATALOG)) {
    if (entry.ruleId === norm) {
      return entry;
    }
  }
  return undefined;
}

/**
 * Resolves a ModelScript diagnostic code (`C_VERIFY_*`, `M8401`–`M8410`, `MISRA_*`, `HDL_*`) to MISRA metadata.
 */
export function lookupMisraRule(code: string | number, fallbackTitle?: string): MisraRuleMetadata {
  const normCode = normalizeDiagnosticCode(code);
  const direct = getCatalogEntry(normCode);
  if (direct) return direct;

  if (/^MISRA[-_.]/i.test(normCode)) {
    const byId = lookupMisraRuleByRuleId(normCode);
    if (byId) return byId;
    const ruleId = normalizeMisraRuleId(normCode);
    return {
      ruleId,
      amendment: "MISRA C:2012",
      category: "Required",
      decidability: "Undecidable",
      title: fallbackTitle ?? `MISRA rule ${ruleId}`,
    };
  }

  if (normCode.startsWith("HDL_")) {
    return {
      ruleId: "MISRA-1.3",
      amendment: "MISRA C:2012",
      category: "Required",
      decidability: "Undecidable",
      title: fallbackTitle ?? `Hardware verification rule ${normCode}`,
    };
  }

  return {
    ruleId: normCode,
    amendment: "MISRA C:2012",
    category: "Required",
    decidability: "Undecidable",
    title: fallbackTitle ?? normCode,
  };
}

interface RawParsedDeviation {
  readonly rawRuleRef: string;
  readonly ruleId: string;
  readonly justification: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly hasCodeBefore: boolean;
  readonly commentStyle: "block" | "line";
}

const DEVIATION_DIRECTIVE_RE = /^\s*modelscript-deviate\s+([A-Za-z0-9_.:-]+)(?:\s*:\s*([\s\S]*))?$/i;

/**
 * Parses `/* modelscript-deviate MISRA-X.Y: <justification> * /` and `// modelscript-deviate MISRA-X.Y: <justification>`
 * directives from C source code, resolving same-line vs next-line scope while ignoring string/char literals.
 */
export function parseMisraDeviations(source: string): MisraDeviation[] {
  const lines = source.split(/\r?\n/);
  const totalLines = lines.length;
  const lineHasCode = new Array<boolean>(totalLines + 1).fill(false);
  const lineHasComment = new Array<boolean>(totalLines + 1).fill(false);
  const lineHasCodeAfter = new Array<boolean>(totalLines + 1).fill(false);
  const rawDeviations: RawParsedDeviation[] = [];

  let line = 1;
  let i = 0;
  const len = source.length;
  let currentLineSawCode = false;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "\n") {
      line++;
      currentLineSawCode = false;
      i++;
      continue;
    }

    if (ch === "\r") {
      i++;
      continue;
    }

    // String or character literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      currentLineSawCode = true;
      lineHasCode[line] = true;
      if (lineHasComment[line]) {
        lineHasCodeAfter[line] = true;
      }
      i++;
      while (i < len) {
        const sc = source[i];
        if (sc === "\\") {
          i += 2;
          continue;
        }
        if (sc === "\n") {
          line++;
          currentLineSawCode = false;
          i++;
          break;
        }
        i++;
        if (sc === quote) break;
      }
      continue;
    }

    // Line comment `// ...`
    if (ch === "/" && next === "/") {
      const commentStartLine = line;
      const hasCodeBefore = currentLineSawCode;
      lineHasComment[commentStartLine] = true;
      i += 2;
      const bodyStart = i;
      while (i < len && source[i] !== "\n" && source[i] !== "\r") {
        i++;
      }
      const body = source.slice(bodyStart, i);
      const match = DEVIATION_DIRECTIVE_RE.exec(body);
      if (match) {
        const rawRuleRef = (match[1] ?? "").trim();
        const justification = (match[2] ?? "").trim();
        rawDeviations.push({
          rawRuleRef,
          ruleId: normalizeMisraRuleId(rawRuleRef),
          justification,
          startLine: commentStartLine,
          endLine: commentStartLine,
          hasCodeBefore,
          commentStyle: "line",
        });
      }
      continue;
    }

    // Block comment `/* ... */`
    if (ch === "/" && next === "*") {
      const commentStartLine = line;
      const hasCodeBefore = currentLineSawCode;
      lineHasComment[commentStartLine] = true;
      i += 2;
      const bodyStart = i;
      while (i < len) {
        if (source[i] === "*" && source[i + 1] === "/") {
          break;
        }
        if (source[i] === "\n") {
          line++;
          lineHasComment[line] = true;
          currentLineSawCode = false;
        }
        i++;
      }
      const bodyEnd = i;
      const commentEndLine = line;
      if (i < len && source[i] === "*" && source[i + 1] === "/") {
        i += 2;
      }
      const body = source
        .slice(bodyStart, bodyEnd)
        .replace(/^[ \t]*\*[ \t]?/gm, "")
        .replace(/\s+/g, " ")
        .trim();
      const match = DEVIATION_DIRECTIVE_RE.exec(body);
      if (match) {
        const rawRuleRef = (match[1] ?? "").trim();
        const justification = (match[2] ?? "").trim();
        rawDeviations.push({
          rawRuleRef,
          ruleId: normalizeMisraRuleId(rawRuleRef),
          justification,
          startLine: commentStartLine,
          endLine: commentEndLine,
          hasCodeBefore,
          commentStyle: "block",
        });
      }
      continue;
    }

    if (ch !== " " && ch !== "\t") {
      currentLineSawCode = true;
      lineHasCode[line] = true;
      if (lineHasComment[line]) {
        lineHasCodeAfter[line] = true;
      }
    }
    i++;
  }

  return rawDeviations.map((raw) => {
    const codeAfterOnEndLine = lineHasCodeAfter[raw.endLine] ?? false;
    if (raw.hasCodeBefore || codeAfterOnEndLine) {
      return {
        ruleId: raw.ruleId,
        rawRuleRef: raw.rawRuleRef,
        justification: raw.justification,
        commentLine: raw.startLine,
        targetLine: raw.hasCodeBefore ? raw.startLine : raw.endLine,
        scope: "same-line",
        commentStyle: raw.commentStyle,
      };
    }

    // Next-line scope: advance across immediately stacked comment-only lines to the target statement line
    let targetLine = raw.endLine + 1;
    while (targetLine <= totalLines && !(lineHasCode[targetLine] ?? false) && (lineHasComment[targetLine] ?? false)) {
      targetLine++;
    }
    if (targetLine > totalLines) {
      targetLine = raw.endLine + 1;
    }

    return {
      ruleId: raw.ruleId,
      rawRuleRef: raw.rawRuleRef,
      justification: raw.justification,
      commentLine: raw.startLine,
      targetLine,
      scope: "next-line",
      commentStyle: raw.commentStyle,
    };
  });
}

function classifyDiagnosticColor(
  diag: MisraInputDiagnostic,
  normCode: string,
  misra: MisraRuleMetadata,
): PolyspaceColor {
  if (diag.verdict === "proven_safe") {
    return "green";
  }
  if (
    diag.verdict === "dead_code" ||
    normCode === "M8404" ||
    misra.ruleId === "MISRA-2.1" ||
    misra.ruleId === "MISRA-2.2"
  ) {
    return "gray";
  }
  if (diag.verdict === "definite_bug" || normCode === "MISRA_MANDATORY_DEVIATION_FORBIDDEN") {
    return "red";
  }
  if (diag.verdict === "potential_bug") {
    return "orange";
  }

  const msg = diag.message;
  if (
    msg.includes("status: null") ||
    msg.includes("(freed)") ||
    msg.includes("evaluates to constant 0") ||
    msg.includes("Static array subscript") ||
    msg.includes("statically known NULL") ||
    msg.includes("creates a dangling pointer") ||
    msg.includes("Dereference of uninitialized pointer") ||
    msg.includes("reaches end of body without returning") ||
    msg.includes("signature conflicts with declaration") ||
    (diag.counterexample !== undefined && diag.counterexample.length > 0) ||
    (diag.interval !== undefined && diag.interval.min === diag.interval.max)
  ) {
    return "red";
  }

  if (
    msg.startsWith("Potential ") ||
    msg.includes("maybe_null") ||
    msg.includes("maybe_freed") ||
    msg.includes("may be read before") ||
    msg.includes("may cause") ||
    msg.includes("did you mean") ||
    diag.severity === "warning" ||
    diag.severity === "info" ||
    diag.severity === "note"
  ) {
    return "orange";
  }

  return "red";
}

function deviationMatchesDiagnostic(
  deviation: MisraDeviation,
  diag: MisraInputDiagnostic,
  normCode: string,
  misra: MisraRuleMetadata,
): boolean {
  if (diag.line === undefined || deviation.targetLine !== diag.line) {
    return false;
  }
  if (deviation.ruleId === misra.ruleId) {
    return true;
  }
  const refUpper = deviation.rawRuleRef.toUpperCase();
  return refUpper === normCode.toUpperCase() || refUpper === misra.ruleId.toUpperCase();
}

/**
 * Builds a MISRA C:2012 / C:2023 compliance matrix report from C source code and diagnostics,
 * applying in-source deviations, enforcing MISRA Compliance:2020 Mandatory rule non-deviability,
 * computing Polyspace-style Green/Red/Orange/Gray/Deviated tallies, and sealing a SHA-256 ProofManifest.
 */
export function buildMisraComplianceReport(
  source: string,
  diagnostics: readonly MisraInputDiagnostic[],
  options: MisraComplianceOptions = {},
): MisraComplianceReport {
  const fileUri = options.fileUri ?? "main.c";
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const parsedDeviations = parseMisraDeviations(source);

  const rejectedDeviations: MisraRejectedDeviation[] = [];
  const activeFindings: MisraFinding[] = [];
  const suppressedFindings: MisraFinding[] = [];
  const provenChecks: MisraFinding[] = [];

  const nonMandatoryDeviations: { deviation: MisraDeviation; misra: MisraRuleMetadata }[] = [];
  const suppressedByDeviation = new Map<MisraDeviation, MisraFinding[]>();

  for (const dev of parsedDeviations) {
    const devMisra = lookupMisraRule(dev.ruleId);
    if (devMisra.category === "Mandatory") {
      const msg = `Deviation of Mandatory rule '${devMisra.ruleId}' (${devMisra.title}) is forbidden under MISRA Compliance:2020.`;
      rejectedDeviations.push({
        code: "MISRA_MANDATORY_DEVIATION_FORBIDDEN",
        deviation: dev,
        misra: devMisra,
        message: msg,
        line: dev.commentLine,
        col: 1,
      });
      activeFindings.push({
        code: "MISRA_MANDATORY_DEVIATION_FORBIDDEN",
        message: msg,
        severity: "error",
        line: dev.commentLine,
        col: 1,
        uri: fileUri,
        misra: devMisra,
        color: "red",
        status: "violation",
        deviation: dev,
      });
    } else {
      nonMandatoryDeviations.push({ deviation: dev, misra: devMisra });
      suppressedByDeviation.set(dev, []);
    }
  }

  let redCount = activeFindings.length;
  let orangeCount = 0;
  let grayCount = 0;
  let greenCount = 0;
  let deviatedCount = 0;

  const coveredDeadLines = new Set<number>();

  for (const diag of diagnostics) {
    const normCode = normalizeDiagnosticCode(diag.code);
    const misra = lookupMisraRule(normCode, diag.rule);
    const line = diag.line ?? 1;
    const col = diag.col ?? diag.column ?? 1;
    const severity = diag.severity ?? "error";

    if (diag.verdict === "proven_safe") {
      greenCount++;
      provenChecks.push({
        code: normCode,
        message: diag.message,
        severity: "info",
        line,
        col,
        uri: diag.uri ?? fileUri,
        functionName: diag.functionName,
        misra,
        color: "green",
        status: "proven_safe",
      });
      continue;
    }

    const matched = nonMandatoryDeviations.find(({ deviation }) =>
      deviationMatchesDiagnostic(deviation, diag, normCode, misra),
    );

    if (matched) {
      deviatedCount++;
      const finding: MisraFinding = {
        code: normCode,
        message: diag.message,
        severity,
        line,
        col,
        uri: diag.uri ?? fileUri,
        functionName: diag.functionName,
        misra,
        color: "deviated",
        status: "deviated",
        deviation: matched.deviation,
      };
      suppressedFindings.push(finding);
      suppressedByDeviation.get(matched.deviation)?.push(finding);
      continue;
    }

    const color = classifyDiagnosticColor(diag, normCode, misra);
    if (color === "gray") {
      grayCount++;
      if (diag.line !== undefined) {
        coveredDeadLines.add(diag.line);
      }
    } else if (color === "orange") {
      orangeCount++;
    } else {
      redCount++;
    }

    activeFindings.push({
      code: normCode,
      message: diag.message,
      severity,
      line,
      col,
      uri: diag.uri ?? fileUri,
      functionName: diag.functionName,
      misra,
      color,
      status: color === "gray" ? "dead_code" : "violation",
    });
  }

  // Incorporate CFG FixpointSolver summary green/gray checks if provided
  if (options.verificationSummary) {
    const summary = options.verificationSummary;
    let summaryProvenAdded = 0;
    let summaryDeadAdded = 0;

    for (const chk of summary.checks) {
      if (chk.verdict === "proven_safe") {
        summaryProvenAdded++;
        const code = mapRteCategoryToCode(chk.category);
        provenChecks.push({
          code,
          message: chk.description,
          severity: "info",
          line: 1,
          col: 1,
          uri: fileUri,
          misra: lookupMisraRule(code),
          color: "green",
          status: "proven_safe",
        });
      } else if (chk.verdict === "dead_code") {
        summaryDeadAdded++;
      }
    }

    greenCount += Math.max(summary.provenSafeCount, summaryProvenAdded);
    grayCount += Math.max(summary.deadCodeBlockCount, summaryDeadAdded);
  }

  if (typeof options.provenSafeChecks === "number") {
    greenCount += Math.max(0, options.provenSafeChecks);
  } else if (Array.isArray(options.provenSafeChecks)) {
    for (const chk of options.provenSafeChecks) {
      greenCount++;
      const normCode = normalizeDiagnosticCode(chk.code);
      provenChecks.push({
        code: normCode,
        message: chk.message,
        severity: "info",
        line: chk.line ?? 1,
        col: chk.col ?? 1,
        uri: chk.uri ?? fileUri,
        misra: lookupMisraRule(normCode),
        color: "green",
        status: "proven_safe",
      });
    }
  }

  if (typeof options.unreachableLines === "number") {
    grayCount += Math.max(0, options.unreachableLines);
  } else if (Array.isArray(options.unreachableLines)) {
    for (const deadLine of options.unreachableLines) {
      if (!coveredDeadLines.has(deadLine)) {
        coveredDeadLines.add(deadLine);
        grayCount++;
        activeFindings.push({
          code: "M8404",
          message: "Unreachable dead code block detected by control-flow reachability analysis.",
          severity: "warning",
          line: deadLine,
          col: 1,
          uri: fileUri,
          misra: lookupMisraRule("M8404"),
          color: "gray",
          status: "dead_code",
        });
      }
    }
  }

  const approvedDeviations: MisraApprovedDeviation[] = nonMandatoryDeviations.map(({ deviation, misra }) => ({
    deviation,
    misra,
    suppressedDiagnostics: suppressedByDeviation.get(deviation) ?? [],
    recordedAt: generatedAt,
  }));

  const tallies: PolyspaceTallies = {
    green: greenCount,
    red: redCount,
    orange: orangeCount,
    gray: grayCount,
    deviated: deviatedCount,
    total: greenCount + redCount + orangeCount + grayCount + deviatedCount,
  };

  const isCompliant =
    tallies.red === 0 &&
    tallies.orange === 0 &&
    tallies.gray === 0 &&
    rejectedDeviations.length === 0 &&
    activeFindings.length === 0;

  const sourceSha256 = ProofManifestGenerator.hashContent(source);
  const certificateDigest = computeCompliancePayloadDigest({
    fileUri,
    sourceSha256,
    isCompliant,
    tallies,
    activeFindings,
    approvedDeviations,
    rejectedDeviations,
  });

  const manifestItems: ProofManifestItem[] = [
    {
      domain: "formal_proof",
      identifier: `${fileUri}::misra-compliance`,
      sha256: certificateDigest,
      verificationStatus: isCompliant ? "CERTIFIED_SAFE" : "FALSIFIED",
      engine: "misra-c-compliance",
      rigor: "rigorous",
      timestamp: generatedAt,
    },
    {
      domain: "formal_proof",
      identifier: `${fileUri}::source`,
      sha256: sourceSha256,
      verificationStatus: isCompliant ? "CERTIFIED_SAFE" : "FALSIFIED",
      engine: "c-ast-preprocessor",
      rigor: "rigorous",
      timestamp: generatedAt,
    },
  ];

  activeFindings.forEach((finding, idx) => {
    manifestItems.push({
      domain: "formal_proof",
      identifier: `${fileUri}::finding:${idx}:${finding.code}@L${finding.line}:${finding.col}`,
      sha256: ProofManifestGenerator.hashContent(JSON.stringify(finding)),
      verificationStatus: "FALSIFIED",
      engine: "misra-c-compliance",
      rigor: "rigorous",
      timestamp: generatedAt,
    });
  });

  approvedDeviations.forEach((entry, idx) => {
    manifestItems.push({
      domain: "formal_proof",
      identifier: `${fileUri}::deviation:${idx}:${entry.misra.ruleId}@L${entry.deviation.targetLine}`,
      sha256: ProofManifestGenerator.hashContent(JSON.stringify(entry)),
      verificationStatus: "CERTIFIED_SAFE",
      engine: "misra-deviation-audit",
      rigor: "rigorous",
      timestamp: generatedAt,
    });
  });

  const proofManifest = ProofManifestGenerator.generateManifest(
    manifestItems,
    options.gitCommitSha ?? "HEAD",
    options.signingOptions,
  );

  return {
    fileUri,
    sourceSha256,
    generatedAt,
    isCompliant,
    tallies,
    activeFindings,
    suppressedFindings,
    provenChecks,
    parsedDeviations,
    approvedDeviations,
    rejectedDeviations,
    certificateDigest,
    proofManifest,
  };
}

function mapRteCategoryToCode(category: string): string {
  switch (category) {
    case "division_by_zero":
      return "C_VERIFY_DIV_BY_ZERO";
    case "array_out_of_bounds":
      return "C_VERIFY_ARRAY_OUT_OF_BOUNDS";
    case "math_domain":
      return "C_VERIFY_MATH_DOMAIN";
    case "uninitialized_read":
      return "M8401";
    case "null_dereference":
      return "C_VERIFY_NULL_DEREF";
    case "uninitialized_pointer":
      return "C_VERIFY_UNINIT_PTR_DEREF";
    case "use_after_free":
      return "C_VERIFY_USE_AFTER_FREE";
    case "double_free":
      return "C_VERIFY_DOUBLE_FREE";
    case "stack_escape":
      return "C_VERIFY_STACK_ESCAPE";
    case "pointer_out_of_bounds":
      return "C_VERIFY_PTR_OOB";
    case "integer_overflow":
      return "C_VERIFY_INT_OVERFLOW";
    default:
      return "C_VERIFY_DIV_BY_ZERO";
  }
}

function computeCompliancePayloadDigest(payload: {
  fileUri: string;
  sourceSha256: string;
  isCompliant: boolean;
  tallies: PolyspaceTallies;
  activeFindings: readonly MisraFinding[];
  approvedDeviations: readonly MisraApprovedDeviation[];
  rejectedDeviations: readonly MisraRejectedDeviation[];
}): string {
  return ProofManifestGenerator.hashContent(JSON.stringify(payload));
}

/**
 * Verifies both the cryptographic `DigitalThreadProofManifest` integrity and the
 * bound compliance report payload digest against tampering.
 */
export function verifyMisraCertificate(report: MisraComplianceReport): {
  readonly isValid: boolean;
  readonly reason?: string | undefined;
} {
  const manifestCheck = ProofManifestGenerator.verifyManifest(report.proofManifest);
  if (!manifestCheck.isValid) {
    return {
      isValid: false,
      reason: manifestCheck.reason,
    };
  }

  const expectedDigest = computeCompliancePayloadDigest({
    fileUri: report.fileUri,
    sourceSha256: report.sourceSha256,
    isCompliant: report.isCompliant,
    tallies: report.tallies,
    activeFindings: report.activeFindings,
    approvedDeviations: report.approvedDeviations,
    rejectedDeviations: report.rejectedDeviations,
  });

  if (expectedDigest !== report.certificateDigest) {
    return {
      isValid: false,
      reason: "MISRA compliance report payload digest mismatch: report contents have been modified.",
    };
  }

  const summaryItem = report.proofManifest.items.find(
    (item) => item.identifier === `${report.fileUri}::misra-compliance`,
  );
  if (!summaryItem || summaryItem.sha256 !== expectedDigest) {
    return {
      isValid: false,
      reason: "Proof manifest summary item digest does not match compliance certificate digest.",
    };
  }

  return { isValid: true };
}

function buildSarifLocation(uri: string, line: number, col: number): { physicalLocation: SarifPhysicalLocation } {
  return {
    physicalLocation: {
      artifactLocation: {
        uri,
        uriBaseId: "%SRCROOT%",
      },
      region: {
        startLine: Math.max(1, line),
        startColumn: Math.max(1, col),
      },
    },
  };
}

function ensureSarifRule(
  rulesMap: Map<string, MisraSarifRule>,
  ruleId: string,
  misra: MisraRuleMetadata,
  defaultLevel: "error" | "warning" | "note",
): void {
  if (rulesMap.has(ruleId)) return;
  rulesMap.set(ruleId, {
    id: ruleId,
    name: `${misra.amendment}: ${misra.ruleId}`,
    shortDescription: {
      text: misra.title,
    },
    fullDescription: {
      text: `${misra.amendment} (${misra.category}, ${misra.decidability}): ${misra.title}`,
    },
    defaultConfiguration: {
      level: defaultLevel,
    },
    properties: {
      misraRuleId: misra.ruleId,
      amendment: misra.amendment,
      category: misra.category,
      decidability: misra.decidability,
    },
  });
}

/**
 * Converts a `MisraComplianceReport` to an OASIS SARIF v2.1.0 report object
 * containing MISRA rule metadata and Polyspace Green/Red/Orange/Gray properties.
 */
export function toMisraSarif(report: MisraComplianceReport, fileUri?: string): MisraSarifReport {
  const defaultUri = fileUri ?? report.fileUri;
  const rulesMap = new Map<string, MisraSarifRule>();
  const results: MisraSarifResult[] = [];

  for (const finding of report.activeFindings) {
    const sarifRuleId =
      finding.code === "MISRA_MANDATORY_DEVIATION_FORBIDDEN"
        ? "MISRA_MANDATORY_DEVIATION_FORBIDDEN"
        : finding.misra.ruleId;

    const level: "error" | "warning" | "note" =
      finding.color === "red" ? "error" : finding.color === "orange" ? "warning" : "note";

    ensureSarifRule(rulesMap, sarifRuleId, finding.misra, level);

    results.push({
      ruleId: sarifRuleId,
      kind: "fail",
      level,
      message: {
        text: finding.message,
      },
      locations: [buildSarifLocation(finding.uri ?? defaultUri, finding.line, finding.col)],
      properties: {
        polyspaceColor: finding.color,
        diagnosticCode: finding.code,
        misraRuleId: finding.misra.ruleId,
        amendment: finding.misra.amendment,
        category: finding.misra.category,
        decidability: finding.misra.decidability,
        status: finding.status,
        ...(finding.functionName ? { functionName: finding.functionName } : {}),
      },
    });
  }

  for (const finding of report.suppressedFindings) {
    const sarifRuleId = finding.misra.ruleId;
    ensureSarifRule(rulesMap, sarifRuleId, finding.misra, "warning");

    results.push({
      ruleId: sarifRuleId,
      kind: "notApplicable",
      level: "none",
      message: {
        text: finding.message,
      },
      locations: [buildSarifLocation(finding.uri ?? defaultUri, finding.line, finding.col)],
      suppressions: [
        {
          kind: "inSource",
          status: "accepted",
          justification: finding.deviation?.justification ?? "",
        },
      ],
      properties: {
        polyspaceColor: "deviated",
        diagnosticCode: finding.code,
        misraRuleId: finding.misra.ruleId,
        amendment: finding.misra.amendment,
        category: finding.misra.category,
        decidability: finding.misra.decidability,
        status: "deviated",
        justification: finding.deviation?.justification ?? "",
      },
    });
  }

  for (const proven of report.provenChecks) {
    const sarifRuleId = proven.misra.ruleId;
    ensureSarifRule(rulesMap, sarifRuleId, proven.misra, "note");

    results.push({
      ruleId: sarifRuleId,
      kind: "pass",
      level: "none",
      message: {
        text: proven.message,
      },
      locations: [buildSarifLocation(proven.uri ?? defaultUri, proven.line, proven.col)],
      properties: {
        polyspaceColor: "green",
        diagnosticCode: proven.code,
        misraRuleId: proven.misra.ruleId,
        amendment: proven.misra.amendment,
        category: proven.misra.category,
        decidability: proven.misra.decidability,
        status: "proven_safe",
      },
    });
  }

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "ModelScript C MISRA Compliance Verifier",
            version: "0.1.0",
            informationUri: "https://modelscript.org",
            rules: Array.from(rulesMap.values()),
          },
        },
        results,
        properties: {
          polyspaceTallies: report.tallies,
          isCompliant: report.isCompliant,
          sourceSha256: report.sourceSha256,
          certificateDigest: report.certificateDigest,
          proofManifestId: report.proofManifest.manifestId,
          compositeRootHash: report.proofManifest.compositeRootHash,
        },
      },
    ],
  };
}
