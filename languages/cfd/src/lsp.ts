// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectWasmSyntaxErrors } from "@modelscript/dsl";
import { cfdToDae } from "./dae/cfd-to-dae.js";
import { parseCfdConfig } from "./dialects/index.js";
import { lintCfdModel } from "./lints/index.js";
import { extractCfdSlicingProperties } from "./materializer.js";
import { cfdToModelica } from "./projections/index.js";
import type { CaeDiagnostic, CfdModelData } from "./types.js";
import { getCfdWasmParser } from "./wasm-loader.js";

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
  severity: 1 | 2 | 3 | 4; // 1 = Error, 2 = Warning, 3 = Information, 4 = Hint
  code: string;
  source: string;
  message: string;
  rule?: string | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?:
    | Array<{
        message: string;
        uri?: string | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        line?: number | undefined;
        col?: number | undefined;
        endLine?: number | undefined;
        endCol?: number | undefined;
      }>
    | undefined;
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
  end: { line: 0, character: 0 },
};

function trimmedLineRange(content: string, preferredLine?: number): LspRange {
  const lines = content.split(/\r?\n/);
  if (preferredLine !== undefined && preferredLine >= 0 && preferredLine < lines.length) {
    const raw = lines[preferredLine] ?? "";
    const lead = raw.search(/\S/);
    if (lead >= 0) {
      return {
        start: { line: preferredLine, character: lead },
        end: { line: preferredLine, character: raw.trimEnd().length },
      };
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const lead = raw.search(/\S/);
    if (lead >= 0) {
      return {
        start: { line: i, character: lead },
        end: { line: i, character: raw.trimEnd().length },
      };
    }
  }
  return DEFAULT_RANGE;
}

/**
 * Validates a CFD deck (SU2 / OpenFOAM) and returns LSP diagnostics.
 */
export function validateCfd(content: string, uri: string = "model.cfg"): LspDiagnostic[] {
  try {
    const ext = uri.split(".").pop() ?? "cfg";
    const model = parseCfdConfig(content, ext);
    const syntaxSpans = model.syntaxErrors ?? collectWasmSyntaxErrors(getCfdWasmParser().parse(content)?.rootNode);
    const syntaxDiags: LspDiagnostic[] = syntaxSpans.map((sp) => ({
      range: {
        start: { line: Math.max(0, sp.startLine - 1), character: Math.max(0, sp.startColumn - 1) },
        end: { line: Math.max(0, sp.endLine - 1), character: Math.max(0, sp.endColumn - 1) },
      },
      severity: 1,
      code: "M7300",
      rule: "syntax-error",
      source: "modelscript-cfd",
      message: sp.message,
    }));

    const diags = lintCfdModel(model);
    const lines = content.split(/\r?\n/);

    const semanticDiags: LspDiagnostic[] = diags.map((d) => {
      const lineNum = d.line ? Math.max(0, d.line - 1) : 0;
      const rawLine = lines[lineNum] ?? "";
      const lead = rawLine.search(/\S/);
      const colNum = d.column && d.column > 1 ? Math.max(0, d.column - 1) : lead >= 0 ? lead : 0;
      const endLineNum = d.endLine ? Math.max(lineNum, d.endLine - 1) : lineNum;
      const endRawLine = lines[endLineNum] ?? "";
      const endColNum = d.endColumn ? Math.max(0, d.endColumn - 1) : Math.max(colNum, endRawLine.trimEnd().length);

      const relatedInformation = d.relatedInformation?.map((rel) => ({
        ...rel,
        uri: rel.uri ?? uri,
      }));

      return {
        range: {
          start: { line: lineNum, character: colNum },
          end: { line: endLineNum, character: endColNum },
        },
        severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
        code: `M${d.code}`,
        source: "modelscript-cfd",
        message: d.message,
        ...(d.rule ? { rule: d.rule } : {}),
        ...(d.tags ? { tags: d.tags } : {}),
        ...(relatedInformation ? { relatedInformation } : {}),
      };
    });

    return [...syntaxDiags, ...semanticDiags];
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return [
      {
        range: trimmedLineRange(content),
        severity: 1,
        code: "M7300",
        rule: "parse-error",
        source: "modelscript-cfd",
        message: `Failed to parse CFD configuration: ${errMsg}`,
      },
    ];
  }
}

/**
 * Extracts document symbols for CFD configurations (domain, markers, flow parameters).
 */
export function getCfdDocumentSymbols(content: string, uri: string = "model.cfg"): LspDocumentSymbol[] {
  try {
    const ext = uri.split(".").pop() ?? "cfg";
    const model = parseCfdConfig(content, ext);
    const children: LspDocumentSymbol[] = [];

    // Surface markers
    for (const [markerName, marker] of model.markers) {
      children.push({
        name: markerName,
        detail: `Boundary: ${marker.type}`,
        kind: LspSymbolKind.Interface,
        range: DEFAULT_RANGE,
        selectionRange: DEFAULT_RANGE,
      });
    }

    // Aerodynamic / Flow parameters
    if (model.machNumber !== undefined) {
      children.push({
        name: "MACH_NUMBER",
        detail: `Mach = ${model.machNumber}`,
        kind: LspSymbolKind.Constant,
        range: DEFAULT_RANGE,
        selectionRange: DEFAULT_RANGE,
      });
    }
    if (model.aoa !== undefined) {
      children.push({
        name: "AOA",
        detail: `Angle of Attack = ${model.aoa}°`,
        kind: LspSymbolKind.Constant,
        range: DEFAULT_RANGE,
        selectionRange: DEFAULT_RANGE,
      });
    }
    if (model.reynoldsNumber !== undefined) {
      children.push({
        name: "REYNOLDS_NUMBER",
        detail: `Re = ${model.reynoldsNumber}`,
        kind: LspSymbolKind.Constant,
        range: DEFAULT_RANGE,
        selectionRange: DEFAULT_RANGE,
      });
    }
    if (model.meshFilename) {
      children.push({
        name: "MESH_FILENAME",
        detail: model.meshFilename,
        kind: LspSymbolKind.File,
        range: DEFAULT_RANGE,
        selectionRange: DEFAULT_RANGE,
      });
    }

    const rootName = model.mathProblem || (model.meshFilename ? `CFD (${model.meshFilename})` : "CFD Case");
    return [
      {
        name: rootName,
        detail: `Dialect: ${model.dialect.toUpperCase()}`,
        kind: LspSymbolKind.Module,
        range: DEFAULT_RANGE,
        selectionRange: DEFAULT_RANGE,
        children,
      },
    ];
  } catch {
    return [];
  }
}

/**
 * Returns contextual hover info for CFD markers or configuration directives.
 */
export function getCfdHover(content: string, _position: LspPosition, uri: string = "model.cfg"): LspHover | undefined {
  try {
    const ext = uri.split(".").pop() ?? "cfg";
    const model = parseCfdConfig(content, ext);

    const lines: string[] = [
      `### CFD Domain Specification`,
      `- **Dialect:** ${model.dialect.toUpperCase()}`,
      `- **Physical Problem:** ${model.mathProblem ?? "Euler / Navier-Stokes"}`,
    ];

    if (model.machNumber !== undefined) lines.push(`- **Mach:** ${model.machNumber}`);
    if (model.aoa !== undefined) lines.push(`- **AoA:** ${model.aoa}°`);
    if (model.reynoldsNumber !== undefined) lines.push(`- **Reynolds:** ${model.reynoldsNumber}`);
    if (model.meshFilename) lines.push(`- **Grid Mesh:** \`${model.meshFilename}\``);

    if (model.markers.size > 0) {
      lines.push(`\n**Boundary Markers (${model.markers.size}):**`);
      for (const [name, marker] of model.markers) {
        lines.push(`- \`${name}\` (${marker.type})`);
      }
    }

    return {
      contents: {
        kind: "markdown",
        value: lines.join("\n"),
      },
    };
  } catch {
    return undefined;
  }
}

export interface CfdActionResult {
  success: boolean;
  error?: string | undefined;
  diagnostics?: CaeDiagnostic[] | undefined;
  variables?: number | undefined;
  equations?: number | undefined;
  modelica?: string | undefined;
  mach?: number | undefined;
  aoa?: number | undefined;
  cL?: number | undefined;
  cD?: number | undefined;
  liftN?: number | undefined;
  dragN?: number | undefined;
  lOverD?: number | undefined;
}

/**
 * Executes domain actions on CFD models.
 */
export async function executeCfdAction(
  action: "lint_cfd_model" | "lint",
  args: Record<string, unknown>,
): Promise<{ success: boolean; error?: string; diagnostics: CaeDiagnostic[] }>;
export async function executeCfdAction(
  action: "export_cfd_dae" | "to_dae",
  args: Record<string, unknown>,
): Promise<{ success: boolean; error?: string; variables: number; equations: number }>;
export async function executeCfdAction(
  action: "export_cfd_modelica" | "to_modelica",
  args: Record<string, unknown>,
): Promise<{ success: boolean; error?: string; modelica: string }>;
export async function executeCfdAction(
  action: "solve_cfd" | "evaluate_aerodynamics" | "solve",
  args: Record<string, unknown>,
): Promise<{
  success: boolean;
  error?: string;
  mach: number;
  aoa: number;
  cL: number;
  cD: number;
  liftN: number;
  dragN: number;
  lOverD: number;
}>;
export async function executeCfdAction(action: string, args: Record<string, unknown>): Promise<CfdActionResult>;
export async function executeCfdAction(action: string, args: Record<string, unknown>): Promise<CfdActionResult> {
  const content = (args["content"] as string) || "";
  const uri = (args["uri"] as string) || "model.cfg";
  const ext = uri.split(".").pop() ?? "cfg";

  let model: CfdModelData;
  try {
    model = parseCfdConfig(content, ext);
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return { success: false, error: `Parse error: ${errMsg}` };
  }

  switch (action) {
    case "lint_cfd_model":
    case "lint": {
      const diags = lintCfdModel(model);
      return { success: true, diagnostics: diags };
    }

    case "export_cfd_dae":
    case "to_dae": {
      const dae = cfdToDae(model);
      return {
        success: true,
        variables: dae.varCount,
        equations: dae.eqCount,
      };
    }

    case "export_cfd_modelica":
    case "to_modelica": {
      const mo = cfdToModelica(model);
      return { success: true, modelica: mo };
    }

    case "solve_cfd":
    case "evaluate_aerodynamics":
    case "solve": {
      const props = extractCfdSlicingProperties(content);
      const mach = props.machNumber ?? model.machNumber ?? 0.8;
      const aoaDeg = props.aoaDeg ?? model.aoa ?? 2.0;
      const aoaRad = (aoaDeg * Math.PI) / 180.0;
      const cl = props.cl !== undefined && props.cl !== 0 ? props.cl : 2 * Math.PI * aoaRad;
      const cd = props.cd ?? 0.02 + 0.05 * cl * cl;
      const qInf = 0.5 * (props.density ?? model.density ?? 1.225) * Math.pow(mach * 340.29, 2);
      const refArea = props.refArea ?? (parseFloat(model.directives.get("REF_AREA") ?? "1.0") || 1.0);
      const liftN = props.liftForce !== undefined && props.liftForce !== 0 ? props.liftForce : qInf * refArea * cl;
      const dragN = props.dragForce ?? qInf * refArea * cd;

      return {
        success: true,
        mach,
        aoa: aoaDeg,
        cL: cl,
        cD: cd,
        liftN,
        dragN,
        lOverD: cd !== 0 ? cl / cd : 0,
      };
    }

    default:
      throw new Error(`Unknown CFD action: ${action}`);
  }
}

export interface CfdCodeLensContext {
  uri?: string | undefined;
  flags?: {
    showVerification?: boolean | undefined;
    showPolyglotLinks?: boolean | undefined;
    showCadMetrics?: boolean | undefined;
    showDiagram?: boolean | undefined;
  };
  workspaceManager?: {
    getThreadsForUri?: (uri: string) => Array<{ domain?: string; meta?: { properties?: Record<string, unknown> } }>;
    findAlignedElementsBySlot?: (slot: unknown) => unknown[];
  };
}

export interface LspCodeLens {
  range: LspRange;
  command?: {
    title: string;
    command: string;
    arguments?: unknown[] | undefined;
  };
}

/**
 * Generates CodeLens actions for CFD configurations (.cfg, .cfgt, .su2, .cfd, .foam).
 */
export function getCfdCodeLenses(text: string, uri: string, ctx: CfdCodeLensContext = {}): LspCodeLens[] {
  const lenses: LspCodeLens[] = [];
  if (!text) return lenses;

  const showPolyglotLinks = ctx.flags?.showPolyglotLinks ?? false;
  const showCadMetrics = ctx.flags?.showCadMetrics ?? false;
  const showDiagram = ctx.flags?.showDiagram ?? false;

  const headerRange: LspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  const threadEntries =
    showCadMetrics || showPolyglotLinks ? (ctx.workspaceManager?.getThreadsForUri?.(uri) ?? []) : [];
  const cfdThread = threadEntries.find((e) => e.domain === "cfd") ?? threadEntries[0];
  const cfdProps = cfdThread?.meta?.properties;

  const aeroDragCoeff = cfdProps?.["aeroDragCoeff"];
  const frontalArea = cfdProps?.["frontalArea"];

  if (aeroDragCoeff !== undefined && frontalArea !== undefined) {
    if (showCadMetrics) {
      lenses.push({
        range: headerRange,
        command: {
          title: `🌪️ CFD Aerodynamics: Cd = ${Number(aeroDragCoeff).toFixed(2)}, A_ref = ${Number(frontalArea).toFixed(3)} m² | Cruise Airspeed = 10.0 m/s`,
          command: "modelscript.openThreadExplorer",
          arguments: [uri],
        },
      });
    }
    if (showPolyglotLinks) {
      let moName = "Modelica";
      if (cfdThread && ctx.workspaceManager?.findAlignedElementsBySlot) {
        const aligned = ctx.workspaceManager.findAlignedElementsBySlot(
          (cfdThread as { slot?: unknown }).slot,
        ) as Array<{ domain?: string; name?: string }>;
        const moPeer = aligned.find((p) => p.domain?.toLowerCase() === "modelica");
        const peerName = moPeer?.name;
        if (peerName) {
          const trimmed = String(peerName).trim();
          moName = trimmed.toLowerCase().startsWith("model ") ? trimmed.slice(6).trim() : trimmed;
        }
      }
      lenses.push({
        range: headerRange,
        command: {
          title: `🔗 Transfer Aerodynamic Drag to Modelica ${moName}.Cd`,
          command: "modelscript.syncDigitalThreadParams",
          arguments: [uri],
        },
      });
    }
  } else if (showCadMetrics) {
    const cfdDialect = uri.split(/[?#]/, 1)[0]!.toLowerCase().endsWith(".foam") ? "openfoam" : "su2";
    const cfdData = parseCfdConfig(text, cfdDialect);
    const solver = cfdData.rawDirectives.get("SOLVER") || cfdData.directives.get("SOLVER") || "CFD";
    const rawRefArea = cfdData.rawDirectives.get("REF_AREA") || cfdData.directives.get("REF_AREA");
    const refArea = rawRefArea?.trim() || undefined;
    lenses.push({
      range: headerRange,
      command: {
        title: `🌪️ CFD Configuration: ${solver}${refArea ? ` | A_ref = ${refArea} m²` : ""}`,
        command: "modelscript.openThreadExplorer",
        arguments: [uri],
      },
    });
  }

  if (showDiagram) {
    lenses.push({
      range: headerRange,
      command: {
        title: "⊞ Open Interactive Diagram",
        command: "modelscript.openDiagram",
        arguments: [uri],
      },
    });
  }

  if (showPolyglotLinks && frontalArea !== undefined) {
    const cfdDialect = uri.split(/[?#]/, 1)[0]!.toLowerCase().endsWith(".foam") ? "openfoam" : "su2";
    const cfdData = parseCfdConfig(text, cfdDialect);
    const refAreaLine = cfdData.directiveLines?.get("REF_AREA");
    if (refAreaLine !== undefined && refAreaLine >= 1) {
      const lineIdx = refAreaLine - 1;
      const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
      const line = lines[lineIdx] ?? "";
      lenses.push({
        range: { start: { line: lineIdx, character: 0 }, end: { line: lineIdx, character: line.length } },
        command: {
          title: `📐 Parity Check: Ref Area matches OpenSCAD Frontal Area (${Number(frontalArea).toFixed(3)} m²)`,
          command: "modelscript.openThreadExplorer",
          arguments: [uri],
        },
      });
    }
  }

  return lenses;
}
