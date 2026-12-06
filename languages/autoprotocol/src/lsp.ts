// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/autoprotocol — Language Server Protocol (LSP) Services.
 */

import { lowerAutoprotocolToDae } from "./dae/autoprotocol-to-dae.js";
import { lintAutoprotocol } from "./lints/index.js";
import { parseAutoprotocol } from "./parser/autoprotocol-parser.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export enum LspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: number | string;
  rule?: string | undefined;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
}

function spanToLspRange(
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | undefined,
  lines: string[],
): LspRange {
  if (!range) {
    return {
      start: { line: 0, character: 0 },
      end: { line: 0, character: Math.max(1, (lines[0] ?? "").trimEnd().length) },
    };
  }
  const startLine = Math.max(0, range.startLine - 1);
  const startCol = Math.max(0, range.startColumn - 1);
  const endLine = Math.max(startLine, range.endLine - 1);
  const endCol = Math.max(startCol + 1, range.endColumn - 1);
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function validateAutoprotocol(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  const doc = parseAutoprotocol(text);
  const diags = lintAutoprotocol(doc);

  return diags.map((d) => {
    let sev: 1 | 2 | 3 = 1;
    if (d.severity === "warning") sev = 2;
    if (d.severity === "info") sev = 3;

    return {
      range: spanToLspRange(d.range, lines),
      severity: sev,
      code: `M${d.code}`,
      rule: d.rule,
      source: "autoprotocol-linter",
      message: d.message,
    };
  });
}

export function getAutoprotocolDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseAutoprotocol(text);
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  for (const ref of doc.refs.values()) {
    const r = spanToLspRange(ref.range, lines);
    children.push({
      name: `ref: ${ref.name}`,
      detail: ref.type ?? (ref.storeWhere ? `store:${ref.storeWhere}` : "Container"),
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const inst of doc.instructions) {
    const r = spanToLspRange(inst.range, lines);
    children.push({
      name: `${inst.index + 1}. ${inst.op}`,
      detail: inst.referencedContainers.join(", ") || inst.op,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: doc.sourceFile || "Autoprotocol",
      detail: `Autoprotocol (${doc.refs.size} refs, ${doc.instructions.length} instructions)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

const OP_DOCS: Readonly<Record<string, string>> = {
  pipette: "Transfers specified liquid volumes between source and destination container wells.",
  dispense: "Bulk-dispenses reagent into specified columns or wells of a container.",
  incubate: "Holds a container at a specified thermal condition (`where` / `temperature`) for a given duration.",
  thermocycle: "Executes programmed multi-cycle temperature/duration profiles on a PCR container.",
  spin: "Centrifuges a container at a specified gravitational acceleration (`g`) and duration.",
  absorbance: "Measures optical absorbance at a target wavelength across container wells.",
};

export function getAutoprotocolHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseAutoprotocol(text);
  const targetLine = position.line + 1;

  for (const ref of doc.refs.values()) {
    if (ref.range && targetLine >= ref.range.startLine && targetLine <= ref.range.endLine) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### Autoprotocol Container Ref: **${ref.name}**`,
            ref.type ? `- **Type:** \`${ref.type}\`` : undefined,
            ref.storeWhere ? `- **Storage:** \`${ref.storeWhere}\`` : undefined,
            ref.discard !== undefined ? `- **Discard:** \`${ref.discard}\`` : undefined,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      };
    }
  }

  for (const inst of doc.instructions) {
    if (inst.range && targetLine >= inst.range.startLine && targetLine <= inst.range.endLine) {
      const desc = OP_DOCS[inst.op] ?? "Autoprotocol laboratory instruction.";
      return {
        contents: {
          kind: "markdown",
          value: [
            `### Autoprotocol Instruction #${inst.index + 1}: **${inst.op}**`,
            inst.referencedContainers.length > 0
              ? `- **Containers:** \`${inst.referencedContainers.join(", ")}\``
              : undefined,
            inst.durationS !== undefined ? `- **Duration:** \`${inst.durationS} s\`` : undefined,
            inst.temperatureC !== undefined ? `- **Temperature:** \`${inst.temperatureC} C\`` : undefined,
            `- **Description:** ${desc}`,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      };
    }
  }

  return null;
}

export async function executeAutoprotocolAction(
  action: string,
  text: string,
): Promise<ReturnType<typeof lintAutoprotocol> | { modelName: string; variableCount: number; equationCount: number }> {
  const doc = parseAutoprotocol(text);
  switch (action) {
    case "lint_autoprotocol":
      return lintAutoprotocol(doc);
    case "autoprotocol_to_dae": {
      const dae = lowerAutoprotocolToDae(doc);
      return {
        modelName: doc.sourceFile || "AutoprotocolProcess",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown Autoprotocol action: ${action}`);
  }
}
