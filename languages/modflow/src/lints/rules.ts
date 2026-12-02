// SPDX-License-Identifier: AGPL-3.0-or-later

import { ModflowErrorCode } from "../errors.js";
import type { ModflowModel, SourceSpan } from "../types.js";

export interface ModflowDiagnostic {
  code: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  col: number;
  endLine: number;
  endCol: number;
}

function resolveSpan(span: SourceSpan | undefined, fallbackLine: number, fallbackWidth = 1): SourceSpan {
  if (span) return span;
  const line = Math.max(1, fallbackLine);
  return { line, col: 1, endLine: line, endCol: 1 + Math.max(1, fallbackWidth) };
}

export function lintModflow(model: ModflowModel): ModflowDiagnostic[] {
  const diags: ModflowDiagnostic[] = [];
  const { dis, npf, wells, rivers, chds } = model;
  const { nlay, nrow, ncol, top, botm } = dis;

  // 1. Hydraulic conductivity bounds
  if (npf.k <= 0.0) {
    const sp = resolveSpan(npf.fieldSpans?.["k"], 1, 1);
    diags.push({
      code: ModflowErrorCode.INVALID_CONDUCTIVITY.code,
      rule: ModflowErrorCode.INVALID_CONDUCTIVITY.rule,
      severity: ModflowErrorCode.INVALID_CONDUCTIVITY.severity,
      message: ModflowErrorCode.INVALID_CONDUCTIVITY.message(npf.k),
      line: sp.line,
      col: sp.col,
      endLine: sp.endLine,
      endCol: sp.endCol,
    });
  }
  if (npf.k33 <= 0.0) {
    const sp = resolveSpan(npf.fieldSpans?.["k33"], 1, 3);
    diags.push({
      code: ModflowErrorCode.INVALID_CONDUCTIVITY.code,
      rule: ModflowErrorCode.INVALID_CONDUCTIVITY.rule,
      severity: ModflowErrorCode.INVALID_CONDUCTIVITY.severity,
      message: ModflowErrorCode.INVALID_CONDUCTIVITY.message(npf.k33),
      line: sp.line,
      col: sp.col,
      endLine: sp.endLine,
      endCol: sp.endCol,
    });
  }

  // 2. Storage parameters
  if (npf.ss < 0.0) {
    const sp = resolveSpan(npf.fieldSpans?.["ss"], 1, 2);
    diags.push({
      code: ModflowErrorCode.INVALID_STORAGE.code,
      rule: ModflowErrorCode.INVALID_STORAGE.rule,
      severity: ModflowErrorCode.INVALID_STORAGE.severity,
      message: ModflowErrorCode.INVALID_STORAGE.message("SS", npf.ss),
      line: sp.line,
      col: sp.col,
      endLine: sp.endLine,
      endCol: sp.endCol,
    });
  }
  if (npf.sy < 0.0 || npf.sy > 1.0) {
    const sp = resolveSpan(npf.fieldSpans?.["sy"], 1, 2);
    diags.push({
      code: ModflowErrorCode.INVALID_STORAGE.code,
      rule: ModflowErrorCode.INVALID_STORAGE.rule,
      severity: ModflowErrorCode.INVALID_STORAGE.severity,
      message: ModflowErrorCode.INVALID_STORAGE.message("SY", npf.sy),
      line: sp.line,
      col: sp.col,
      endLine: sp.endLine,
      endCol: sp.endCol,
    });
  }

  // 3. Layer elevation inversions
  for (let l = 1; l <= nlay; l++) {
    const zTop = l === 1 ? top : (botm[l - 2] ?? top);
    const zBot = botm[l - 1] ?? zTop;
    if (zBot >= zTop) {
      const sp = resolveSpan(
        dis.fieldSpans?.[`botm:${l}`] ?? dis.fieldSpans?.["botm"] ?? dis.fieldSpans?.["top"],
        1,
        4,
      );
      diags.push({
        code: ModflowErrorCode.LAYER_ELEVATION_INVERSION.code,
        rule: ModflowErrorCode.LAYER_ELEVATION_INVERSION.rule,
        severity: ModflowErrorCode.LAYER_ELEVATION_INVERSION.severity,
        message: ModflowErrorCode.LAYER_ELEVATION_INVERSION.message(l, zTop, zBot),
        line: sp.line,
        col: sp.col,
        endLine: sp.endLine,
        endCol: sp.endCol,
      });
    }
  }

  // 4. Well cell bounds
  for (const w of wells) {
    const { layer, row, col } = w.cell;
    if (layer < 1 || layer > nlay || row < 1 || row > nrow || col < 1 || col > ncol) {
      const sp = resolveSpan(w.span, w.line ?? 1, w.name?.length ?? 4);
      diags.push({
        code: ModflowErrorCode.CELL_OUT_OF_BOUNDS.code,
        rule: ModflowErrorCode.CELL_OUT_OF_BOUNDS.rule,
        severity: ModflowErrorCode.CELL_OUT_OF_BOUNDS.severity,
        message: ModflowErrorCode.CELL_OUT_OF_BOUNDS.message(layer, row, col, nlay, nrow, ncol),
        line: sp.line,
        col: sp.col,
        endLine: sp.endLine,
        endCol: sp.endCol,
      });
    }
  }

  // 5. River stage vs botm and cell bounds
  for (const r of rivers) {
    const { layer, row, col } = r.cell;
    if (layer < 1 || layer > nlay || row < 1 || row > nrow || col < 1 || col > ncol) {
      const sp = resolveSpan(r.span, r.line ?? 1, 3);
      diags.push({
        code: ModflowErrorCode.CELL_OUT_OF_BOUNDS.code,
        rule: ModflowErrorCode.CELL_OUT_OF_BOUNDS.rule,
        severity: ModflowErrorCode.CELL_OUT_OF_BOUNDS.severity,
        message: ModflowErrorCode.CELL_OUT_OF_BOUNDS.message(layer, row, col, nlay, nrow, ncol),
        line: sp.line,
        col: sp.col,
        endLine: sp.endLine,
        endCol: sp.endCol,
      });
    }
    if (r.stage < r.rbot) {
      const sp = resolveSpan(r.span, r.line ?? 1, 3);
      diags.push({
        code: ModflowErrorCode.RIVER_STAGE_BELOW_BOTM.code,
        rule: ModflowErrorCode.RIVER_STAGE_BELOW_BOTM.rule,
        severity: ModflowErrorCode.RIVER_STAGE_BELOW_BOTM.severity,
        message: ModflowErrorCode.RIVER_STAGE_BELOW_BOTM.message(r.stage, r.rbot),
        line: sp.line,
        col: sp.col,
        endLine: sp.endLine,
        endCol: sp.endCol,
      });
    }
  }

  // 6. CHD cell bounds
  for (const chd of chds) {
    const { layer, row, col } = chd.cell;
    if (layer < 1 || layer > nlay || row < 1 || row > nrow || col < 1 || col > ncol) {
      const sp = resolveSpan(chd.span, chd.line ?? 1, 3);
      diags.push({
        code: ModflowErrorCode.CELL_OUT_OF_BOUNDS.code,
        rule: ModflowErrorCode.CELL_OUT_OF_BOUNDS.rule,
        severity: ModflowErrorCode.CELL_OUT_OF_BOUNDS.severity,
        message: ModflowErrorCode.CELL_OUT_OF_BOUNDS.message(layer, row, col, nlay, nrow, ncol),
        line: sp.line,
        col: sp.col,
        endLine: sp.endLine,
        endCol: sp.endCol,
      });
    }
  }

  return diags;
}
