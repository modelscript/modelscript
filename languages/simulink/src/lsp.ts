// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulink — Language Server Protocol (LSP) Service Integration.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { groupAllCstTokensByLine, type CstNodeLike } from "@modelscript/runtime";
import { createWasmParserSync } from "../src-gen/bindings.js";
import { lowerSimulinkToDae } from "./dae/index.js";
import { verifySimulinkFormal } from "./formal/simulink-verifier.js";
import { lintSimulinkModel } from "./lints/index.js";
import { parseSimulink } from "./parser/index.js";
import { simulinkToModelica } from "./projections/index.js";
import { synchronizeModelicaToSimulink } from "./tgg/index.js";
import type { SimulinkBlock, SimulinkDiagnosticTag, SimulinkRelatedLocation, SimulinkSystem } from "./types.js";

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
  severity: 1 | 2 | 3 | 4; // 1=Error, 2=Warning, 3=Info, 4=Hint
  code?: string | number | undefined;
  rule?: string | undefined;
  source: string;
  message: string;
  tags?: SimulinkDiagnosticTag[] | undefined;
  relatedInformation?: SimulinkRelatedLocation[] | undefined;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

const DEFAULT_RANGE: LspRange = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 1 },
};

const SIMULINK_CODE_RULES: Record<string, string> = {
  M7201: "unconnected-input-port",
  M7202: "direct-feedthrough-algebraic-loop",
  M7203: "unresolved-subsystem-link",
  M7204: "port-index-out-of-bounds",
  M7205: "multirate-sample-time-conflict",
  M7206: "non-numeric-parameter",
  M7207: "invalid-bus-selector",
  M7208: "duplicate-block-name",
  M7209: "divide-by-zero-risk",
  M7210: "missing-integrator-initial-condition",
  SIMULINK_ALGEBRAIC_LOOP: "simulink-algebraic-loop",
  SIMULINK_DIV_BY_ZERO: "simulink-div-by-zero",
  SIMULINK_SATURATION_INVALID: "simulink-saturation-invalid",
  SIMULINK_DIM_MISMATCH: "simulink-dim-mismatch",
};

function firstNonEmptySimulinkRange(content: string | Buffer | Uint8Array): LspRange {
  if (typeof content !== "string") return DEFAULT_RANGE;
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmedEnd = raw.trimEnd();
    if (trimmedEnd.trim().length > 0) {
      const startCol = Math.max(0, raw.search(/\S/));
      return {
        start: { line: i, character: startCol },
        end: { line: i, character: Math.max(startCol + 1, trimmedEnd.length) },
      };
    }
  }
  return DEFAULT_RANGE;
}

/**
 * Validates a Simulink document and produces LSP diagnostics.
 */
