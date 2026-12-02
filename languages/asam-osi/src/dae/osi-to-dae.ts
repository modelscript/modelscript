// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct Linear-Memory DAE Arena Lowering for ASAM OSI 3.x GroundTruth Traces.
 */

import { Causality, DAEBuilder, EqKind, StringInterner, Variability, VarType } from "@modelscript/runtime";
import type { OsiTraceDocument } from "../types.js";

export interface OsiDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

function sanitizeIdent(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

/**
 * Lowers an `OsiTraceDocument` directly into a linear-memory `DAEBuilder` arena:
 * - `time` input variable
 * - Kinematic continuous state variables (`x`, `y`, `yaw`, `vx`, `vy`) and equations for each MovingObject
 */
export function lowerOsiToDae(doc: OsiTraceDocument, options?: OsiDaeOptions): DAEBuilder {
  const modelName = sanitizeIdent(options?.modelName ?? "AsamOsiScene");
  const dae = options?.builder ?? new DAEBuilder(new StringInterner(), modelName);

  const declared = new Set<string>();
  dae.addVariable("time", VarType.Real, Variability.Continuous, Causality.Input, 0.0);
  declared.add("time");

  const firstFrame = doc.frames[0];
  if (!firstFrame) return dae;

  for (const mo of firstFrame.movingObjects) {
    const isHost = firstFrame.hostVehicleId !== undefined && mo.id === firstFrame.hostVehicleId;
    const prefix = isHost ? "ego" : `obj_${mo.id}`;

    const fields: Array<[string, number]> = [
      [`${prefix}_x`, mo.base.position.x],
      [`${prefix}_y`, mo.base.position.y],
      [`${prefix}_yaw`, mo.base.orientation.yaw],
      [`${prefix}_vx`, mo.base.velocity?.x ?? 0.0],
      [`${prefix}_vy`, mo.base.velocity?.y ?? 0.0],
    ];

    for (const [name, initVal] of fields) {
      if (declared.has(name)) continue;
      declared.add(name);
      const safeVal = Number.isFinite(initVal) ? initVal : 0.0;
      dae.addVariable(name, VarType.Real, Variability.Continuous, Causality.Output, safeVal);
    }

    // der(x) = vx, der(y) = vy, simple initial bindings for yaw/vx/vy
    const xVar = dae.addNameExpr(`${prefix}_x`);
    const yVar = dae.addNameExpr(`${prefix}_y`);
    const vxVar = dae.addNameExpr(`${prefix}_vx`);
    const vyVar = dae.addNameExpr(`${prefix}_vy`);
    dae.addEquation(EqKind.Simple, dae.addDerExpr(xVar), vxVar);
    dae.addEquation(EqKind.Simple, dae.addDerExpr(yVar), vyVar);

    const vxInit = Number.isFinite(mo.base.velocity?.x ?? 0) ? (mo.base.velocity?.x ?? 0) : 0;
    const vyInit = Number.isFinite(mo.base.velocity?.y ?? 0) ? (mo.base.velocity?.y ?? 0) : 0;
    const yawInit = Number.isFinite(mo.base.orientation.yaw) ? mo.base.orientation.yaw : 0;
    dae.addEquation(EqKind.Simple, vxVar, dae.addRealLiteral(vxInit));
    dae.addEquation(EqKind.Simple, vyVar, dae.addRealLiteral(vyInit));
    dae.addEquation(EqKind.Simple, dae.addNameExpr(`${prefix}_yaw`), dae.addRealLiteral(yawInit));
  }

  return dae;
}
