// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseXmlSync, type XmlElement } from "@modelscript/dsl/xml";
import { lowerBatchmlToDae } from "./dae/batchml-to-dae.js";
import { lintBatchml } from "./lints/index.js";
import { parseBatchml } from "./parser/batchml-parser.js";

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
  tags?: ("unnecessary" | "deprecated")[] | undefined;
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

function batchmlSpanToLspRange(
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

export function validateBatchml(text: string, cstTree?: { rootNode?: unknown } | null): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const doc = parseBatchml(text, undefined, { cstTree });
    const diags = lintBatchml(doc);

    return diags.map((d) => {
      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range: batchmlSpanToLspRange(d.range, lines),
        severity: sev,
        code: `M${d.code}`,
        rule: d.rule,
        source: "batchml-linter",
        message: d.message,
        ...(d.tags && d.tags.length > 0 ? { tags: d.tags } : {}),
      };
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return [
      {
        range: trimmedLineRange(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0),
        severity: 1,
        code: "M8950",
        rule: "parse-error",
        source: "batchml-parser",
        message: `BatchML parse error: ${errMsg}`,
      },
    ];
  }
}

export function getBatchmlDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseBatchml(text);
  const lines = text.split(/\r?\n/);

  return doc.recipes.map((recipe) => {
    const rootRange = batchmlSpanToLspRange(recipe.range, lines);
    const children: LspDocumentSymbol[] = [];

    for (const er of recipe.equipmentRequirements) {
      const r = batchmlSpanToLspRange(er.range, lines);
      children.push({
        name: er.id || "EquipmentRequirement",
        detail: er.unitClass || er.constraint || "EquipmentRequirement",
        kind: LspSymbolKind.Struct,
        range: r,
        selectionRange: r,
      });
    }

    for (const step of recipe.steps) {
      const r = batchmlSpanToLspRange(step.range, lines);
      children.push({
        name: step.id || "Step",
        detail: [step.recipeElementType ?? "Step", step.durationSeconds ? `${step.durationSeconds}s` : ""]
          .filter(Boolean)
          .join(" · "),
        kind: LspSymbolKind.EnumMember,
        range: r,
        selectionRange: r,
      });
    }

    for (const tr of recipe.transitions) {
      const r = batchmlSpanToLspRange(tr.range, lines);
      children.push({
        name: tr.id || "Transition",
        detail: `${tr.fromIds.join(",")} -> ${tr.toIds.join(",")} [${tr.condition ?? ""}]`,
        kind: LspSymbolKind.Event,
        range: r,
        selectionRange: r,
      });
    }

    for (const re of recipe.recipeElements) {
      const r = batchmlSpanToLspRange(re.range, lines);
      children.push({
        name: re.id || "RecipeElement",
        detail: re.recipeElementType,
        kind: LspSymbolKind.Function,
        range: r,
        selectionRange: r,
      });
    }

    return {
      name: recipe.id || "MasterRecipe",
      detail: `ISA-88 MasterRecipe (${recipe.steps.length} steps, ${recipe.transitions.length} transitions)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    };
  });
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

function getElementId(elem: XmlElement): string | undefined {
  for (const attr of elem.attributes) {
    if (localTag(attr.name) === "id") return attr.value;
  }
  const idChild = elem.children.find((c) => localTag(c.name) === "id");
  return idChild?.text?.trim();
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

const HOVER_TAGS = new Set(["masterrecipe", "step", "transition", "equipmentrequirement", "recipeelement"]);

function findElementStartingOnLine(root: XmlElement, lineStart: number, lineEnd: number): XmlElement | null {
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const elem = stack.pop();
    if (!elem) continue;
    if (elem.start >= lineStart && elem.start <= lineEnd && HOVER_TAGS.has(localTag(elem.name))) {
      return elem;
    }
    for (let i = elem.children.length - 1; i >= 0; i--) {
      const child = elem.children[i];
      if (child) stack.push(child);
    }
  }
  return null;
}

function findEnclosingTarget(root: XmlElement, elem: XmlElement): XmlElement | null {
  if (HOVER_TAGS.has(localTag(elem.name))) return elem;
  const stack: XmlElement[] = [root];
  const parentMap = new Map<XmlElement, XmlElement | null>();
  parentMap.set(root, null);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === elem) break;
    for (const ch of cur.children) {
      parentMap.set(ch, cur);
      stack.push(ch);
    }
  }
  let p: XmlElement | null | undefined = elem;
  while (p) {
    if (HOVER_TAGS.has(localTag(p.name))) return p;
    p = parentMap.get(p);
  }
  return null;
}

export function getBatchmlHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseBatchml(text);
  const xmlDoc = parseXmlSync(text);
  if (!xmlDoc.root) return null;

  const { lineStart, lineEnd } = computeLineBounds(text, position.line);
  const offset = Math.min(lineStart + Math.max(0, position.character), lineEnd);

  const exactElem = findDeepestElementAtOffset(xmlDoc.root, offset);
  const lineElem = findElementStartingOnLine(xmlDoc.root, lineStart, lineEnd);

  const candidates: XmlElement[] = [];
  if (exactElem) {
    const enclosing = findEnclosingTarget(xmlDoc.root, exactElem);
    if (enclosing) candidates.push(enclosing);
  }
  if (lineElem && !candidates.includes(lineElem)) candidates.push(lineElem);

  for (const elem of candidates) {
    const tag = localTag(elem.name);
    const idVal = getElementId(elem);

    for (const recipe of doc.recipes) {
      if (tag === "step" && idVal) {
        const step = recipe.steps.find((s) => s.id === idVal);
        if (step) {
          return {
            contents: {
              kind: "markdown",
              value: [
                `### ISA-88 Step: **${step.id}**`,
                `- **Type:** \`${step.recipeElementType ?? "Phase"}\``,
                ...(step.durationSeconds !== undefined ? [`- **Duration:** ${step.durationSeconds} s`] : []),
                ...(step.equipmentRequirementId
                  ? [`- **Equipment Requirement:** \`${step.equipmentRequirementId}\``]
                  : []),
                ...(step.description ? [`- **Description:** ${step.description}`] : []),
              ].join("\n"),
            },
          };
        }
      }

      if (tag === "transition" && idVal) {
        const tr = recipe.transitions.find((t) => t.id === idVal);
        if (tr) {
          return {
            contents: {
              kind: "markdown",
              value: [
                `### ISA-88 Transition: **${tr.id}**`,
                `- **From:** \`${tr.fromIds.join(", ")}\``,
                `- **To:** \`${tr.toIds.join(", ")}\``,
                `- **Condition:** \`${tr.condition ?? "(none)"}\``,
              ].join("\n"),
            },
          };
        }
      }

      if (tag === "equipmentrequirement" && idVal) {
        const er = recipe.equipmentRequirements.find((e) => e.id === idVal);
        if (er) {
          return {
            contents: {
              kind: "markdown",
              value: [
                `### ISA-88 EquipmentRequirement: **${er.id}**`,
                ...(er.unitClass ? [`- **Unit Class:** \`${er.unitClass}\``] : []),
                ...(er.constraint ? [`- **Constraint:** \`${er.constraint}\``] : []),
              ].join("\n"),
            },
          };
        }
      }

      if (tag === "masterrecipe" && idVal === recipe.id) {
        return {
          contents: {
            kind: "markdown",
            value: [
              `### ISA-88 MasterRecipe: **${recipe.id}**`,
              ...(recipe.productName ? [`- **Product:** ${recipe.productName}`] : []),
              `- **Steps:** ${recipe.steps.length}`,
              `- **Transitions:** ${recipe.transitions.length}`,
            ].join("\n"),
          },
        };
      }
    }
  }

  return null;
}

export async function executeBatchmlAction(
  action: "lint_batchml",
  text: string,
): Promise<ReturnType<typeof lintBatchml>>;
export async function executeBatchmlAction(
  action: "batchml_to_dae",
  text: string,
): Promise<{ modelName: string; variableCount: number; equationCount: number; stateMachineCount: number }>;
export async function executeBatchmlAction(action: string, text: string): Promise<unknown>;
export async function executeBatchmlAction(action: string, text: string): Promise<unknown> {
  const doc = parseBatchml(text);
  switch (action) {
    case "lint_batchml":
      return lintBatchml(doc);
    case "batchml_to_dae": {
      const dae = lowerBatchmlToDae(doc);
      return {
        modelName: doc.recipes[0]?.id || "BatchmlMasterRecipe",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
        stateMachineCount: dae.getStateMachines().length,
      };
    }
    default:
      throw new Error(`Unknown BatchML action: ${action}`);
  }
}
