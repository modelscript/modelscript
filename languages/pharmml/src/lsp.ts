// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pharmml — Language Server Protocol (LSP) Services.
 */

import { parseXmlSync, type XmlElement } from "@modelscript/dsl/xml";
import { lowerPharmmlToDae } from "./dae/pharmml-to-dae.js";
import { lintPharmml } from "./lints/index.js";
import { parsePharmml } from "./parser/pharmml-parser.js";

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

function trimmedLineRange(lines: string[], lineIdx: number): LspRange {
  const safeLine = Math.max(0, Math.min(lineIdx, Math.max(0, lines.length - 1)));
  const lt = lines[safeLine] ?? "";
  let startChar = 0;
  while (startChar < lt.length && (lt[startChar] === " " || lt[startChar] === "\t")) startChar++;
  const endChar = lt.trimEnd().length;
  return {
    start: { line: safeLine, character: Math.min(startChar, endChar) },
    end: { line: safeLine, character: Math.max(startChar + 1, endChar) },
  };
}

function pharmmlSpanToLspRange(
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | undefined,
  lines: string[],
): LspRange {
  if (!range) {
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return trimmedLineRange(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0);
  }
  const startLine = Math.max(0, range.startLine - 1);
  const startCol = Math.max(0, range.startColumn - 1);
  const endLine = Math.max(startLine, range.endLine - 1);
  const endLineLen = (lines[endLine] ?? "").trimEnd().length;
  const rawEndCol = range.endColumn > 1 ? range.endColumn - 1 : endLineLen;
  const endCol = endLine === startLine ? Math.max(startCol + 1, rawEndCol) : Math.max(0, rawEndCol);
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function validatePharmml(text: string, cstTree?: { rootNode?: unknown } | null): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const doc = parsePharmml(text, undefined, { cstTree });
    const diags = lintPharmml(doc);

    return diags.map((d) => {
      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range: pharmmlSpanToLspRange(d.range, lines),
        severity: sev,
        code: `M${d.code}`,
        rule: d.rule,
        source: "pharmml-linter",
        message: d.message,
      };
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return [
      {
        range: trimmedLineRange(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0),
        severity: 1,
        code: "M9400",
        rule: "parse-error",
        source: "pharmml-parser",
        message: `PharmML parse error: ${errMsg}`,
      },
    ];
  }
}

