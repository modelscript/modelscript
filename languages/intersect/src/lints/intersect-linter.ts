// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/intersect — Pre-flight Intersect & IxPy Reservoir Diagnostics Linter.
 *
 * Delegates base grid/PVT/completion checks (M8701-M8710) to @modelscript/eclipse
 * and enforces Intersect/IxPy field-management checks (M9201-M9206).
 */

import { lintEclipse } from "@modelscript/eclipse/lints";
import { type DiagnosticItem, IntersectErrorCode } from "../errors.js";
import type { IntersectDeck, IxfBlock } from "../types.js";

const CHECKABLE_EMPTY_KINDS = new Set([
  "MODEL_DEFINITION",
  "FIELD_MANAGEMENT",
  "RESERVOIR_MODEL",
  "SURFACE_NETWORK",
  "WELL_CONSTRAINT",
  "FM_ACTION",
]);

function walkIxfBlocks(blocks: IxfBlock[], fn: (block: IxfBlock) => void): void {
  for (const b of blocks) {
    fn(b);
    if (b.children.length > 0) {
      walkIxfBlocks(b.children, fn);
    }
  }
}

export function lintIntersect(deck: IntersectDeck): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  // 1. Run base ECLIPSE deck diagnostics unless this is a standalone .ixpy snippet
  if (!deck.isStandaloneIxpy) {
    diagnostics.push(...lintEclipse(deck.eclipse));
  }

  // 2. M9205: Unclosed or mismatched START_PYTHON / END_PYTHON block
  for (const range of deck.unclosedPythonBlocks) {
    diagnostics.push({
      code: IntersectErrorCode.IXPY_SYNTAX_MISMATCH.code,
      rule: IntersectErrorCode.IXPY_SYNTAX_MISMATCH.rule,
      severity: IntersectErrorCode.IXPY_SYNTAX_MISMATCH.severity,
      message: IntersectErrorCode.IXPY_SYNTAX_MISMATCH.message("missing matching START_PYTHON/END_PYTHON"),
      range,
    });
  }

  // 3. M9204: Empty IXF structured blocks
  walkIxfBlocks(deck.ixfBlocks, (block) => {
    if (block.isEmpty && CHECKABLE_EMPTY_KINDS.has(block.kind)) {
      diagnostics.push({
        code: IntersectErrorCode.IXF_EMPTY_BLOCK.code,
        rule: IntersectErrorCode.IXF_EMPTY_BLOCK.rule,
        severity: IntersectErrorCode.IXF_EMPTY_BLOCK.severity,
        message: IntersectErrorCode.IXF_EMPTY_BLOCK.message(block.kind, block.name),
        ...(block.range !== undefined ? { range: block.range } : {}),
      });
    }
  });

  // 4. M9201, M9202, M9203, M9206 across IxPy scripts & IXF constraints/actions
  const reportedUndefinedWells = new Set<string>();
  const reportedUndefinedGroups = new Set<string>();
  const actionsByTarget = new Map<
    string,
    {
      actionType: string;
      value?: number | string | undefined;
      range?: IntersectDeck["unclosedPythonBlocks"][number] | undefined;
    }[]
  >();

  for (const script of deck.ixpyScripts) {
    if (!deck.isStandaloneIxpy) {
      for (const wellName of script.wellRefs) {
        if (
          !deck.eclipse.wells.has(wellName) &&
          !deck.ixfWells.has(wellName) &&
          !reportedUndefinedWells.has(wellName)
        ) {
          reportedUndefinedWells.add(wellName);
          diagnostics.push({
            code: IntersectErrorCode.IXPY_UNDEFINED_WELL.code,
            rule: IntersectErrorCode.IXPY_UNDEFINED_WELL.rule,
            severity: IntersectErrorCode.IXPY_UNDEFINED_WELL.severity,
            message: IntersectErrorCode.IXPY_UNDEFINED_WELL.message(wellName),
            ...(script.range !== undefined ? { range: script.range } : {}),
          });
        }
      }

      for (const groupName of script.groupRefs) {
        if (!deck.groups.has(groupName) && !reportedUndefinedGroups.has(groupName)) {
          reportedUndefinedGroups.add(groupName);
          diagnostics.push({
            code: IntersectErrorCode.IXPY_UNDEFINED_GROUP.code,
            rule: IntersectErrorCode.IXPY_UNDEFINED_GROUP.rule,
            severity: IntersectErrorCode.IXPY_UNDEFINED_GROUP.severity,
            message: IntersectErrorCode.IXPY_UNDEFINED_GROUP.message(groupName),
            ...(script.range !== undefined ? { range: script.range } : {}),
          });
        }
      }
    }

    for (const c of script.constraints) {
      if (!deck.isStandaloneIxpy) {
        if (
          c.targetKind === "well" &&
          !deck.eclipse.wells.has(c.target) &&
          !deck.ixfWells.has(c.target) &&
          !reportedUndefinedWells.has(c.target)
        ) {
          reportedUndefinedWells.add(c.target);
          diagnostics.push({
            code: IntersectErrorCode.IXPY_UNDEFINED_WELL.code,
            rule: IntersectErrorCode.IXPY_UNDEFINED_WELL.rule,
            severity: IntersectErrorCode.IXPY_UNDEFINED_WELL.severity,
            message: IntersectErrorCode.IXPY_UNDEFINED_WELL.message(c.target),
            ...(c.range !== undefined ? { range: c.range } : {}),
          });
        } else if (c.targetKind === "group" && !deck.groups.has(c.target) && !reportedUndefinedGroups.has(c.target)) {
          reportedUndefinedGroups.add(c.target);
          diagnostics.push({
            code: IntersectErrorCode.IXPY_UNDEFINED_GROUP.code,
            rule: IntersectErrorCode.IXPY_UNDEFINED_GROUP.rule,
            severity: IntersectErrorCode.IXPY_UNDEFINED_GROUP.severity,
            message: IntersectErrorCode.IXPY_UNDEFINED_GROUP.message(c.target),
            ...(c.range !== undefined ? { range: c.range } : {}),
          });
        }
      }

      // M9203: Negative pressure/rate constraint in IxPy / WELL_CONSTRAINT
      if (!Number.isFinite(c.value) || c.value < 0) {
        diagnostics.push({
          code: IntersectErrorCode.IXPY_INVALID_CONSTRAINT.code,
          rule: IntersectErrorCode.IXPY_INVALID_CONSTRAINT.rule,
          severity: IntersectErrorCode.IXPY_INVALID_CONSTRAINT.severity,
          message: IntersectErrorCode.IXPY_INVALID_CONSTRAINT.message(c.target, c.constraintType, c.value),
          ...(c.range !== undefined ? { range: c.range } : {}),
        });
      }
    }

    for (const act of script.actions) {
      const list = actionsByTarget.get(act.target) ?? [];
      list.push({ actionType: act.actionType, value: act.value, range: act.range });
      actionsByTarget.set(act.target, list);
    }
  }

  // M9206: Conflicting FM_ACTION target
  for (const [target, acts] of actionsByTarget.entries()) {
    if (acts.length < 2) continue;
    const types = new Set(acts.map((a) => a.actionType));
    const hasOpenShutConflict = types.has("OPEN") && types.has("SHUT");
    const hasEnableDisableConflict = types.has("ENABLE") && types.has("DISABLE");
    const distinctValues = new Set(
      acts.filter((a) => a.value !== undefined).map((a) => `${a.actionType}:${String(a.value)}`),
    );

    if (
      hasOpenShutConflict ||
      hasEnableDisableConflict ||
      (types.size > 1 && acts.length > 1) ||
      distinctValues.size > 1
    ) {
      const detail = hasOpenShutConflict
        ? "conflicting OPEN and SHUT actions"
        : `multiple conflicting actions (${Array.from(types).join(" vs ")})`;
      const conflictRange = acts[acts.length - 1]?.range;
      diagnostics.push({
        code: IntersectErrorCode.CONFLICTING_FM_ACTION.code,
        rule: IntersectErrorCode.CONFLICTING_FM_ACTION.rule,
        severity: IntersectErrorCode.CONFLICTING_FM_ACTION.severity,
        message: IntersectErrorCode.CONFLICTING_FM_ACTION.message(target, detail),
        ...(conflictRange !== undefined ? { range: conflictRange } : {}),
      });
    }
  }

  return diagnostics;
}
