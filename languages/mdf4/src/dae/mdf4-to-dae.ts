// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct Linear-Memory DAE Arena Lowering for ASAM MDF4 Measurement Files.
 */

import { Causality, DAEBuilder, EqKind, StringInterner, Variability, VarType } from "@modelscript/runtime";
import type { Mdf4Document } from "../types.js";

export interface Mdf4DaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

function sanitizeIdent(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

/**
 * Lowers an `Mdf4Document` directly into a linear-memory `DAEBuilder` arena:
 * - `time` input variable
 * - One continuous output variable per measurement value channel with initial sample equation
 */
export function lowerMdf4ToDae(doc: Mdf4Document, options?: Mdf4DaeOptions): DAEBuilder {
  const modelName = sanitizeIdent(options?.modelName ?? "Mdf4Playback");
  const dae = options?.builder ?? new DAEBuilder(new StringInterner(), modelName);

  const declared = new Set<string>();
  dae.addVariable("time", VarType.Real, Variability.Continuous, Causality.Input, 0.0);
  declared.add("time");

  for (const dg of doc.dataGroups) {
    for (const cg of dg.channelGroups) {
      for (const ch of cg.channels) {
        if (ch.channelType === "master" || ch.channelType === "virtual_master") continue;
        if (ch.dataType === "byte_array") continue;

        const safeName = sanitizeIdent(ch.name);
        if (declared.has(safeName)) continue;
        declared.add(safeName);

        const firstVal =
          ch.data?.values && ch.data.values.length > 0 && Number.isFinite(ch.data.values[0]!)
            ? ch.data.values[0]!
            : 0.0;

        dae.addVariable(safeName, VarType.Real, Variability.Continuous, Causality.Output, firstVal);
        if (ch.unit) {
          const varIdx = dae.lookupVariable(safeName);
          if (varIdx >= 0) {
            dae.setVarAttr(varIdx, "unit", dae.addStringLiteral(ch.unit));
          }
        }

        const lhs = dae.addNameExpr(safeName);
        const rhs = dae.addRealLiteral(firstVal);
        dae.addEquation(EqKind.Simple, lhs, rhs);
      }
    }
  }

  return dae;
}
