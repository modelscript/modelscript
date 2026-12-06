// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Domain Linter for MIT ICES STRUDL / GT STRUDL (`@modelscript/strudl`).
 *
 * Implements diagnostic rules STR1001–STR4002 covering syntax errors, duplicate
 * joints/members, undefined joint/member references, material constant validity,
 * degenerate zero-length members, support presence, and deck termination.
 */

import { StrudlErrorCode, type StrudlDiagnosticSeverity } from "../errors.js";
import { parseStrudl } from "../parser/index.js";
import type { StrudlJoint, StrudlProgram, StrudlSpan } from "../types.js";

export interface StrudlDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: StrudlDiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  startOffset: number;
  endOffset: number;
}

function makeDiag(
  entry: {
    code: number;
    id: string;
    rule: string;
    severity: StrudlDiagnosticSeverity;
  },
  message: string,
  span?: StrudlSpan | undefined,
): StrudlDiagnostic {
  return {
    code: entry.code,
    id: entry.id,
    rule: entry.rule,
    severity: entry.severity,
    message,
    line: span?.line ?? 1,
    column: span?.col ?? 1,
    ...(span?.endLine !== undefined ? { endLine: span.endLine } : {}),
    ...(span?.endCol !== undefined ? { endColumn: span.endCol } : {}),
    startOffset: span?.startOffset ?? 0,
    endOffset: span?.endOffset ?? 0,
  };
}

/**
 * Runs all structural and semantic lint checks on raw STRUDL text or a parsed `StrudlProgram`.
 */