export function validateSimulink(
  content: string | Buffer | Uint8Array,
  uri: string = "model.mdl",
  cstTree?: { rootNode?: unknown } | null,
): LspDiagnostic[] {
  const lines = typeof content === "string" ? content.split(/\r?\n/) : null;
  try {
    const model = parseSimulink(content, uri, cstTree);
    const rawDiags = lintSimulinkModel(model);

    const lspDiags: LspDiagnostic[] = rawDiags.map((d) => {
      const startLine = Math.max(0, d.range.startLine - 1);
      const startChar = Math.max(0, d.range.startColumn - 1);
      const endLine = Math.max(startLine, d.range.endLine - 1);
      let endChar = Math.max(0, d.range.endColumn);
      if (endLine === startLine && endChar <= startChar) {
        const lineLen = lines ? (lines[startLine] ?? "").trimEnd().length : 0;
        endChar = Math.max(startChar + 1, lineLen);
      }
      const rule = d.rule ?? SIMULINK_CODE_RULES[d.code];
      return {
        range: {
          start: { line: startLine, character: startChar },
          end: { line: endLine, character: endChar },
        },
        severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
        code: d.code,
        ...(rule ? { rule } : {}),
        source: "modelscript-simulink",
        message: d.message,
        ...(d.tags ? { tags: d.tags } : {}),
        ...(d.relatedInformation ? { relatedInformation: d.relatedInformation } : {}),
      };
    });

    if (typeof content === "string") {
      try {
        const formal = verifySimulinkFormal(content);
        for (const fd of formal.diagnostics) {
          const startLine = Math.max(0, fd.line - 1);
          const startChar = Math.max(0, (fd.column ?? 1) - 1);
          const endLine = Math.max(startLine, (fd.endLine ?? fd.line) - 1);
          const lineLen = lines ? (lines[endLine] ?? "").trimEnd().length : startChar + 1;
          const endChar =
            fd.endColumn !== undefined
              ? Math.max(startLine === endLine ? startChar + 1 : 0, fd.endColumn)
              : Math.max(startChar + 1, lineLen);
          const rule = SIMULINK_CODE_RULES[fd.code] ?? fd.code.toLowerCase().replace(/_/g, "-");
          lspDiags.push({
            range: {
              start: { line: startLine, character: startChar },
              end: { line: endLine, character: endChar },
            },
            severity: fd.severity === "error" ? 1 : 2,
            code: fd.code,
            rule,
            source: "modelscript-simulink",
            message: fd.message,
          });
        }
      } catch {
        // Formal verification diagnostics are best-effort inside LSP validation
      }
    }

    return lspDiags;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    let range = firstNonEmptySimulinkRange(content);
    if (typeof content === "string") {
      let rootNode: unknown = cstTree?.rootNode ?? null;
      if (!rootNode) {
        try {
          rootNode =
            getOrLoadLanguageWasmParser("simulink", import.meta.url, createWasmParserSync).parse(content)?.rootNode ??
            null;
        } catch {
          rootNode = null;
        }
      }
      if (rootNode) {
        const grouped = groupAllCstTokensByLine(rootNode as CstNodeLike);
        const firstLine = grouped[0];
        const firstTok = firstLine?.tokens[0] as (CstNodeLike & { endPosition?: { column: number } }) | undefined;
        if (firstLine && firstTok) {
          const startCol = firstTok.startPosition?.column ?? 0;
          const endCol = firstTok.endPosition?.column ?? startCol + Math.max(1, firstTok.text?.length ?? 1);
          range = {
            start: { line: firstLine.row, character: startCol },
            end: { line: firstLine.row, character: Math.max(startCol + 1, endCol) },
          };
        }
      }
    }
    return [
      {
        range,
        severity: 1,
        code: "M7200",
        rule: "parse-error",
        source: "modelscript-simulink",
        message: `Simulink syntax / container error: ${msg}`,
      },
    ];
  }
}

/**
 * Extracts hierarchical LSP document symbols from a Simulink model.
 */
export function getSimulinkDocumentSymbols(
  content: string | Buffer | Uint8Array,
  uri: string = "model.mdl",
): LspDocumentSymbol[] {
  try {
    const model = parseSimulink(content, uri);
    const children: LspDocumentSymbol[] = extractSystemSymbols(model.rootSystem);
    let endLine = 0;
    let endChar = 0;
    if (typeof content === "string") {
      const lines = content.split(/\r?\n/);
      endLine = Math.max(0, lines.length - 1);
      endChar = (lines[endLine] ?? "").trimEnd().length;
    } else {
      for (const sym of children) {
        if (sym.range.end.line > endLine) {
          endLine = sym.range.end.line;
          endChar = sym.range.end.character;
        }
      }
    }
    const rootRange: LspRange = {
      start: { line: 0, character: 0 },
      end: { line: endLine, character: endChar },
    };

    return [
      {
        name: model.name || "SimulinkModel",
        detail: `Simulink Model (${model.rootSystem.blocks.size} blocks, ${model.rootSystem.lines.length} lines)`,
        kind: LspSymbolKind.Package,
        range: rootRange,
        selectionRange: rootRange,
        children,
      },
    ];
  } catch {
    return [];
  }
}

