// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Structural Domain Linter for `@modelscript/sap` (SAP1001–SAP4002).
 */

import { SapErrorCode, type SapDiagnosticSeverity } from "../errors.js";
import { parseSap } from "../parser/index.js";
import type { SapJoint, SapProgram, SapSpan } from "../types.js";

export { SapErrorCode, type SapDiagnosticSeverity };

export interface SapDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: SapDiagnosticSeverity;
  message: string;
  span: SapSpan;
}

function makeDiag(
  entry: { code: number; id: string; rule: string; severity: SapDiagnosticSeverity },
  message: string,
  span: SapSpan,
): SapDiagnostic {
  return {
    code: entry.code,
    id: entry.id,
    rule: entry.rule,
    severity: entry.severity,
    message,
    span,
  };
}

function defaultSpan(): SapSpan {
  return { startOffset: 0, endOffset: 0, line: 1, col: 1 };
}

/**
 * Lints a UC Berkeley SAP IV / SAP2000 source string or parsed {@link SapProgram}.
 */
export function lintSap(textOrProgram: string | SapProgram): SapDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseSap(textOrProgram) : textOrProgram;
  const diagnostics: SapDiagnostic[] = [];

  for (const pd of program.parseDiagnostics) {
    const entry =
      pd.code === SapErrorCode.UNTERMINATED_STRING.id ? SapErrorCode.UNTERMINATED_STRING : SapErrorCode.SYNTAX_ERROR;
    diagnostics.push(makeDiag(entry, pd.message, pd.span));
  }

  if (
    program.joints.length === 0 &&
    program.frames.length === 0 &&
    program.materials.length === 0 &&
    program.classicCards.length === 0 &&
    program.parseDiagnostics.length === 0
  ) {
    diagnostics.push(makeDiag(SapErrorCode.EMPTY_MODEL, SapErrorCode.EMPTY_MODEL.message(), defaultSpan()));
  }

  if (program.tables.length > 0 && !program.hasEndTableData) {
    const lastTable = program.tables[program.tables.length - 1];
    diagnostics.push(
      makeDiag(
        SapErrorCode.MISSING_END_TABLE_DATA,
        SapErrorCode.MISSING_END_TABLE_DATA.message(),
        lastTable ? lastTable.span : defaultSpan(),
      ),
    );
  }

  // Duplicate & map collection for joints
  const jointMap = new Map<string, SapJoint>();
  for (const joint of program.joints) {
    if (jointMap.has(joint.id)) {
      diagnostics.push(
        makeDiag(SapErrorCode.DUPLICATE_JOINT, SapErrorCode.DUPLICATE_JOINT.message(joint.id), joint.span),
      );
    } else {
      jointMap.set(joint.id, joint);
    }
  }

  // Duplicate frames & connectivity / geometry checks
  const frameIds = new Set<string>();
  for (const frame of program.frames) {
    if (frameIds.has(frame.id)) {
      diagnostics.push(
        makeDiag(SapErrorCode.DUPLICATE_FRAME, SapErrorCode.DUPLICATE_FRAME.message(frame.id), frame.span),
      );
    } else {
      frameIds.add(frame.id);
    }

    const jointI = jointMap.get(frame.jointI);
    const jointJ = jointMap.get(frame.jointJ);

    if (!jointI) {
      diagnostics.push(
        makeDiag(
          SapErrorCode.UNDEFINED_JOINT,
          SapErrorCode.UNDEFINED_JOINT.message(frame.jointI, `CONNECTIVITY - FRAME (Frame=${frame.id}, JointI)`),
          frame.span,
        ),
      );
    }
    if (!jointJ) {
      diagnostics.push(
        makeDiag(
          SapErrorCode.UNDEFINED_JOINT,
          SapErrorCode.UNDEFINED_JOINT.message(frame.jointJ, `CONNECTIVITY - FRAME (Frame=${frame.id}, JointJ)`),
          frame.span,
        ),
      );
    }

    if (frame.jointI === frame.jointJ) {
      diagnostics.push(
        makeDiag(
          SapErrorCode.DEGENERATE_FRAME_ELEMENT,
          SapErrorCode.DEGENERATE_FRAME_ELEMENT.message(frame.id, frame.jointI),
          frame.span,
        ),
      );
    } else if (jointI && jointJ) {
      const dx = jointJ.x - jointI.x;
      const dy = jointJ.y - jointI.y;
      const dz = jointJ.z - jointI.z;
      const length = Math.hypot(dx, dy, dz);
      if (length === 0) {
        diagnostics.push(
          makeDiag(
            SapErrorCode.ZERO_LENGTH_FRAME,
            SapErrorCode.ZERO_LENGTH_FRAME.message(frame.id, frame.jointI, frame.jointJ),
            frame.span,
          ),
        );
      }
    }
  }

  // Materials validation
  const materialNames = new Set<string>();
  for (const mat of program.materials) {
    if (materialNames.has(mat.name)) {
      diagnostics.push(
        makeDiag(SapErrorCode.DUPLICATE_MATERIAL, SapErrorCode.DUPLICATE_MATERIAL.message(mat.name), mat.span),
      );
    } else {
      materialNames.add(mat.name);
    }

    if (mat.e1 <= 0 || !Number.isFinite(mat.e1)) {
      diagnostics.push(
        makeDiag(
          SapErrorCode.INVALID_ELASTIC_MODULUS,
          SapErrorCode.INVALID_ELASTIC_MODULUS.message(mat.name, mat.e1),
          mat.span,
        ),
      );
    }

    if (mat.u12 !== undefined && (mat.u12 <= -1.0 || mat.u12 >= 0.5 || !Number.isFinite(mat.u12))) {
      diagnostics.push(
        makeDiag(
          SapErrorCode.INVALID_POISSON_RATIO,
          SapErrorCode.INVALID_POISSON_RATIO.message(mat.name, mat.u12),
          mat.span,
        ),
      );
    }
  }

  // Load patterns duplicate check
  const loadPatNames = new Set<string>();
  for (const lp of program.loadPatterns) {
    if (loadPatNames.has(lp.name)) {
      diagnostics.push(
        makeDiag(SapErrorCode.DUPLICATE_LOAD_PATTERN, SapErrorCode.DUPLICATE_LOAD_PATTERN.message(lp.name), lp.span),
      );
    } else {
      loadPatNames.add(lp.name);
    }
  }

  // Nodal loads joint existence check
  for (const load of program.nodalLoads) {
    if (!jointMap.has(load.joint)) {
      diagnostics.push(
        makeDiag(
          SapErrorCode.UNDEFINED_JOINT,
          SapErrorCode.UNDEFINED_JOINT.message(load.joint, `JOINT LOADS - FORCE (LoadPat=${load.loadPat})`),
          load.span,
        ),
      );
    }
  }

  return diagnostics;
}