export function lintStrudl(textOrProgram: string | StrudlProgram): StrudlDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseStrudl(textOrProgram) : textOrProgram;
  const diags: StrudlDiagnostic[] = [];

  // 1. Propagate parser diagnostics (STR1001)
  for (const err of program.parseDiagnostics) {
    diags.push(makeDiag(StrudlErrorCode.SYNTAX_ERROR, err.message, err.span));
  }

  // 2. Duplicate joints (STR2001)
  const jointMap = new Map<string, StrudlJoint>();
  for (const joint of program.joints) {
    if (jointMap.has(joint.id)) {
      diags.push(
        makeDiag(StrudlErrorCode.DUPLICATE_JOINT, StrudlErrorCode.DUPLICATE_JOINT.message(joint.id), joint.span),
      );
    } else {
      jointMap.set(joint.id, joint);
    }
  }

  // 3. Duplicate members (STR2002), undefined incidence joints (STR2003), degenerate members (STR3002)
  const memberIds = new Set<string>();
  for (const member of program.members) {
    if (memberIds.has(member.id)) {
      diags.push(
        makeDiag(StrudlErrorCode.DUPLICATE_MEMBER, StrudlErrorCode.DUPLICATE_MEMBER.message(member.id), member.span),
      );
    } else {
      memberIds.add(member.id);
    }

    const startJoint = jointMap.get(member.startJoint);
    const endJoint = jointMap.get(member.endJoint);

    if (!startJoint) {
      diags.push(
        makeDiag(
          StrudlErrorCode.UNDEFINED_JOINT,
          StrudlErrorCode.UNDEFINED_JOINT.message(member.startJoint, `MEMBER INCIDENCES '${member.id}'`),
          member.span,
        ),
      );
    }
    if (!endJoint) {
      diags.push(
        makeDiag(
          StrudlErrorCode.UNDEFINED_JOINT,
          StrudlErrorCode.UNDEFINED_JOINT.message(member.endJoint, `MEMBER INCIDENCES '${member.id}'`),
          member.span,
        ),
      );
    }

    if (member.startJoint === member.endJoint) {
      diags.push(
        makeDiag(
          StrudlErrorCode.DEGENERATE_MEMBER,
          StrudlErrorCode.DEGENERATE_MEMBER.message(member.id, `start and end joint are both '${member.startJoint}'`),
          member.span,
        ),
      );
    } else if (startJoint && endJoint) {
      const dx = endJoint.x - startJoint.x;
      const dy = endJoint.y - startJoint.y;
      const dz = endJoint.z - startJoint.z;
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (len <= 1e-12) {
        diags.push(
          makeDiag(
            StrudlErrorCode.DEGENERATE_MEMBER,
            StrudlErrorCode.DEGENERATE_MEMBER.message(
              member.id,
              `joints '${member.startJoint}' and '${member.endJoint}' share identical coordinates`,
            ),
            member.span,
          ),
        );
      }
    }
  }

  // 4. Undefined joints in JOINT RELEASES (STR2003)
  for (const rel of program.jointReleases) {
    if (!jointMap.has(rel.jointId)) {
      diags.push(
        makeDiag(
          StrudlErrorCode.UNDEFINED_JOINT,
          StrudlErrorCode.UNDEFINED_JOINT.message(rel.jointId, "JOINT RELEASES"),
          rel.span,
        ),
      );
    }
  }

  // 5. Undefined members in MEMBER PROPERTIES (STR2004)
  for (const prop of program.memberProperties) {
    for (const mid of prop.memberIds) {
      if (mid.toUpperCase() !== "ALL" && !memberIds.has(mid)) {
        diags.push(
          makeDiag(
            StrudlErrorCode.UNDEFINED_MEMBER,
            StrudlErrorCode.UNDEFINED_MEMBER.message(mid, "MEMBER PROPERTIES"),
            prop.span,
          ),
        );
      }
    }
  }

  // 6. Undefined joints/members in LOADING cases (STR2003, STR2004)
  for (const loading of program.loadings) {
    for (const jLoad of loading.jointLoads) {
      if (!jointMap.has(jLoad.jointId)) {
        diags.push(
          makeDiag(
            StrudlErrorCode.UNDEFINED_JOINT,
            StrudlErrorCode.UNDEFINED_JOINT.message(jLoad.jointId, `LOADING '${loading.id}' JOINT LOADS`),
            jLoad.span,
          ),
        );
      }
    }
    for (const mLoad of loading.memberLoads) {
      if (mLoad.memberId.toUpperCase() !== "ALL" && !memberIds.has(mLoad.memberId)) {
        diags.push(
          makeDiag(
            StrudlErrorCode.UNDEFINED_MEMBER,
            StrudlErrorCode.UNDEFINED_MEMBER.message(mLoad.memberId, `LOADING '${loading.id}' MEMBER LOADS`),
            mLoad.span,
          ),
        );
      }
    }
  }

  // 7. Material constant positivity (STR3001)
  for (const c of program.constants) {
    if ((c.name === "E" || c.name === "G" || c.name === "DENSITY") && c.value <= 0) {
      diags.push(
        makeDiag(
          StrudlErrorCode.INVALID_MATERIAL_CONSTANT,
          StrudlErrorCode.INVALID_MATERIAL_CONSTANT.message(c.name, c.value),
          c.span,
        ),
      );
    }
  }

  // 8. Check for structural supports when joints & members exist (STR3003)
  if (program.joints.length > 0 && program.members.length > 0) {
    const hasSupport = program.joints.some((j) => j.isSupport);
    if (!hasSupport) {
      diags.push(makeDiag(StrudlErrorCode.NO_SUPPORTS, StrudlErrorCode.NO_SUPPORTS.message(), program.joints[0]?.span));
    }
  }

  // 9. Missing STIFFNESS ANALYSIS / FINISH warnings (STR4002, STR4001)
  if (program.joints.length > 0 && !program.hasStiffnessAnalysis) {
    diags.push(makeDiag(StrudlErrorCode.MISSING_ANALYSIS, StrudlErrorCode.MISSING_ANALYSIS.message()));
  }

  if (!program.hasFinish) {
    diags.push(makeDiag(StrudlErrorCode.MISSING_FINISH, StrudlErrorCode.MISSING_FINISH.message()));
  }

  return diags;
}
