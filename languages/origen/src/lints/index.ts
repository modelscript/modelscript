// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static semantic analysis and domain linting for ORNL ORIGEN / ORIGEN2 (`ORI1001`–`ORI4002`).
 */

import { OrigenErrorCode } from "../errors.js";
import { parseOrigen } from "../parser/index.js";
import type { OrigenProgram, OrigenSpan } from "../types.js";

export interface OrigenDiagnostic {
  code: string;
  numericCode: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: OrigenSpan;
}

const DEFAULT_SPAN: OrigenSpan = {
  startOffset: 0,
  endOffset: 0,
  line: 1,
  col: 1,
  endLine: 1,
  endCol: 2,
};

/**
 * Validates an ORIGEN source string or parsed `OrigenProgram` and returns diagnostics.
 */
export function lintOrigen(textOrProgram: string | OrigenProgram): OrigenDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseOrigen(textOrProgram) : textOrProgram;
  const diags: OrigenDiagnostic[] = [];

  for (const pDiag of program.parseDiagnostics) {
    diags.push({
      code: pDiag.code,
      numericCode: pDiag.numericCode,
      rule: pDiag.rule,
      severity: pDiag.severity,
      message: pDiag.message,
      span: pDiag.span,
    });
  }

  const seenZai = new Set<number>();

  for (const nuc of program.nuclides) {
    if (seenZai.has(nuc.zai)) {
      diags.push({
        code: OrigenErrorCode.DUPLICATE_NUCLIDE.id,
        numericCode: OrigenErrorCode.DUPLICATE_NUCLIDE.code,
        rule: OrigenErrorCode.DUPLICATE_NUCLIDE.rule,
        severity: OrigenErrorCode.DUPLICATE_NUCLIDE.severity,
        message: OrigenErrorCode.DUPLICATE_NUCLIDE.message(nuc.zaiText),
        span: nuc.zaiSpan,
      });
    } else {
      seenZai.add(nuc.zai);
    }

    if (
      !Number.isInteger(nuc.zai) ||
      nuc.zai < 10010 ||
      nuc.z < 1 ||
      nuc.z > 118 ||
      nuc.a < nuc.z ||
      nuc.m < 0 ||
      nuc.m > 9
    ) {
      diags.push({
        code: OrigenErrorCode.INVALID_ZAI.id,
        numericCode: OrigenErrorCode.INVALID_ZAI.code,
        rule: OrigenErrorCode.INVALID_ZAI.rule,
        severity: OrigenErrorCode.INVALID_ZAI.severity,
        message: OrigenErrorCode.INVALID_ZAI.message(
          nuc.zaiText,
          "expected ZZAAAM integer with 1 <= Z <= 118 and A >= Z",
        ),
        span: nuc.zaiSpan,
      });
    }

    if (!Number.isFinite(nuc.amount) || nuc.amount < 0) {
      diags.push({
        code: OrigenErrorCode.NEGATIVE_CONCENTRATION.id,
        numericCode: OrigenErrorCode.NEGATIVE_CONCENTRATION.code,
        rule: OrigenErrorCode.NEGATIVE_CONCENTRATION.rule,
        severity: OrigenErrorCode.NEGATIVE_CONCENTRATION.severity,
        message: OrigenErrorCode.NEGATIVE_CONCENTRATION.message(nuc.zaiText, nuc.amount),
        span: nuc.span,
      });
    }
  }

  for (const irp of program.irradiationSteps) {
    if (!Number.isFinite(irp.time) || irp.time <= 0) {
      diags.push({
        code: OrigenErrorCode.INVALID_STEP_TIME.id,
        numericCode: OrigenErrorCode.INVALID_STEP_TIME.code,
        rule: OrigenErrorCode.INVALID_STEP_TIME.rule,
        severity: OrigenErrorCode.INVALID_STEP_TIME.severity,
        message: OrigenErrorCode.INVALID_STEP_TIME.message("IRP", irp.time),
        span: irp.span,
      });
    }
  }

  for (const dec of program.decaySteps) {
    if (!Number.isFinite(dec.time) || dec.time <= 0) {
      diags.push({
        code: OrigenErrorCode.INVALID_STEP_TIME.id,
        numericCode: OrigenErrorCode.INVALID_STEP_TIME.code,
        rule: OrigenErrorCode.INVALID_STEP_TIME.rule,
        severity: OrigenErrorCode.INVALID_STEP_TIME.severity,
        message: OrigenErrorCode.INVALID_STEP_TIME.message("DEC", dec.time),
        span: dec.span,
      });
    }
  }

  if ((program.irradiationSteps.length > 0 || program.decaySteps.length > 0) && program.nuclides.length === 0) {
    const firstStep = program.irradiationSteps[0] ?? program.decaySteps[0];
    diags.push({
      code: OrigenErrorCode.MISSING_INPUT_NUCLIDES.id,
      numericCode: OrigenErrorCode.MISSING_INPUT_NUCLIDES.code,
      rule: OrigenErrorCode.MISSING_INPUT_NUCLIDES.rule,
      severity: OrigenErrorCode.MISSING_INPUT_NUCLIDES.severity,
      message: OrigenErrorCode.MISSING_INPUT_NUCLIDES.message(),
      span: firstStep ? firstStep.span : DEFAULT_SPAN,
    });
  }

  const fallbackSpan = program.cards[program.cards.length - 1]?.span ?? DEFAULT_SPAN;

  if (!program.hasEnd) {
    diags.push({
      code: OrigenErrorCode.MISSING_END.id,
      numericCode: OrigenErrorCode.MISSING_END.code,
      rule: OrigenErrorCode.MISSING_END.rule,
      severity: OrigenErrorCode.MISSING_END.severity,
      message: OrigenErrorCode.MISSING_END.message(),
      span: fallbackSpan,
    });
  }

  if (!program.hasOut) {
    diags.push({
      code: OrigenErrorCode.MISSING_OUT.id,
      numericCode: OrigenErrorCode.MISSING_OUT.code,
      rule: OrigenErrorCode.MISSING_OUT.rule,
      severity: OrigenErrorCode.MISSING_OUT.severity,
      message: OrigenErrorCode.MISSING_OUT.message(),
      span: fallbackSpan,
    });
  }

  return diags;
}
