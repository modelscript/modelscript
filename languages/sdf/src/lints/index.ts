// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Linter for IEEE 1497 Standard Delay Format (SDF).
 */

import { SdfErrorCode, type SdfDiagnosticTag, type SdfRelatedLocation } from "../errors.js";
import { parseSdf } from "../parser/index.js";
import type { SdfDelayTriple, SdfProgram, SdfSpan } from "../types.js";

export interface SdfDiagnostic {
  code: string;
  numericCode: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: SdfSpan;
  tags?: SdfDiagnosticTag[] | undefined;
  relatedInformation?: SdfRelatedLocation[] | undefined;
}

function validateDelayTriple(
  triple: SdfDelayTriple,
  context: string,
  checkNegative: boolean,
  diagnostics: SdfDiagnostic[],
): void {
  const { min, typ, max, raw, span } = triple;

  if (min !== null && typ !== null && min > typ) {
    diagnostics.push({
      code: SdfErrorCode.INVALID_DELAY_TRIPLE.id,
      numericCode: SdfErrorCode.INVALID_DELAY_TRIPLE.code,
      rule: SdfErrorCode.INVALID_DELAY_TRIPLE.rule,
      severity: SdfErrorCode.INVALID_DELAY_TRIPLE.severity,
      message: SdfErrorCode.INVALID_DELAY_TRIPLE.message(raw, `min (${min}) exceeds typ (${typ})`),
      span,
    });
  } else if (typ !== null && max !== null && typ > max) {
    diagnostics.push({
      code: SdfErrorCode.INVALID_DELAY_TRIPLE.id,
      numericCode: SdfErrorCode.INVALID_DELAY_TRIPLE.code,
      rule: SdfErrorCode.INVALID_DELAY_TRIPLE.rule,
      severity: SdfErrorCode.INVALID_DELAY_TRIPLE.severity,
      message: SdfErrorCode.INVALID_DELAY_TRIPLE.message(raw, `typ (${typ}) exceeds max (${max})`),
      span,
    });
  } else if (min !== null && max !== null && min > max) {
    diagnostics.push({
      code: SdfErrorCode.INVALID_DELAY_TRIPLE.id,
      numericCode: SdfErrorCode.INVALID_DELAY_TRIPLE.code,
      rule: SdfErrorCode.INVALID_DELAY_TRIPLE.rule,
      severity: SdfErrorCode.INVALID_DELAY_TRIPLE.severity,
      message: SdfErrorCode.INVALID_DELAY_TRIPLE.message(raw, `min (${min}) exceeds max (${max})`),
      span,
    });
  }

  if (checkNegative) {
    const negVal = min !== null && min < 0 ? min : typ !== null && typ < 0 ? typ : max !== null && max < 0 ? max : null;
    if (negVal !== null) {
      diagnostics.push({
        code: SdfErrorCode.NEGATIVE_DELAY.id,
        numericCode: SdfErrorCode.NEGATIVE_DELAY.code,
        rule: SdfErrorCode.NEGATIVE_DELAY.rule,
        severity: SdfErrorCode.NEGATIVE_DELAY.severity,
        message: SdfErrorCode.NEGATIVE_DELAY.message(context, negVal),
        span,
      });
    }
  }
}

/**
 * Validates an SDF source string or parsed {@link SdfProgram} and returns domain diagnostics.
 */
export function lintSdf(textOrProgram: string | SdfProgram): SdfDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseSdf(textOrProgram) : textOrProgram;
  const diagnostics: SdfDiagnostic[] = [];

  for (const pd of program.parseDiagnostics) {
    diagnostics.push({
      code: pd.code,
      numericCode: pd.numericCode,
      rule: pd.rule,
      severity: pd.severity,
      message: pd.message,
      span: pd.span,
    });
  }

  if (program.cells.length > 0 && !program.header.timescale && !program.header.invalidTimescaleRaw) {
    diagnostics.push({
      code: SdfErrorCode.MISSING_TIMESCALE.id,
      numericCode: SdfErrorCode.MISSING_TIMESCALE.code,
      rule: SdfErrorCode.MISSING_TIMESCALE.rule,
      severity: SdfErrorCode.MISSING_TIMESCALE.severity,
      message: SdfErrorCode.MISSING_TIMESCALE.message(),
      span: program.span,
    });
  }

  const seenInstances = new Map<string, SdfSpan>();

  for (const cell of program.cells) {
    const instLabel = cell.instance ?? cell.cellType ?? "anonymous_cell";

    if (!cell.cellType || cell.cellType.trim().length === 0) {
      diagnostics.push({
        code: SdfErrorCode.MISSING_CELLTYPE.id,
        numericCode: SdfErrorCode.MISSING_CELLTYPE.code,
        rule: SdfErrorCode.MISSING_CELLTYPE.rule,
        severity: SdfErrorCode.MISSING_CELLTYPE.severity,
        message: SdfErrorCode.MISSING_CELLTYPE.message(instLabel),
        span: cell.span,
      });
    }

    if (cell.instance && cell.instance !== "*") {
      const prevSpan = seenInstances.get(cell.instance);
      if (prevSpan) {
        diagnostics.push({
          code: SdfErrorCode.DUPLICATE_INSTANCE.id,
          numericCode: SdfErrorCode.DUPLICATE_INSTANCE.code,
          rule: SdfErrorCode.DUPLICATE_INSTANCE.rule,
          severity: SdfErrorCode.DUPLICATE_INSTANCE.severity,
          message: SdfErrorCode.DUPLICATE_INSTANCE.message(cell.instance),
          span: cell.instanceSpan ?? cell.span,
          relatedInformation: [
            {
              message: `Previous CELL '${cell.instance}' declaration`,
              uri: program.uri,
              startOffset: prevSpan.startOffset,
              endOffset: prevSpan.endOffset,
              line: prevSpan.line,
              col: prevSpan.col,
              endLine: prevSpan.endLine,
              endCol: prevSpan.endCol,
            },
          ],
        });
      } else {
        seenInstances.set(cell.instance, cell.instanceSpan ?? cell.span);
      }
    }

    if (cell.delays.length === 0 && cell.timingChecks.length === 0) {
      diagnostics.push({
        code: SdfErrorCode.EMPTY_CELL.id,
        numericCode: SdfErrorCode.EMPTY_CELL.code,
        rule: SdfErrorCode.EMPTY_CELL.rule,
        severity: SdfErrorCode.EMPTY_CELL.severity,
        message: SdfErrorCode.EMPTY_CELL.message(instLabel),
        span: cell.span,
      });
    }

    for (const block of cell.delays) {
      for (const spec of block.specs) {
        const ctxName =
          spec.kind === "IOPATH"
            ? `${instLabel}:${spec.inputPort.name}->${spec.outputPort.name}`
            : spec.kind === "INTERCONNECT"
              ? `${instLabel}:${spec.fromPort.name}->${spec.toPort.name}`
              : spec.kind === "PORT"
                ? `${instLabel}:${spec.port.name}`
                : instLabel;
        for (const triple of spec.delays) {
          validateDelayTriple(triple, ctxName, true, diagnostics);
        }
      }
    }

    for (const chk of cell.timingChecks) {
      const ctxName = `${instLabel}:${chk.kind}(${chk.dataPort.name})`;
      for (const limit of chk.limits) {
        validateDelayTriple(limit, ctxName, false, diagnostics);
      }
    }
  }

  return diagnostics;
}
