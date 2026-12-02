// SPDX-License-Identifier: AGPL-3.0-or-later

import { verifyC37118Formal } from "./formal/c37118-verifier.js";
import { lintC37118Config } from "./lints/index.js";
import { parseC37118 } from "./parser/c37118-parser.js";
import type { C37118Diagnostic } from "./types.js";

export interface C37118LspDiagnostic extends C37118Diagnostic {
  line?: number | undefined;
  source?: string | undefined;
}

export interface LspSymbol {
  name: string;
  detail: string;
  kind: number;
}

export function getC37118DocumentSymbols(content: string): LspSymbol[] {
  const cfg = parseC37118(content);
  return [
    ...cfg.phasors.map((p) => ({
      name: p.name,
      detail: `${p.type === "V" ? "Voltage" : "Current"} Phasor (${p.format})`,
      kind: 13,
    })),
    ...cfg.analogs.map((a) => ({
      name: a.name,
      detail: a.units ? `Analog (${a.units})` : "Analog",
      kind: 13,
    })),
  ];
}

export function getC37118Diagnostics(content: string): C37118LspDiagnostic[] {
  const items: C37118LspDiagnostic[] = lintC37118Config(parseC37118(content));

  try {
    const formal = verifyC37118Formal(content);
    for (const fd of formal.diagnostics) {
      items.push({
        code: fd.code,
        severity: fd.severity,
        message: fd.message,
        channelName: fd.channelName,
        line: fd.line,
        source: "c37118-formal",
      });
    }
  } catch {
    // Preserve lint diagnostics if formal verification fails on malformed input
  }

  return items;
}
