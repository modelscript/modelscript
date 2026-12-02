// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintGensysModel } from "./lints/index.js";
import { parseGensysDeck } from "./parser/index.js";
import type { GensysModel } from "./types.js";

import {
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
  LspSymbolKind,
  type LspDiagnostic as RuntimeLspDiagnostic,
} from "@modelscript/runtime";

export interface LspDiagnosticRelatedInformation {
  message: string;
  uri?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface LspDiagnostic extends RuntimeLspDiagnostic {
  rule?: string | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?: LspDiagnosticRelatedInformation[] | undefined;
}

export { LspSymbolKind, type LspDocumentSymbol, type LspHover, type LspPosition, type LspRange };

function firstNonEmptyLineSpan(text: string): LspRange {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmedEnd = line.trimEnd().length;
    const firstNonWs = line.search(/\S/);
    if (firstNonWs >= 0 && trimmedEnd > firstNonWs) {
      return {
        start: { line: i, character: firstNonWs },
        end: { line: i, character: trimmedEnd },
      };
    }
  }
  const firstLineLen = lines[0]?.length ?? 1;
  return {
    start: { line: 0, character: 0 },
    end: { line: 0, character: Math.max(1, firstLineLen) },
  };
}

function findLineAndCol(text: string, searchPattern: string): LspRange {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = line.indexOf(searchPattern);
    if (match >= 0) {
      return {
        start: { line: i, character: match },
        end: { line: i, character: match + searchPattern.length },
      };
    }
  }
  return firstNonEmptyLineSpan(text);
}

/**
 * Extracts hierarchical DocumentSymbols from a GENSYS vehicle deck (.calc, .sub, .run, .ins).
 */
export function getGensysDocumentSymbols(content: string): LspDocumentSymbol[] {
  let model: GensysModel;
  try {
    model = parseGensysDeck(content, "GensysModel");
  } catch {
    return [];
  }

  const symbols: LspDocumentSymbol[] = [];

  // Bodies (Carbody, Bogies)
  for (const [name, body] of model.bodies.entries()) {
    const range = findLineAndCol(content, name);
    symbols.push({
      name,
      detail: `mass: ${body.mass} kg, J=[${body.inertia.jx}, ${body.inertia.jy}, ${body.inertia.jz}]`,
      kind: LspSymbolKind.Class,
      range,
      selectionRange: range,
    });
  }

  // Wheelsets
  for (const [name, ws] of model.wheelsets.entries()) {
    const range = findLineAndCol(content, name);
    symbols.push({
      name,
      detail: `wheelset: r=${ws.wheelRadius}m, conicity=${ws.conicity}, gauge=${ws.gauge}m`,
      kind: LspSymbolKind.Struct,
      range,
      selectionRange: range,
    });
  }

  // Couplings (Primary and Secondary Springs/Dampers)
  for (const [name, s] of model.couplings.entries()) {
    const range = findLineAndCol(content, name);
    symbols.push({
      name,
      detail: `spring: ${s.body1} <-> ${s.body2}, kz=${s.stiffness.z} N/m`,
      kind: LspSymbolKind.Field,
      range,
      selectionRange: range,
    });
  }

  // Subsystems
  for (const sub of model.subsystems) {
    const range = findLineAndCol(content, sub);
    symbols.push({
      name: sub,
      detail: "subsystem definition",
      kind: LspSymbolKind.Module,
      range,
      selectionRange: range,
    });
  }

  return symbols;
}

/**
 * Evaluates Markdown Hover documentation for GENSYS vehicle cards and keywords.
 */
