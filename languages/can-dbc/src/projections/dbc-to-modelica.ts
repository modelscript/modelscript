// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Projection from Vector CAN / CAN-FD DBC to Modelica 3.x signal-bus models.
 */

import { computeCanBusUtilization } from "../lints/dbc-linter.js";
import type { DbcDocument } from "../types.js";

export interface DbcModelicaProjectionOptions {
  modelName?: string | undefined;
}

function sanitizeIdent(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

function escapeMoString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Converts a parsed `DbcDocument` into a Modelica 3.x signal-bus `model` with
 * raw inputs, physical outputs, unit/min/max attributes, and linear scaling equations.
 */
export function dbcToModelica(doc: DbcDocument, options?: DbcModelicaProjectionOptions): string {
  const modelName = sanitizeIdent(
    options?.modelName ?? (doc.filename ? doc.filename.replace(/\.[^.]+$/, "") : "CanSignalBus"),
  );
  const bus = computeCanBusUtilization(doc);
  const lines: string[] = [
    `model ${modelName} "Generated from Vector CAN DBC (${escapeMoString(doc.filename ?? "inline.dbc")})"`,
    `  parameter Real can_baudrate = ${bus.baudrate} "CAN bus baudrate [bps]";`,
    `  parameter Real can_bus_utilization_pct = ${bus.utilizationPct.toFixed(4)} "Estimated CAN bus load [%]";`,
  ];

  const eqs: string[] = [];
  const seen = new Set<string>();

  for (const msg of doc.messages) {
    const safeMsg = sanitizeIdent(msg.name);
    lines.push(
      `  // Message ${msg.name} (ID=0x${msg.id.toString(16).toUpperCase()}, DLC=${msg.dlc}, TX=${msg.transmitter})`,
    );
    for (const sig of msg.signals) {
      const safeSig = sanitizeIdent(sig.name);
      const varName = `${safeMsg}_${safeSig}`;
      if (seen.has(varName)) continue;
      seen.add(varName);

      const rawName = `${varName}_raw`;
      const unitAttr = sig.unit ? `, unit = "${escapeMoString(sig.unit)}"` : "";
      const minAttr = Number.isFinite(sig.min) ? `, min = ${sig.min}` : "";
      const maxAttr = Number.isFinite(sig.max) ? `, max = ${sig.max}` : "";
      const comment = sig.comment ? ` "${escapeMoString(sig.comment)}"` : "";

      lines.push(`  input Real ${rawName}(start = 0.0) "Raw CAN bits for ${msg.name}.${sig.name}";`);
      lines.push(`  output Real ${varName}(start = ${sig.offset}${unitAttr}${minAttr}${maxAttr})${comment};`);
      eqs.push(`  ${varName} = ${rawName} * (${sig.factor}) + (${sig.offset});`);
    }
  }

  lines.push(`equation`);
  if (eqs.length === 0) {
    lines.push(`  // No signals declared`);
  } else {
    lines.push(...eqs);
  }
  lines.push(`end ${modelName};`);
  return lines.join("\n") + "\n";
}