export function getPharmmlDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parsePharmml(text);
  const md = doc.modelDefinition;
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  for (const vm of md.variabilityModels) {
    const r = pharmmlSpanToLspRange(vm.range, lines);
    children.push({
      name: vm.id,
      detail: `VariabilityModel (${vm.type || "unknown"})`,
      kind: LspSymbolKind.Namespace,
      range: r,
      selectionRange: r,
      children: vm.levels.map((lv) => {
        const lr = pharmmlSpanToLspRange(lv.range, lines);
        return {
          name: lv.id || "<level>",
          detail: lv.referenceLevel ? `Level -> ${lv.referenceLevel}` : "Variability Level",
          kind: LspSymbolKind.EnumMember,
          range: lr,
          selectionRange: lr,
        };
      }),
    });
  }

  for (const pm of md.parameterModels) {
    const r = pharmmlSpanToLspRange(pm.range, lines);
    const paramChildren: LspDocumentSymbol[] = [];
    for (const p of pm.parameters.values()) {
      const pr = pharmmlSpanToLspRange(p.range, lines);
      paramChildren.push({
        name: p.symbId,
        detail: p.value !== undefined ? `${p.kind} = ${p.value}` : `${p.kind}${p.formula ? ` = ${p.formula}` : ""}`,
        kind: p.kind === "population" ? LspSymbolKind.Constant : LspSymbolKind.Property,
        range: pr,
        selectionRange: pr,
      });
    }
    children.push({
      name: pm.blkId,
      detail: `ParameterModel (${pm.parameters.size} parameters)`,
      kind: LspSymbolKind.Module,
      range: r,
      selectionRange: r,
      children: paramChildren,
    });
  }

  for (const sm of md.structuralModels) {
    const r = pharmmlSpanToLspRange(sm.range, lines);
    const structChildren: LspDocumentSymbol[] = [];
    for (const dv of sm.derivativeVariables.values()) {
      const dr = pharmmlSpanToLspRange(dv.range, lines);
      structChildren.push({
        name: dv.symbId,
        detail: `d(${dv.symbId})/d${dv.independentVariable ?? "t"} = ${dv.formula ?? "0"}`,
        kind: LspSymbolKind.Variable,
        range: dr,
        selectionRange: dr,
      });
    }
    for (const v of sm.variables.values()) {
      const vr = pharmmlSpanToLspRange(v.range, lines);
      structChildren.push({
        name: v.symbId,
        detail: v.formula ? `${v.symbId} = ${v.formula}` : `Variable (${v.symbolType})`,
        kind: LspSymbolKind.Variable,
        range: vr,
        selectionRange: vr,
      });
    }
    children.push({
      name: sm.blkId,
      detail: `StructuralModel (${sm.derivativeVariables.size} ODEs, ${sm.variables.size} vars)`,
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
      children: structChildren,
    });
  }

  for (const om of md.observationModels) {
    const r = pharmmlSpanToLspRange(om.range, lines);
    const obsChildren: LspDocumentSymbol[] = [];
    for (const obs of om.observations.values()) {
      const or = pharmmlSpanToLspRange(obs.range, lines);
      obsChildren.push({
        name: obs.symbId,
        detail: obs.outputRef ? `Output: ${obs.outputRef}` : "Observation",
        kind: LspSymbolKind.Field,
        range: or,
        selectionRange: or,
      });
    }
    children.push({
      name: om.blkId,
      detail: `ObservationModel (${om.observations.size} observations)`,
      kind: LspSymbolKind.Interface,
      range: r,
      selectionRange: r,
      children: obsChildren,
    });
  }

  if (doc.trialDesign) {
    const tr = pharmmlSpanToLspRange(doc.trialDesign.range, lines);
    const tdChildren: LspDocumentSymbol[] = [];
    for (const inv of doc.trialDesign.interventions.values()) {
      const ir = pharmmlSpanToLspRange(inv.range, lines);
      tdChildren.push({
        name: inv.oid,
        detail: `${inv.route} dose=${inv.doseAmount ?? "?"}`,
        kind: LspSymbolKind.Event,
        range: ir,
        selectionRange: ir,
      });
    }
    for (const arm of doc.trialDesign.arms) {
      const ar = pharmmlSpanToLspRange(arm.range, lines);
      tdChildren.push({
        name: arm.id,
        detail: arm.size !== undefined ? `Arm (N=${arm.size})` : "Arm",
        kind: LspSymbolKind.Object,
        range: ar,
        selectionRange: ar,
      });
    }
    children.push({
      name: "TrialDesign",
      detail: `TrialDesign (${doc.trialDesign.arms.length} arms, ${doc.trialDesign.interventions.size} interventions)`,
      kind: LspSymbolKind.Struct,
      range: tr,
      selectionRange: tr,
      children: tdChildren,
    });
  }

  return [
    {
      name: md.name || md.id || "PharmmlModel",
      detail: `PharmML v${doc.writtenVersion}`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

function computeLineBounds(text: string, targetLine: number): { lineStart: number; lineEnd: number } {
  let line = 0;
  let lineStart = 0;
  const len = text.length;

  for (let i = 0; i < len; i++) {
    if (line === targetLine) {
      let lineEnd = i;
      while (lineEnd < len && text.charCodeAt(lineEnd) !== 10 && text.charCodeAt(lineEnd) !== 13) {
        lineEnd++;
      }
      return { lineStart, lineEnd };
    }
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { lineStart, lineEnd: len };
}

function localTag(name: string): string {
  const idx = name.indexOf(":");
  return (idx >= 0 ? name.slice(idx + 1) : name).toLowerCase();
}

function getAttrValue(elem: XmlElement, ...names: string[]): string | undefined {
  const lower = names.map((n) => n.toLowerCase());
  for (const attr of elem.attributes) {
    if (lower.includes(localTag(attr.name)) || lower.includes(attr.name.toLowerCase())) {
      return attr.value;
    }
  }
  return undefined;
}

function findDeepestElementAtOffset(root: XmlElement, offset: number): XmlElement | null {
  if (offset < root.start || offset > root.end) return null;
  let current: XmlElement = root;
  while (true) {
    let next: XmlElement | null = null;
    for (const child of current.children) {
      if (offset >= child.start && offset <= child.end) {
        next = child;
        break;
      }
    }
    if (!next) return current;
    current = next;
  }
}

function findElementStartingOnLine(root: XmlElement, lineStart: number, lineEnd: number): XmlElement | null {
  const stack: XmlElement[] = [root];
  const interesting = new Set([
    "populationparameter",
    "individualparameter",
    "simpleparameter",
    "randomvariable",
    "derivativevariable",
    "variable",
    "symbref",
    "standard",
    "observationerror",
    "level",
    "administration",
    "arm",
  ]);
  while (stack.length > 0) {
    const elem = stack.pop();
    if (!elem) continue;
    if (elem.start >= lineStart && elem.start <= lineEnd && interesting.has(localTag(elem.name))) {
      return elem;
    }
    for (let i = elem.children.length - 1; i >= 0; i--) {
      const child = elem.children[i];
      if (child) stack.push(child);
    }
  }
  return null;
}

export function getPharmmlHover(text: string, position: LspPosition): LspHover | null {
  const doc = parsePharmml(text);
  const xmlDoc = parseXmlSync(text);
  if (!xmlDoc.root) return null;

  const { lineStart, lineEnd } = computeLineBounds(text, position.line);
  const offset = Math.min(lineStart + Math.max(0, position.character), lineEnd);

  const exactElem = findDeepestElementAtOffset(xmlDoc.root, offset);
  const lineElem = findElementStartingOnLine(xmlDoc.root, lineStart, lineEnd);
  const candidates: XmlElement[] = [];
  if (exactElem) candidates.push(exactElem);
  if (lineElem && lineElem !== exactElem) candidates.push(lineElem);

  const md = doc.modelDefinition;

  const hoverForSymbol = (symbId: string): LspHover | null => {
    for (const pm of md.parameterModels) {
      const p = pm.parameters.get(symbId);
      if (p) {
        return {
          contents: {
            kind: "markdown",
            value: [
              `### PharmML Parameter: **${p.symbId}**`,
              `- **Kind:** \`${p.kind}\``,
              p.value !== undefined ? `- **Value:** \`${p.value}\`` : undefined,
              p.formula ? `- **Definition:** \`${p.formula}\`` : undefined,
              p.variabilityLevelRef ? `- **Variability Level:** \`${p.variabilityLevelRef}\`` : undefined,
            ]
              .filter(Boolean)
              .join("\n"),
          },
        };
      }
    }
    for (const sm of md.structuralModels) {
      const dv = sm.derivativeVariables.get(symbId);
      if (dv) {
        return {
          contents: {
            kind: "markdown",
            value: [
              `### PharmML DerivativeVariable: **${dv.symbId}**`,
              `- **ODE:** \`d(${dv.symbId})/d${dv.independentVariable ?? "t"} = ${dv.formula ?? "0"}\``,
              `- **Initial Condition:** \`${dv.initialCondition ?? 0}\``,
            ].join("\n"),
          },
        };
      }
      const v = sm.variables.get(symbId);
      if (v) {
        return {
          contents: {
            kind: "markdown",
            value: [
              `### PharmML Variable: **${v.symbId}**`,
              `- **Type:** \`${v.symbolType}\``,
              v.formula ? `- **Equation:** \`${v.symbId} = ${v.formula}\`` : undefined,
            ]
              .filter(Boolean)
              .join("\n"),
          },
        };
      }
    }
    for (const om of md.observationModels) {
      const obs = om.observations.get(symbId);
      if (obs) {
        return {
          contents: {
            kind: "markdown",
            value: [
              `### PharmML Observation: **${obs.symbId}**`,
              obs.outputRef ? `- **Output:** \`${obs.outputRef}\`` : undefined,
              obs.errorModel ? `- **Error Model:** \`${obs.errorModel}\`` : undefined,
            ]
              .filter(Boolean)
              .join("\n"),
          },
        };
      }
    }
    return null;
  };

  for (const elem of candidates) {
    const tag = localTag(elem.name);
    const symbId = getAttrValue(elem, "symbIdRef", "symbId", "id", "oid");
    if (symbId) {
      const symHover = hoverForSymbol(symbId);
      if (symHover) return symHover;
    }
    if (tag === "administration" && symbId && doc.trialDesign) {
      const inv = doc.trialDesign.interventions.get(symbId);
      if (inv) {
        return {
          contents: {
            kind: "markdown",
            value: [
              `### PharmML Administration: **${inv.oid}**`,
              `- **Route:** \`${inv.route}\``,
              inv.doseAmount !== undefined ? `- **Dose Amount:** \`${inv.doseAmount}\`` : undefined,
              inv.dosingTimes.length > 0 ? `- **Dosing Times:** \`[${inv.dosingTimes.join(", ")}]\`` : undefined,
            ]
              .filter(Boolean)
              .join("\n"),
          },
        };
      }
    }
    if (tag === "level" && symbId) {
      return {
        contents: {
          kind: "markdown",
          value: `### PharmML Variability Level: **${symbId}**`,
        },
      };
    }
  }

  return null;
}

export async function executePharmmlAction(
  action: string,
  text: string,
): Promise<ReturnType<typeof lintPharmml> | { modelName: string; variableCount: number; equationCount: number }> {
  const doc = parsePharmml(text);
  switch (action) {
    case "lint_pharmml":
      return lintPharmml(doc);
    case "pharmml_to_dae": {
      const dae = lowerPharmmlToDae(doc);
      return {
        modelName: doc.modelDefinition.name || doc.modelDefinition.id || "PharmmlModel",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown PharmML action: ${action}`);
  }
}