export function getGensysHover(content: string, offset: number): LspHover | null {
  if (offset < 0 || offset >= content.length) return null;

  // Extract word at offset
  let start = offset;
  while (start > 0 && /[A-Za-z0-9_:-]/.test(content[start - 1]!)) {
    start--;
  }
  let end = offset;
  while (end < content.length && /[A-Za-z0-9_:-]/.test(content[end]!)) {
    end++;
  }
  const word = content.slice(start, end).trim();
  if (!word) return null;

  let model: GensysModel;
  try {
    model = parseGensysDeck(content, "GensysModel");
  } catch {
    return null;
  }

  // Check bodies
  if (model.bodies.has(word)) {
    const b = model.bodies.get(word)!;
    return {
      contents: {
        kind: "markdown",
        value: [
          `### GENSYS Vehicle Body \`${word}\``,
          `**Mass:** \`${b.mass} kg\``,
          `**Moments of Inertia:** \`Jx=${b.inertia.jx}, Jy=${b.inertia.jy}, Jz=${b.inertia.jz} kg·m²\``,
          `**Initial CG Position:** \`(${b.position.x}, ${b.position.y}, ${b.position.z}) m\``,
        ].join("\n\n"),
      },
    };
  }

  // Check wheelsets
  if (model.wheelsets.has(word)) {
    const ws = model.wheelsets.get(word)!;
    return {
      contents: {
        kind: "markdown",
        value: [
          `### GENSYS Wheelset \`${word}\``,
          `**Mass:** \`${ws.mass} kg\``,
          `**Track Gauge:** \`${ws.gauge} m\``,
          `**Nominal Rolling Radius:** \`${ws.wheelRadius} m\``,
          `**Equivalent Conicity (λ):** \`${ws.conicity}\``,
          ws.profile ? `**Tread Profile:** \`${ws.profile}\`` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
    };
  }

  // Check couplings / springs
  if (model.couplings.has(word)) {
    const c = model.couplings.get(word)!;
    return {
      contents: {
        kind: "markdown",
        value: [
          `### GENSYS Suspension Element \`${word}\``,
          `**Type:** \`${c.type}\``,
          `**Coupled Bodies:** \`${c.body1} <---> ${c.body2}\``,
          `**Stiffness (k):** \`[${c.stiffness.x}, ${c.stiffness.y}, ${c.stiffness.z}] N/m\``,
          `**Damping (c):** \`[${c.damping.x}, ${c.damping.y}, ${c.damping.z}] N·s/m\``,
        ].join("\n\n"),
      },
    };
  }

  // Check simulation operating commands
  const lowerWord = word.toLowerCase();
  if (lowerWord === "speed" && model.simulationConfig?.speed !== undefined) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### GENSYS Operating Speed`,
          `**Vehicle Velocity:** \`${model.simulationConfig.speed} m/s\` (\`${(model.simulationConfig.speed * 3.6).toFixed(1)} km/h\`)`,
        ].join("\n\n"),
      },
    };
  }

  return null;
}

/**
 * Validates a GENSYS vehicle deck and produces LSP Diagnostics.
 */
export function validateGensys(content: string): LspDiagnostic[] {
  let model: GensysModel;
  try {
    model = parseGensysDeck(content, "GensysModel");
  } catch (err: unknown) {
    return [
      {
        range: firstNonEmptyLineSpan(content),
        severity: 1,
        code: "M1001",
        rule: "syntax-error",
        source: "gensys",
        message: `GENSYS Parse Error: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }

  const diags = lintGensysModel(model);
  return diags.map((d) => {
    const match = d.message.match(/'([^']+)'/);
    const identifier = match ? match[1]! : "";
    const range = identifier ? findLineAndCol(content, identifier) : firstNonEmptyLineSpan(content);
    return {
      range,
      severity: d.severity === "error" ? 1 : 2,
      code: d.code,
      source: "gensys",
      message: d.message,
      ...(d.rule !== undefined ? { rule: d.rule } : {}),
      ...(d.tags !== undefined && d.tags.length > 0 ? { tags: d.tags } : {}),
      ...(d.relatedInformation !== undefined && d.relatedInformation.length > 0
        ? { relatedInformation: d.relatedInformation }
        : {}),
    };
  });
}