function extractSystemSymbols(system: SimulinkSystem): LspDocumentSymbol[] {
  const symbols: LspDocumentSymbol[] = [];

  for (const block of system.blocks.values()) {
    const range: LspRange = block.range
      ? {
          start: { line: Math.max(0, block.range.startLine - 1), character: Math.max(0, block.range.startColumn - 1) },
          end: { line: Math.max(0, block.range.endLine - 1), character: Math.max(0, block.range.endColumn) },
        }
      : DEFAULT_RANGE;

    let kind = LspSymbolKind.Class;
    if (block.type === "Constant") kind = LspSymbolKind.Constant;
    else if (block.type === "Inport" || block.type === "Outport") kind = LspSymbolKind.Interface;
    else if (block.type === "SubSystem") kind = LspSymbolKind.Module;

    const childSyms = block.subsystem ? extractSystemSymbols(block.subsystem) : undefined;

    symbols.push({
      name: block.name,
      detail: `${block.type} [SID: ${block.id}]`,
      kind: kind as LspSymbolKind,
      range,
      selectionRange: range,
      children: childSyms,
    });
  }

  return symbols;
}

/**
 * Provides contextual markdown hover for Simulink blocks and ports.
 */
export function getSimulinkHover(
  content: string | Buffer | Uint8Array,
  pos: LspPosition,
  uri: string,
): LspHover | null {
  try {
    const model = parseSimulink(content, uri);
    const line1 = pos.line + 1;
    const col1 = pos.character + 1;

    // Find block enclosing position
    const block = findBlockAtPosition(model.rootSystem, line1, col1);
    if (!block) return null;

    const paramsStr = Array.from(block.parameters.entries())
      .map(([k, v]) => `- **${k}**: \`${v}\``)
      .join("\n");

    const markdown = [
      `### Simulink Block: \`${block.name}\``,
      `**Type:** \`${block.type}\` | **SID:** \`${block.id}\``,
      ``,
      paramsStr ? `#### Parameters:\n${paramsStr}` : `*No explicitly overridden parameters.*`,
    ].join("\n");

    return {
      contents: {
        kind: "markdown",
        value: markdown,
      },
    };
  } catch {
    return null;
  }
}

function findBlockAtPosition(system: SimulinkSystem, line: number, col: number): SimulinkBlock | undefined {
  for (const block of system.blocks.values()) {
    if (block.range) {
      if (
        (line > block.range.startLine || (line === block.range.startLine && col >= block.range.startColumn)) &&
        (line < block.range.endLine || (line === block.range.endLine && col <= block.range.endColumn))
      ) {
        return block;
      }
    }
    if (block.subsystem) {
      const found = findBlockAtPosition(block.subsystem, line, col);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Executes a custom Simulink action from the language server.
 */
export async function executeSimulinkAction(action: string, args: Record<string, unknown>): Promise<unknown> {
  const content = args["content"] as string | undefined;
  const uri = (args["uri"] as string) ?? "model.mdl";
  if (!content) throw new Error("Missing 'content' parameter in Simulink action");

  const model = parseSimulink(content, uri);

  switch (action) {
    case "lint":
      return lintSimulinkModel(model);
    case "to_modelica":
      return { modelica: simulinkToModelica(model) };
    case "to_dae": {
      const dae = lowerSimulinkToDae(model);
      return {
        varCount: dae.varCount,
        eqCount: dae.eqCount,
      };
    }
    case "sync_from_modelica": {
      const modelicaText = args["modelicaText"] as string;
      if (!modelicaText) throw new Error("Missing 'modelicaText' in sync_from_modelica action");
      const options = args["options"] as Parameters<typeof synchronizeModelicaToSimulink>[2];
      return synchronizeModelicaToSimulink(content, modelicaText, options);
    }
    default:
      throw new Error(`Unsupported Simulink action: '${action}'`);
  }
}
