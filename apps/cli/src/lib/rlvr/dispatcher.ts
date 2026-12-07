// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Multi-dialect RLVR dialect detection and top-level verification dispatcher.
 */

import { isAcslB2bMigrationEnv, verifyAcslB2bSubmission } from "./acsl.js";
import { verifyGenericOrSpiceFallback } from "./generic.js";
import { isMatpowerGridEnv, verifyMatpowerGridSubmission } from "./matpower.js";
import {
  checkBuckControllerDiagnostics,
  isBuckControllerEnv,
  runBuckControllerPublicCheck,
  verifyArbitraryModelicaSubmission,
  verifyModelicaSubmission,
} from "./modelica.js";
import { runScadPublicCheck, verifyScadSubmission } from "./scad.js";
import { isSpiceActiveFilterEnv, verifySpiceActiveFilterSubmission } from "./spice.js";
import type { LoadedRlvrEnv, RlvrDiagnostic, RlvrDialect, RlvrVerdict } from "./types.js";

export function detectRlvrDialect(env: LoadedRlvrEnv): RlvrDialect {
  const modality = (env.rlvr.modality ?? "").toLowerCase();
  const langs = env.languages.map((l) => l.toLowerCase());
  const primaryFile = (env.rlvr.editableFiles[0] ?? env.main ?? "").toLowerCase();

  if (modality === "cad" || langs.includes("scad") || primaryFile.endsWith(".scad")) {
    return "scad";
  }
  if (langs.includes("modelica") || env.rlvr.kind === "control-synthesis" || primaryFile.endsWith(".mo")) {
    return "modelica";
  }
  if (
    langs.includes("spice") ||
    primaryFile.endsWith(".sp") ||
    primaryFile.endsWith(".cir") ||
    primaryFile.endsWith(".spice")
  ) {
    return "spice";
  }
  return "generic";
}

export function verifyGenericOrSpiceSubmission(
  env: LoadedRlvrEnv,
  seed: number,
  source: string,
  dialect: "spice" | "generic",
): RlvrVerdict {
  if (dialect === "spice" && isSpiceActiveFilterEnv(env)) {
    return verifySpiceActiveFilterSubmission(env, seed, source);
  }
  if (dialect === "generic" && isMatpowerGridEnv(env)) {
    return verifyMatpowerGridSubmission(env, seed, source);
  }
  return verifyGenericOrSpiceFallback(env, seed, source, dialect);
}

export function verifySubmissionForDialect(env: LoadedRlvrEnv, seed: number, source: string): RlvrVerdict {
  const dialect = detectRlvrDialect(env);
  switch (dialect) {
    case "scad":
      return verifyScadSubmission(env, seed, source);
    case "modelica":
      if (isAcslB2bMigrationEnv(env)) {
        return verifyAcslB2bSubmission(env, seed, source);
      }
      if (isBuckControllerEnv(env)) {
        return verifyModelicaSubmission(env, seed, source);
      }
      return verifyArbitraryModelicaSubmission(env, seed, source);
    case "spice":
      return verifyGenericOrSpiceSubmission(env, seed, source, "spice");
    case "generic":
      return verifyGenericOrSpiceSubmission(env, seed, source, "generic");
  }
}

export function checkDiagnosticsForDialect(
  env: LoadedRlvrEnv,
  source: string,
  seed?: number,
): { ok: boolean; diagnostics: RlvrDiagnostic[] } {
  const dialect = detectRlvrDialect(env);
  if (dialect === "modelica" && isBuckControllerEnv(env)) {
    return checkBuckControllerDiagnostics(env, source);
  }
  const verdict = verifySubmissionForDialect(env, seed ?? env.rlvr.procedural.defaultSeed, source);
  const g0 = Object.values(verdict.gates)[0];
  const g1 = Object.values(verdict.gates)[1];
  const diagnostics = [...(g0?.diagnostics ?? []), ...(g1?.diagnostics ?? [])];
  return {
    ok: Boolean(g0?.passed && (g1 ? g1.passed : true)),
    diagnostics,
  };
}

export function runPublicCheckForDialect(
  env: LoadedRlvrEnv,
  publicParams: Record<string, number>,
  source: string,
): Record<string, unknown> {
  const dialect = detectRlvrDialect(env);
  if (dialect === "modelica" && isBuckControllerEnv(env)) {
    return runBuckControllerPublicCheck(env, publicParams, source);
  }

  if (dialect === "scad") {
    return runScadPublicCheck(publicParams, source);
  }

  const diag = checkDiagnosticsForDialect(env, source);
  return { ok: diag.ok, diagnostics: diag.diagnostics };
}
