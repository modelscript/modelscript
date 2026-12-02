// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct Linear-Memory DAE Arena Lowering for MCAP / ROS 2 Recordings.
 */

import { Causality, DAEBuilder, EqKind, StringInterner, Variability, VarType } from "@modelscript/runtime";
import { extractTrajectoryTrace } from "../parser/mcap-parser.js";
import type { McapDocument, McapTopicMap } from "../types.js";

export interface McapDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
  topicMap?: McapTopicMap | undefined;
}

function sanitizeIdent(raw: string): string {
  const trimmed = raw.replace(/^\/+/, "");
  const cleaned = trimmed.replace(/[^a-zA-Z0-9_]/g, "_");
  if (!cleaned) return "signal";
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

/**
 * Lowers decoded numeric signals from an `McapDocument` directly into a linear-memory
 * `DAEBuilder` arena (`time` input variable + continuous output variable per signal).
 */
export function lowerMcapToDae(doc: McapDocument, options?: McapDaeOptions): DAEBuilder {
  const modelName = sanitizeIdent(options?.modelName ?? "McapPlayback");
  const dae = options?.builder ?? new DAEBuilder(new StringInterner(), modelName);

  const declared = new Set<string>();
  dae.addVariable("time", VarType.Real, Variability.Continuous, Causality.Input, 0.0);
  declared.add("time");

  const trace = extractTrajectoryTrace(doc, options?.topicMap);
  for (const [sigName, values] of Object.entries(trace.signals)) {
    const safeName = sanitizeIdent(sigName);
    if (declared.has(safeName)) continue;
    declared.add(safeName);

    const firstVal = values.length > 0 && Number.isFinite(values[0]!) ? values[0]! : 0.0;
    dae.addVariable(safeName, VarType.Real, Variability.Continuous, Causality.Output, firstVal);
    const lhs = dae.addNameExpr(safeName);
    const rhs = dae.addRealLiteral(firstVal);
    dae.addEquation(EqKind.Simple, lhs, rhs);
  }

  return dae;
}
