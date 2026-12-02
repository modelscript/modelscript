// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WASM C11 CST to GenericCFG Lowerer & MISRA Preprocessor Verifier.
 *
 * Parses C11 source via the `@modelscript/c` WebAssembly GLR parser (`parseC` / `getCParser`)
 * after offset-preserving preprocessor directive blanking, extracts structural C11 artifacts
 * (`union`s, bitfields, `typedef`s, `goto`/labels, and function-pointer calls), and lowers
 * functions and control-flow constructs (`if`/`else`, `while`, `do`/`while`, `for`, `switch`,
 * `goto`/labels, `return`, `break`, `continue`) into `@modelscript/runtime` `GenericCFG`.
 *
 * Also implements `verifyMisraPreprocessor` for MISRA C:2012 preprocessor rules:
 *  - Dir 4.9 (function-like macros)
 *  - Rule 20.5 (`#undef` usage)
 *  - Rule 20.7 (unparenthesized macro parameters)
 *  - Rule 20.10 (`#` stringification and `##` token-pasting operators)
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import {
  BasicBlock,
  CFGEdgeKind,
  FILE_PROTOCOL,
  FixpointSolver,
  GenericCFG,
  HEAP_LEAK_PROTOCOL,
  KnownBitsDomain,
  KnownBitsValue,
  MUTEX_PROTOCOL,
  ReducedProductState,
  TypestateDomain,
  TypestateState,
  type CFGEdge,
  type CFGInstruction,
  type EdgeTransferFunction,
  type InstructionTransferFunction,
  type RTECheckResult,
  type TypestateViolation,
  type VerificationSummary,
} from "@modelscript/runtime";
import { createWasmParserSync, type SyntaxNode } from "../../src-gen/bindings.js";
import { parseC } from "../index.js";

export interface CUnionFieldInfo {
  readonly name: string;
  readonly type: string;
  readonly bitWidth?: number | undefined;
}

export interface CUnionInfo {
  readonly name: string;
  readonly isTypedef: boolean;
  readonly fields: CUnionFieldInfo[];
  readonly line: number;
  readonly col: number;
}

export interface CBitfieldInfo {
  readonly structOrUnionName: string;
  readonly fieldName: string;
  readonly type: string;
  readonly width: number;
  readonly widthExpr: string;
  readonly line: number;
  readonly col: number;
}

export interface CTypedefInfo {
  readonly alias: string;
  readonly targetType: string;
  readonly isFunctionPointer: boolean;
  readonly isUnion: boolean;
  readonly isStruct: boolean;
  readonly line: number;
  readonly col: number;
}

export interface CFunctionPointerCallInfo {
  readonly callee: string;
  readonly isDereferenced: boolean;
  readonly arguments: string[];
  readonly declaredType?: string | undefined;
  readonly blockId: number;
  readonly line: number;
  readonly col: number;
}

export interface CGotoLabelInfo {
  readonly name: string;
  readonly kind: "label" | "goto";
  readonly resolved: boolean;
  readonly blockId: number;
  readonly targetBlockId?: number | undefined;
  readonly line: number;
  readonly col: number;
}

export interface CCstCfgResult {
  readonly cfg: GenericCFG;
  readonly rootNode: SyntaxNode | null;
  readonly functions: string[];
  readonly unions: CUnionInfo[];
  readonly bitfields: CBitfieldInfo[];
  readonly functionPointerCalls: CFunctionPointerCallInfo[];
  readonly typedefs: CTypedefInfo[];
  readonly gotoLabels: CGotoLabelInfo[];
}

export type MisraPreprocessorRuleId =
  "MISRA-C:2012-Dir-4.9" | "MISRA-C:2012-Rule-20.5" | "MISRA-C:2012-Rule-20.7" | "MISRA-C:2012-Rule-20.10";

export interface MisraPreprocessorDiagnostic {
  readonly rule: MisraPreprocessorRuleId;
  readonly code: "MISRA_DIR_4_9" | "MISRA_20_5" | "MISRA_20_7" | "MISRA_20_10";
  readonly severity: "warning" | "error";
  readonly message: string;
  readonly line: number;
  readonly col: number;
  readonly macroName?: string | undefined;
  readonly parameterName?: string | undefined;
}

/**
 * Replaces C preprocessor directive lines (including backslash line continuations)
 * with spaces of identical length so WASM GLR CST byte/char offsets and line/col
 * positions remain exact.
 */
export function blankPreprocessorDirectives(source: string): string {
  const lines = source.split(/(\r?\n)/);
  let inDirectiveContinuation = false;
  let inBlockComment = false;
  const out: string[] = [];

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? "";
    const eol = lines[i + 1] ?? "";

    if (inDirectiveContinuation) {
      out.push(" ".repeat(line.length), eol);
      inDirectiveContinuation = /\\\s*$/.test(line);
      continue;
    }

    if (!inBlockComment && /^[ \t]*#/.test(line)) {
      out.push(" ".repeat(line.length), eol);
      inDirectiveContinuation = /\\\s*$/.test(line);
      continue;
    }

    // Track block comment state across non-directive lines
    let j = 0;
    let quote: string | null = null;
    while (j < line.length) {
      const ch = line[j];
      const next = line[j + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          j += 2;
          continue;
        }
        j++;
        continue;
      }
      if (quote) {
        if (ch === "\\" && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (ch === quote) quote = null;
        j++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j++;
      } else if (ch === "/" && next === "/") {
        break;
      } else if (ch === "/" && next === "*") {
        inBlockComment = true;
        j += 2;
      } else {
        j++;
      }
    }

    out.push(line, eol);
  }

  return out.join("");
}

function pos1Based(node: SyntaxNode): { line: number; col: number } {
  return {
    line: node.startPosition.row + 1,
    col: node.startPosition.column + 1,
  };
}

function nodeSlice(source: string, node: SyntaxNode): string {
  return source.slice(node.startOffset, node.endOffset);
}

function unwrapDeclaratorIdentifier(node: SyntaxNode | null): string {
  if (!node) return "";
  if (node.type === "IDENTIFIER") return node.text.trim();
  const byField = node.childForFieldName("name");
  if (byField) return byField.text.trim();
  for (const child of node.namedChildren) {
    if (
      child.type === "VariableDeclarator" ||
      child.type === "ArrayDeclarator" ||
      child.type === "FunctionDeclarator" ||
      child.type === "FunctionPointerDeclarator" ||
      child.type === "StructDeclarator" ||
      child.type === "Declarator" ||
      child.type === "IDENTIFIER"
    ) {
      const found = unwrapDeclaratorIdentifier(child);
      if (found) return found;
    }
  }
  return "";
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote: string | null = null;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < text.length) {
        cur += text[i + 1] ?? "";
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "(") {
      paren++;
      cur += ch;
    } else if (ch === ")") {
      paren = Math.max(0, paren - 1);
      cur += ch;
    } else if (ch === "[") {
      bracket++;
      cur += ch;
    } else if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
      cur += ch;
    } else if (ch === "{") {
      brace++;
      cur += ch;
    } else if (ch === "}") {
      brace = Math.max(0, brace - 1);
      cur += ch;
    } else if (ch === "," && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim().length > 0) parts.push(cur.trim());
  return parts;
}

function parseBitfieldWidth(expr: string): number {
  const trimmed = expr.trim();
  if (/^0[xX][0-9a-fA-F]+$/.test(trimmed)) return Number.parseInt(trimmed, 16);
  if (/^[0-9]+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  return Number.NaN;
}

function extractFieldDeclarationsFromList(
  listNode: SyntaxNode,
  ownerName: string,
  source: string,
  bitfieldsOut: CBitfieldInfo[],
): CUnionFieldInfo[] {
  const fields: CUnionFieldInfo[] = [];

  for (const child of listNode.namedChildren) {
    if (child.type !== "StructFieldDeclaration" && child.type !== "ERROR") continue;
    const rawField = nodeSlice(source, child).replace(/;\s*$/, "").trim();
    if (!rawField) continue;

    const { line, col } = pos1Based(child);
    const typeNode =
      child.childForFieldName("type") ??
      child.namedChildren.find((c) => c.type === "TypeSpecifier") ??
      child.descendantsOfType("TypeSpecifier")[0] ??
      null;
    const typeText = typeNode ? nodeSlice(source, typeNode).trim() : "";

    let declPart = rawField;
    if (typeNode && child.startOffset <= typeNode.startOffset && typeNode.endOffset <= child.endOffset) {
      declPart = source.slice(typeNode.endOffset, child.endOffset).replace(/;\s*$/, "").trim();
    } else if (typeText && rawField.startsWith(typeText)) {
      declPart = rawField.slice(typeText.length).trim();
    }

    const declarators = splitTopLevelCommas(declPart);
    if (declarators.length === 0) {
      const anonMatch = /^:\s*(.+)$/.exec(declPart);
      if (anonMatch) {
        const widthExpr = (anonMatch[1] ?? "").trim();
        const width = parseBitfieldWidth(widthExpr);
        fields.push({
          name: "(anonymous)",
          type: typeText || "int",
          bitWidth: Number.isNaN(width) ? undefined : width,
        });
        bitfieldsOut.push({
          structOrUnionName: ownerName,
          fieldName: "(anonymous)",
          type: typeText || "int",
          width,
          widthExpr,
          line,
          col,
        });
      }
      continue;
    }

    for (const decl of declarators) {
      const bitMatch = /^(?:\*+\s*)?([A-Za-z_][A-Za-z0-9_]*)?\s*:\s*(.+)$/.exec(decl);
      if (bitMatch) {
        const fieldName = (bitMatch[1] ?? "").trim() || "(anonymous)";
        const widthExpr = (bitMatch[2] ?? "").trim();
        const width = parseBitfieldWidth(widthExpr);
        fields.push({
          name: fieldName,
          type: typeText || "int",
          bitWidth: Number.isNaN(width) ? undefined : width,
        });
        bitfieldsOut.push({
          structOrUnionName: ownerName,
          fieldName,
          type: typeText || "int",
          width,
          widthExpr,
          line,
          col,
        });
      } else if (child.type === "StructFieldDeclaration") {
        const fnPtrMatch = /\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\(/.exec(decl);
        if (fnPtrMatch && fnPtrMatch[1]) {
          fields.push({ name: fnPtrMatch[1], type: `${typeText} ${decl}`.trim() });
        } else {
          const idMatch = /^(?:\*+\s*)*([A-Za-z_][A-Za-z0-9_]*)/.exec(decl);
          if (idMatch && idMatch[1]) {
            fields.push({ name: idMatch[1], type: typeText || "int" });
          }
        }
      }
    }
  }

  return fields;
}

function unwrapCalleeExpression(calleeNode: SyntaxNode | null): {
  kind: "ident" | "deref_ident" | "member" | "other";
  name: string;
} {
  let cur: SyntaxNode | null = calleeNode;
  while (cur) {
    if (cur.type === "PostfixExpression") {
      cur = cur.namedChildren[0] ?? null;
      continue;
    }
    if (cur.type === "PrimaryExpression") {
      const ident = cur.childForFieldName("name") ?? cur.namedChildren.find((c) => c.type === "IDENTIFIER") ?? null;
      if (ident) {
        return { kind: "ident", name: ident.text.trim() };
      }
      const innerExpr =
        cur.childForFieldName("expression") ?? cur.namedChildren.find((c) => c.type === "Expression") ?? null;
      if (innerExpr) {
        cur = innerExpr;
        continue;
      }
      break;
    }
    if (cur.type === "Expression") {
      cur = cur.namedChildren[0] ?? null;
      continue;
    }
    if (cur.type === "UnaryExpression") {
      const raw = cur.text.trim();
      if (raw.startsWith("*")) {
        const operand = cur.childForFieldName("operand") ?? cur.namedChildren[0] ?? null;
        const inner = unwrapCalleeExpression(operand);
        if (inner.name) {
          return { kind: "deref_ident", name: inner.name };
        }
      }
      break;
    }
    if (cur.type === "MemberExpression" || cur.type === "PointerMemberExpression") {
      const fieldNode = cur.childForFieldName("field") ?? cur.namedChildren[1] ?? null;
      const targetNode = cur.childForFieldName("target") ?? cur.namedChildren[0] ?? null;
      const sep = cur.type === "PointerMemberExpression" ? "->" : ".";
      const targetText = targetNode?.text.trim() ?? "";
      const fieldText = fieldNode?.text.trim() ?? "";
      return { kind: "member", name: `${targetText}${sep}${fieldText}` };
    }
    if (cur.type === "IDENTIFIER") {
      return { kind: "ident", name: cur.text.trim() };
    }
    break;
  }
  return { kind: "other", name: calleeNode?.text.trim() ?? "" };
}

interface LoopTarget {
  breakTarget: number;
  continueTarget?: number | undefined;
}

interface SwitchCaseArm {
  kind: "case" | "default";
  conditionExpr?: string | undefined;
  nodes: SyntaxNode[];
  line: number;
  col: number;
}

/**
 * Lowers a C11 source string via the WASM GLR parser (`parseC`) into a `@modelscript/runtime`
 * `GenericCFG` while collecting C11 metadata (`unions`, `bitfields`, `functionPointerCalls`,
 * `typedefs`, `gotoLabels`).
 */
export async function lowerCCstToCfg(source: string): Promise<CCstCfgResult> {
  const blanked = blankPreprocessorDirectives(source);
  const root = await parseC(blanked);
  return lowerParsedCCstToCfg(source, root);
}

/**
 * Synchronously lowers a C11 source string via the WASM GLR parser
 * (`getOrLoadLanguageWasmParser("c", import.meta.url, createWasmParserSync)`)
 * into a `@modelscript/runtime` `GenericCFG`.
 */
export function lowerCCstToCfgSync(source: string): CCstCfgResult {
  const blanked = blankPreprocessorDirectives(source);
  const parser = getOrLoadLanguageWasmParser("c", import.meta.url, createWasmParserSync);
  const tree = parser.parse(blanked);
  const root = (tree?.rootNode as SyntaxNode | undefined) ?? null;
  return lowerParsedCCstToCfg(source, root);
}

function lowerParsedCCstToCfg(source: string, root: SyntaxNode | null): CCstCfgResult {
  const cfg = new GenericCFG();
  const entry = cfg.createBlock("entry");
  const exit = cfg.createBlock("exit");
  cfg.exitBlockIds.add(exit.id);

  const functions: string[] = [];
  const unions: CUnionInfo[] = [];
  const bitfields: CBitfieldInfo[] = [];
  const functionPointerCalls: CFunctionPointerCallInfo[] = [];
  const typedefs: CTypedefInfo[] = [];
  const gotoLabels: CGotoLabelInfo[] = [];

  const seenAggregateIds = new Set<number>();
  const fnPtrTypedefs = new Set<string>();
  const fnPtrVarTypes = new Map<string, string>();
  const seenCallIds = new Set<number>();

  if (!root) {
    cfg.addEdge(entry.id, exit.id, CFGEdgeKind.Normal);
    return {
      cfg,
      rootNode: null,
      functions,
      unions,
      bitfields,
      functionPointerCalls,
      typedefs,
      gotoLabels,
    };
  }

  function collectAggregatesInSubtree(node: SyntaxNode, isTypedefContext: boolean, typedefAlias?: string): void {
    const structNodes = node.descendantsOfType(["StructSpecifier", "UnionSpecifier"]);
    for (const agg of structNodes) {
      if (seenAggregateIds.has(agg.id)) continue;
      const body =
        agg.childForFieldName("body") ?? agg.namedChildren.find((c) => c.type === "StructDeclarationList") ?? null;
      if (!body) continue;
      seenAggregateIds.add(agg.id);

      const tagName = agg.childForFieldName("name")?.text.trim() ?? "";
      const displayName = tagName || typedefAlias || "(anonymous)";
      const { line, col } = pos1Based(agg);
      const fields = extractFieldDeclarationsFromList(body, displayName, source, bitfields);

      if (agg.type === "UnionSpecifier") {
        unions.push({
          name: displayName,
          isTypedef: isTypedefContext,
          fields,
          line,
          col,
        });
      }
    }
  }

  function processDeclarationNode(declNode: SyntaxNode, targetBlock: BasicBlock | null): void {
    const raw = nodeSlice(source, declNode).trim();
    const { line, col } = pos1Based(declNode);
    const storageNode =
      declNode.childForFieldName("storage") ??
      declNode.namedChildren.find((c) => c.type === "StorageClassSpecifier") ??
      null;
    const isTypedef = storageNode?.text.trim() === "typedef";

    const typeNode =
      declNode.childForFieldName("type") ?? declNode.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
    const typeText = typeNode ? nodeSlice(source, typeNode).trim() : "";

    if (isTypedef) {
      // Detect typedef function pointer: `typedef Ret (*alias)(params);`
      const fnPtrTypedefMatch =
        /^typedef\s+([\s\S]+?)\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\(([\s\S]*)\)\s*;?$/.exec(raw);
      if (fnPtrTypedefMatch && fnPtrTypedefMatch[2]) {
        const retType = (fnPtrTypedefMatch[1] ?? "").trim();
        const alias = fnPtrTypedefMatch[2].trim();
        const paramsText = (fnPtrTypedefMatch[3] ?? "").trim();
        const targetType = `${retType} (*)(${paramsText})`;
        fnPtrTypedefs.add(alias);
        typedefs.push({
          alias,
          targetType,
          isFunctionPointer: true,
          isUnion: false,
          isStruct: false,
          line,
          col,
        });
        if (targetBlock) {
          targetBlock.addInstruction(
            cfg.createInstruction("c_typedef", alias, [targetType], {
              startOffset: declNode.startOffset,
              endOffset: declNode.endOffset,
              line,
              col,
            }),
          );
        }
        return;
      }

      const initList =
        declNode.childForFieldName("declarators") ??
        declNode.namedChildren.find((c) => c.type === "InitDeclaratorList") ??
        null;
      const aliases: string[] = [];
      if (initList) {
        for (const initDecl of initList.namedChildren) {
          const d = initDecl.childForFieldName("declarator") ?? initDecl.namedChildren[0] ?? null;
          const id = unwrapDeclaratorIdentifier(d);
          if (id) aliases.push(id);
        }
      }

      const hasUnion = Boolean(typeNode?.descendantsOfType("UnionSpecifier").length);
      const hasStruct = Boolean(typeNode?.descendantsOfType("StructSpecifier").length);
      collectAggregatesInSubtree(declNode, true, aliases[0]);

      for (const alias of aliases) {
        typedefs.push({
          alias,
          targetType: typeText,
          isFunctionPointer: fnPtrTypedefs.has(typeText),
          isUnion: hasUnion,
          isStruct: hasStruct,
          line,
          col,
        });
        if (fnPtrTypedefs.has(typeText)) {
          fnPtrTypedefs.add(alias);
        }
        if (targetBlock) {
          targetBlock.addInstruction(
            cfg.createInstruction("c_typedef", alias, [typeText], {
              startOffset: declNode.startOffset,
              endOffset: declNode.endOffset,
              line,
              col,
            }),
          );
        }
      }
      return;
    }

    collectAggregatesInSubtree(declNode, false);

    // Variable declarations
    const initList =
      declNode.childForFieldName("declarators") ??
      declNode.namedChildren.find((c) => c.type === "InitDeclaratorList") ??
      null;
    if (initList) {
      for (const initDecl of initList.namedChildren) {
        const d = initDecl.childForFieldName("declarator") ?? initDecl.namedChildren[0] ?? null;
        const varName = unwrapDeclaratorIdentifier(d);
        const initExpr = initDecl.childForFieldName("initializer") ?? initDecl.namedChildren[1] ?? null;
        if (varName && (fnPtrTypedefs.has(typeText) || d?.descendantsOfType("FunctionPointerDeclarator").length)) {
          fnPtrVarTypes.set(varName, typeText || "fnptr");
        }
        if (initExpr && targetBlock) {
          collectCallsInNode(initExpr, targetBlock);
        }
        if (varName && targetBlock) {
          targetBlock.addInstruction(
            cfg.createInstruction("c_decl", varName, initExpr ? [typeText, initExpr.text.trim()] : [typeText], {
              startOffset: initDecl.startOffset,
              endOffset: initDecl.endOffset,
              line,
              col,
            }),
          );
        }
      }
    }
  }

  function collectCallsInNode(node: SyntaxNode, block: BasicBlock): void {
    const calls = node.descendantsOfType("CallExpression");
    for (const call of calls) {
      if (seenCallIds.has(call.id)) continue;
      seenCallIds.add(call.id);

      const calleeNode = call.childForFieldName("callee") ?? call.namedChildren[0] ?? null;
      const info = unwrapCalleeExpression(calleeNode);
      const argsNode =
        call.childForFieldName("arguments") ?? call.namedChildren.find((c) => c.type === "ArgumentList") ?? null;
      const args = argsNode ? argsNode.namedChildren.map((a) => a.text.trim()) : [];
      const { line, col } = pos1Based(call);

      const isKnownFnPtrVar = info.kind === "ident" && fnPtrVarTypes.has(info.name);
      const isFnPtr = info.kind === "deref_ident" || info.kind === "member" || isKnownFnPtrVar;

      if (isFnPtr) {
        const declaredType = fnPtrVarTypes.get(info.name);
        functionPointerCalls.push({
          callee: info.name,
          isDereferenced: info.kind === "deref_ident",
          arguments: args,
          declaredType,
          blockId: block.id,
          line,
          col,
        });
        block.addInstruction(
          cfg.createInstruction("c_fnptr_call", undefined, [info.name, ...args], {
            isDereferenced: info.kind === "deref_ident",
            declaredType,
            startOffset: call.startOffset,
            endOffset: call.endOffset,
            line,
            col,
          }),
        );
      } else {
        block.addInstruction(
          cfg.createInstruction("c_call", undefined, [info.name, ...args], {
            startOffset: call.startOffset,
            endOffset: call.endOffset,
            line,
            col,
          }),
        );
      }
    }
  }

  class FunctionBodyLowerer {
    private readonly loopStack: LoopTarget[] = [];
    private readonly labelBlocks = new Map<string, BasicBlock>();
    private readonly definedLabels = new Set<string>();
    private readonly pendingGotos: { fromBlock: BasicBlock; name: string; line: number; col: number }[] = [];

    constructor(private readonly returnTargetId: number) {}

    private getOrCreateLabelBlock(labelName: string): BasicBlock {
      const existing = this.labelBlocks.get(labelName);
      if (existing) return existing;
      const blk = cfg.createBlock(`label_${labelName}`);
      this.labelBlocks.set(labelName, blk);
      return blk;
    }

    private emitGoto(name: string, cur: BasicBlock, line: number, col: number): null {
      const target = this.getOrCreateLabelBlock(name);
      cur.addInstruction(cfg.createInstruction("c_goto", undefined, [name], { line, col }));
      cfg.addEdge(cur.id, target.id, CFGEdgeKind.Normal);
      this.pendingGotos.push({ fromBlock: cur, name, line, col });
      return null;
    }

    private defineLabel(name: string, cur: BasicBlock | null, line: number, col: number): BasicBlock {
      const blk = this.getOrCreateLabelBlock(name);
      this.definedLabels.add(name);
      if (cur !== null && cur.id !== blk.id) {
        cfg.addEdge(cur.id, blk.id, CFGEdgeKind.Normal);
      }
      blk.addInstruction(cfg.createInstruction("c_label", name, [name], { line, col }));
      gotoLabels.push({
        name,
        kind: "label",
        resolved: true,
        blockId: blk.id,
        targetBlockId: blk.id,
        line,
        col,
      });
      return blk;
    }

    finalizeGotos(): void {
      for (const g of this.pendingGotos) {
        const resolved = this.definedLabels.has(g.name);
        const targetBlk = resolved ? this.labelBlocks.get(g.name) : undefined;
        gotoLabels.push({
          name: g.name,
          kind: "goto",
          resolved,
          blockId: g.fromBlock.id,
          targetBlockId: targetBlk?.id,
          line: g.line,
          col: g.col,
        });
      }
    }

    private extractGotoTarget(node: SyntaxNode): string | null {
      if (node.type === "GotoStatement") {
        const lbl = node.childForFieldName("label") ?? node.namedChildren.find((c) => c.type === "IDENTIFIER") ?? null;
        if (lbl) return lbl.text.trim();
      }
      if (node.type === "Declaration") {
        const typeNode = node.childForFieldName("type") ?? node.namedChildren[0] ?? null;
        if (typeNode?.text.trim() === "goto") {
          const initList = node.childForFieldName("declarators") ?? node.namedChildren[1] ?? null;
          const id = unwrapDeclaratorIdentifier(initList?.namedChildren[0] ?? null);
          if (id) return id;
        }
      }
      if (node.type === "ERROR") {
        const m = /^goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;?$/.exec(nodeSlice(source, node).trim());
        if (m && m[1]) return m[1];
      }
      return null;
    }

    private extractLabelName(node: SyntaxNode): string | null {
      const target = node.type === "Statement" ? (node.namedChildren[0] ?? node) : node;
      if (target.type === "LabeledStatement") {
        const lbl =
          target.childForFieldName("label") ?? target.namedChildren.find((c) => c.type === "IDENTIFIER") ?? null;
        if (lbl) return lbl.text.trim();
      }
      if (target.type !== "ERROR") return null;
      const txt = nodeSlice(source, target).trim();
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:$/.exec(txt);
      if (!m || !m[1]) return null;
      if (m[1] === "default") return null;
      return m[1];
    }

    private extractSwitchCondition(switchErrNode: SyntaxNode): string {
      const callNode = switchErrNode.descendantsOfType("CallExpression")[0];
      if (callNode) {
        const args = callNode.childForFieldName("arguments") ?? callNode.namedChildren[1] ?? null;
        if (args) return nodeSlice(source, args).trim();
      }
      const raw = nodeSlice(source, switchErrNode).trim();
      const m = /^switch\s*\(([\s\S]*)\)$/.exec(raw);
      return m && m[1] ? m[1].trim() : raw;
    }

    private parseCaseOrDefaultBoundary(node: SyntaxNode): { kind: "case" | "default"; expr?: string } | null {
      const target = node.type === "Statement" ? (node.namedChildren[0] ?? node) : node;
      if (target.type === "DefaultClause") {
        return { kind: "default" };
      }
      if (target.type === "CaseClause") {
        const valNode = target.childForFieldName("value") ?? target.namedChildren[0] ?? null;
        return { kind: "case", expr: valNode ? nodeSlice(source, valNode).trim() : "" };
      }
      if (target.type !== "ERROR") return null;
      const raw = nodeSlice(source, target).trim();
      if (/^default\s*:$/.test(raw)) {
        return { kind: "default" };
      }
      const caseMatch = /^case\s+([\s\S]+?)\s*:$/.exec(raw);
      if (caseMatch && caseMatch[1]) {
        return { kind: "case", expr: caseMatch[1].trim() };
      }
      return null;
    }

    private splitSwitchArms(compoundNode: SyntaxNode): SwitchCaseArm[] {
      const children = compoundNode.namedChildren;
      const arms: SwitchCaseArm[] = [];
      let currentArm: SwitchCaseArm | null = null;

      for (let i = 0; i < children.length; i++) {
        const ch = children[i];
        if (!ch) continue;
        const boundary = this.parseCaseOrDefaultBoundary(ch);
        if (boundary) {
          const { line, col } = pos1Based(ch);
          currentArm = {
            kind: boundary.kind,
            conditionExpr: boundary.expr,
            nodes: [],
            line,
            col,
          };
          arms.push(currentArm);
          continue;
        }
        // Handle split `ERROR("case")` followed by `ERROR("2 :")`
        if (ch.type === "ERROR" && nodeSlice(source, ch).trim() === "case" && i + 1 < children.length) {
          const next = children[i + 1];
          if (next && next.type === "ERROR") {
            const nextTxt = nodeSlice(source, next).trim();
            const m = /^([\s\S]+?)\s*:$/.exec(nextTxt);
            if (m && m[1]) {
              const { line, col } = pos1Based(ch);
              currentArm = {
                kind: "case",
                conditionExpr: m[1].trim(),
                nodes: [],
                line,
                col,
              };
              arms.push(currentArm);
              i++;
              continue;
            }
          }
        }
        if (currentArm) {
          currentArm.nodes.push(ch);
        }
      }
      return arms;
    }

    private lowerSwitch(
      switchCond: string,
      bodyNode: SyntaxNode,
      cur: BasicBlock,
      line: number,
      col: number,
    ): BasicBlock | null {
      cur.addInstruction(cfg.createInstruction("c_switch", undefined, [switchCond], { line, col }));
      const exitBlock = cfg.createBlock("switch_exit");
      const prevContinue = this.loopStack[this.loopStack.length - 1]?.continueTarget;
      this.loopStack.push({ breakTarget: exitBlock.id, continueTarget: prevContinue });

      const compound =
        bodyNode.type === "CompoundStatement"
          ? bodyNode
          : (bodyNode.namedChildren.find((c) => c.type === "CompoundStatement") ?? bodyNode);
      const arms = this.splitSwitchArms(compound);

      let hasDefault = false;
      let prevFallthrough: BasicBlock | null = null;

      for (const arm of arms) {
        if (arm.kind === "default") hasDefault = true;
        const armLabel =
          arm.kind === "default"
            ? "switch_default"
            : `switch_case_${(arm.conditionExpr ?? "val").replace(/[^A-Za-z0-9_]/g, "_")}`;
        const armBlock = cfg.createBlock(armLabel);

        if (arm.kind === "default") {
          cfg.addEdge(cur.id, armBlock.id, CFGEdgeKind.FalseBranch, `default(${switchCond})`);
        } else {
          cfg.addEdge(cur.id, armBlock.id, CFGEdgeKind.TrueBranch, `${switchCond} == ${arm.conditionExpr ?? ""}`);
        }

        if (prevFallthrough !== null) {
          cfg.addEdge(prevFallthrough.id, armBlock.id, CFGEdgeKind.Normal);
        }

        prevFallthrough = this.lowerNodeList(arm.nodes, armBlock);
      }

      if (prevFallthrough !== null) {
        cfg.addEdge(prevFallthrough.id, exitBlock.id, CFGEdgeKind.Normal);
      }
      if (!hasDefault) {
        cfg.addEdge(cur.id, exitBlock.id, CFGEdgeKind.FalseBranch, `!(matched ${switchCond})`);
      }

      this.loopStack.pop();
      return exitBlock.predecessors.length > 0 ? exitBlock : null;
    }

    lowerNodeList(nodes: readonly SyntaxNode[], startBlock: BasicBlock | null): BasicBlock | null {
      let cur = startBlock;
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (!node) continue;

        // Labels can reopen reachability even when `cur === null` (e.g. right after `goto`/`return`)
        const labelName = this.extractLabelName(node);
        if (labelName) {
          const { line, col } = pos1Based(node);
          cur = this.defineLabel(labelName, cur, line, col);
          continue;
        }

        if (cur === null) {
          // Still check nested labels inside compound blocks if any
          continue;
        }

        // Handle local function-pointer declaration pattern:
        // `Declaration("int")` followed by `Statement(ExpressionStatement("(*fp)(int, int) = add"))`
        if (
          node.type === "Declaration" &&
          !node.childForFieldName("declarators") &&
          !node.namedChildren.some((c) => c.type === "InitDeclaratorList") &&
          i + 1 < nodes.length
        ) {
          const nextNode = nodes[i + 1];
          if (nextNode) {
            const combined = `${nodeSlice(source, node).trim()} ${nodeSlice(source, nextNode).trim()}`;
            const fnPtrDeclMatch =
              /^([\s\S]+?)\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\(([^)]*)\)\s*(?:=\s*([\s\S]+?))?\s*;$/.exec(
                combined,
              );
            if (fnPtrDeclMatch && fnPtrDeclMatch[2]) {
              const varName = fnPtrDeclMatch[2].trim();
              const declType = `${(fnPtrDeclMatch[1] ?? "").trim()} (*)(${(fnPtrDeclMatch[3] ?? "").trim()})`;
              const initRhs = fnPtrDeclMatch[4]?.trim();
              const { line, col } = pos1Based(node);
              fnPtrVarTypes.set(varName, declType);
              cur.addInstruction(
                cfg.createInstruction("c_decl", varName, initRhs ? [declType, initRhs] : [declType], {
                  isFunctionPointer: true,
                  line,
                  col,
                }),
              );
              i++;
              continue;
            }
          }
        }

        // Handle `ERROR("switch (k)")` followed by `Statement(CompoundStatement)`
        if (node.type === "ERROR" && /^switch\s*\(/.test(nodeSlice(source, node).trim()) && i + 1 < nodes.length) {
          const bodyNode = nodes[i + 1];
          if (bodyNode && (bodyNode.type === "Statement" || bodyNode.type === "CompoundStatement")) {
            const { line, col } = pos1Based(node);
            const switchCond = this.extractSwitchCondition(node);
            cur = this.lowerSwitch(switchCond, bodyNode, cur, line, col);
            i++;
            continue;
          }
        }

        cur = this.lowerSingleNode(node, cur);
      }
      return cur;
    }

    private lowerSingleNode(node: SyntaxNode, cur: BasicBlock): BasicBlock | null {
      const target = node.type === "Statement" ? (node.namedChildren[0] ?? node) : node;
      const { line, col } = pos1Based(target);

      const gotoTarget = this.extractGotoTarget(target);
      if (gotoTarget) {
        return this.emitGoto(gotoTarget, cur, line, col);
      }

      switch (target.type) {
        case "CompoundStatement":
          return this.lowerNodeList(target.namedChildren, cur);

        case "SwitchStatement": {
          const condNode =
            target.childForFieldName("condition") ?? target.namedChildren.find((c) => c.type === "Expression") ?? null;
          const bodyNode =
            target.childForFieldName("body") ??
            target.namedChildren.find((c) => c.type === "Statement" || c.type === "CompoundStatement") ??
            null;
          const switchCond = condNode ? nodeSlice(source, condNode).trim() : "0";
          if (bodyNode) {
            return this.lowerSwitch(switchCond, bodyNode, cur, line, col);
          }
          return cur;
        }

        case "Declaration":
          processDeclarationNode(target, cur);
          return cur;

        case "ExpressionStatement": {
          const expr = target.childForFieldName("expr") ?? target.namedChildren[0] ?? null;
          if (expr) {
            collectCallsInNode(expr, cur);
            const assignNode = expr.descendantsOfType("AssignmentExpression")[0];
            if (assignNode) {
              const lhs = assignNode.childForFieldName("left") ?? assignNode.namedChildren[0] ?? null;
              const rhs = assignNode.childForFieldName("right") ?? assignNode.namedChildren[1] ?? null;
              const opNode = assignNode.childForFieldName("operator");
              cur.addInstruction(
                cfg.createInstruction(
                  "c_assign",
                  lhs?.text.trim() ?? "",
                  [opNode?.text.trim() ?? "=", rhs?.text.trim() ?? ""],
                  { startOffset: target.startOffset, endOffset: target.endOffset, line, col },
                ),
              );
            } else {
              cur.addInstruction(
                cfg.createInstruction("c_expr", undefined, [nodeSlice(source, expr).trim()], {
                  startOffset: target.startOffset,
                  endOffset: target.endOffset,
                  line,
                  col,
                }),
              );
            }
          }
          return cur;
        }

        case "IfStatement": {
          const condNode =
            target.childForFieldName("condition") ?? target.namedChildren.find((c) => c.type === "Expression") ?? null;
          const condText = condNode ? nodeSlice(source, condNode).trim() : "1";
          if (condNode) collectCallsInNode(condNode, cur);

          cur.addInstruction(
            cfg.createInstruction("c_branch", undefined, [condText], {
              startOffset: target.startOffset,
              endOffset: target.endOffset,
              line,
              col,
            }),
          );

          const named = target.namedChildren;
          // Handle `if (cond) goto lbl;` where CST emits [Expression, ERROR("goto"), Statement(lbl)]
          const errGotoIdx = named.findIndex((c) => c.type === "ERROR" && nodeSlice(source, c).trim() === "goto");
          if (errGotoIdx !== -1) {
            const labelStmt = named[errGotoIdx + 1];
            const labelName = labelStmt ? nodeSlice(source, labelStmt).replace(/;\s*$/, "").trim() : "";
            const thenBlock = cfg.createBlock("if_then");
            const mergeBlock = cfg.createBlock("if_merge");
            cfg.addEdge(cur.id, thenBlock.id, CFGEdgeKind.TrueBranch, condText);
            cfg.addEdge(cur.id, mergeBlock.id, CFGEdgeKind.FalseBranch, `!(${condText})`);
            if (labelName) {
              this.emitGoto(labelName, thenBlock, line, col);
            }
            const remaining = named.slice(errGotoIdx + 2).filter((c) => c.type === "Statement");
            if (remaining.length > 0 && remaining[0]) {
              const elseBlock = cfg.createBlock("if_else");
              cfg.addEdge(cur.id, elseBlock.id, CFGEdgeKind.FalseBranch, `!(${condText})`);
              const elseEnd = this.lowerSingleNode(remaining[0], elseBlock);
              if (elseEnd !== null) cfg.addEdge(elseEnd.id, mergeBlock.id, CFGEdgeKind.Normal);
            }
            return mergeBlock;
          }

          const stmts = named.filter((c) => c.type === "Statement" || c.type === "CompoundStatement");
          const consNode = target.childForFieldName("consequence") ?? stmts[0] ?? null;
          const altNode = target.childForFieldName("alternative") ?? stmts[1] ?? null;

          const thenBlock = cfg.createBlock("if_then");
          cfg.addEdge(cur.id, thenBlock.id, CFGEdgeKind.TrueBranch, condText);
          const thenEnd = consNode ? this.lowerSingleNode(consNode, thenBlock) : thenBlock;

          if (altNode) {
            const elseBlock = cfg.createBlock("if_else");
            cfg.addEdge(cur.id, elseBlock.id, CFGEdgeKind.FalseBranch, `!(${condText})`);
            const elseEnd = this.lowerSingleNode(altNode, elseBlock);
            if (thenEnd === null && elseEnd === null) return null;
            const mergeBlock = cfg.createBlock("if_merge");
            if (thenEnd !== null) cfg.addEdge(thenEnd.id, mergeBlock.id, CFGEdgeKind.Normal);
            if (elseEnd !== null) cfg.addEdge(elseEnd.id, mergeBlock.id, CFGEdgeKind.Normal);
            return mergeBlock;
          }

          const mergeBlock = cfg.createBlock("if_merge");
          cfg.addEdge(cur.id, mergeBlock.id, CFGEdgeKind.FalseBranch, `!(${condText})`);
          if (thenEnd !== null) cfg.addEdge(thenEnd.id, mergeBlock.id, CFGEdgeKind.Normal);
          return mergeBlock;
        }

        case "WhileStatement": {
          const condNode =
            target.childForFieldName("condition") ?? target.namedChildren.find((c) => c.type === "Expression") ?? null;
          const bodyNode =
            target.childForFieldName("body") ??
            target.namedChildren.find((c) => c.type === "Statement" || c.type === "CompoundStatement") ??
            null;
          const condText = condNode ? nodeSlice(source, condNode).trim() : "1";

          const headerBlock = cfg.createBlock("while_header");
          const bodyBlock = cfg.createBlock("while_body");
          const exitBlock = cfg.createBlock("while_exit");

          cfg.addEdge(cur.id, headerBlock.id, CFGEdgeKind.Normal);
          if (condNode) collectCallsInNode(condNode, headerBlock);
          headerBlock.addInstruction(cfg.createInstruction("c_branch", undefined, [condText], { line, col }));
          cfg.addEdge(headerBlock.id, bodyBlock.id, CFGEdgeKind.TrueBranch, condText);
          cfg.addEdge(headerBlock.id, exitBlock.id, CFGEdgeKind.FalseBranch, `!(${condText})`);

          this.loopStack.push({ breakTarget: exitBlock.id, continueTarget: headerBlock.id });
          const bodyEnd = bodyNode ? this.lowerSingleNode(bodyNode, bodyBlock) : bodyBlock;
          this.loopStack.pop();

          if (bodyEnd !== null) cfg.addEdge(bodyEnd.id, headerBlock.id, CFGEdgeKind.Normal);
          return exitBlock;
        }

        case "DoWhileStatement": {
          const bodyNode =
            target.childForFieldName("body") ??
            target.namedChildren.find((c) => c.type === "Statement" || c.type === "CompoundStatement") ??
            null;
          const condNode =
            target.childForFieldName("condition") ?? target.namedChildren.find((c) => c.type === "Expression") ?? null;
          const condText = condNode ? nodeSlice(source, condNode).trim() : "1";

          const bodyBlock = cfg.createBlock("do_body");
          const condBlock = cfg.createBlock("do_cond");
          const exitBlock = cfg.createBlock("do_exit");

          cfg.addEdge(cur.id, bodyBlock.id, CFGEdgeKind.Normal);
          this.loopStack.push({ breakTarget: exitBlock.id, continueTarget: condBlock.id });
          const bodyEnd = bodyNode ? this.lowerSingleNode(bodyNode, bodyBlock) : bodyBlock;
          this.loopStack.pop();

          if (bodyEnd !== null) cfg.addEdge(bodyEnd.id, condBlock.id, CFGEdgeKind.Normal);
          if (condNode) collectCallsInNode(condNode, condBlock);
          condBlock.addInstruction(cfg.createInstruction("c_branch", undefined, [condText], { line, col }));
          cfg.addEdge(condBlock.id, bodyBlock.id, CFGEdgeKind.TrueBranch, condText);
          cfg.addEdge(condBlock.id, exitBlock.id, CFGEdgeKind.FalseBranch, `!(${condText})`);
          return exitBlock;
        }

        case "ForStatement": {
          const initNode =
            target.childForFieldName("init") ??
            target.namedChildren.find((c) => c.type === "Declaration" || c.type === "ExpressionStatement") ??
            null;
          const exprs = target.namedChildren.filter((c) => c.type === "Expression");
          const condNode = target.childForFieldName("condition") ?? exprs[0] ?? null;
          const stepNode = target.childForFieldName("step") ?? exprs[1] ?? null;
          const bodyNode =
            target.childForFieldName("body") ??
            target.namedChildren.find((c) => c.type === "Statement" || c.type === "CompoundStatement") ??
            null;

          let preHeader: BasicBlock | null = cur;
          if (initNode) {
            preHeader = this.lowerSingleNode(initNode, cur);
          }

          const headerBlock = cfg.createBlock("for_header");
          const bodyBlock = cfg.createBlock("for_body");
          const stepBlock = cfg.createBlock("for_step");
          const exitBlock = cfg.createBlock("for_exit");

          if (preHeader !== null) cfg.addEdge(preHeader.id, headerBlock.id, CFGEdgeKind.Normal);
          const condText = condNode ? nodeSlice(source, condNode).trim() : "1";
          if (condNode) collectCallsInNode(condNode, headerBlock);
          headerBlock.addInstruction(cfg.createInstruction("c_branch", undefined, [condText], { line, col }));
          cfg.addEdge(headerBlock.id, bodyBlock.id, CFGEdgeKind.TrueBranch, condText);
          cfg.addEdge(headerBlock.id, exitBlock.id, CFGEdgeKind.FalseBranch, `!(${condText})`);

          this.loopStack.push({ breakTarget: exitBlock.id, continueTarget: stepBlock.id });
          const bodyEnd = bodyNode ? this.lowerSingleNode(bodyNode, bodyBlock) : bodyBlock;
          this.loopStack.pop();

          if (bodyEnd !== null) cfg.addEdge(bodyEnd.id, stepBlock.id, CFGEdgeKind.Normal);
          if (stepNode) {
            collectCallsInNode(stepNode, stepBlock);
            stepBlock.addInstruction(
              cfg.createInstruction("c_expr", undefined, [nodeSlice(source, stepNode).trim()], { line, col }),
            );
          }
          cfg.addEdge(stepBlock.id, headerBlock.id, CFGEdgeKind.Normal);
          return exitBlock;
        }

        case "ReturnStatement": {
          const valNode =
            target.childForFieldName("value") ?? target.namedChildren.find((c) => c.type === "Expression") ?? null;
          if (valNode) collectCallsInNode(valNode, cur);
          cur.addInstruction(
            cfg.createInstruction("c_return", undefined, valNode ? [nodeSlice(source, valNode).trim()] : [], {
              startOffset: target.startOffset,
              endOffset: target.endOffset,
              line,
              col,
            }),
          );
          cfg.addEdge(cur.id, this.returnTargetId, CFGEdgeKind.Return);
          return null;
        }

        case "BreakStatement": {
          cur.addInstruction(cfg.createInstruction("c_break", undefined, undefined, { line, col }));
          const top = this.loopStack[this.loopStack.length - 1];
          if (top) {
            cfg.addEdge(cur.id, top.breakTarget, CFGEdgeKind.Normal);
          }
          return null;
        }

        case "ContinueStatement": {
          cur.addInstruction(cfg.createInstruction("c_continue", undefined, undefined, { line, col }));
          for (let i = this.loopStack.length - 1; i >= 0; i--) {
            const targetId = this.loopStack[i]?.continueTarget;
            if (targetId !== undefined) {
              cfg.addEdge(cur.id, targetId, CFGEdgeKind.Normal);
              break;
            }
          }
          return null;
        }

        default: {
          collectCallsInNode(target, cur);
          return cur;
        }
      }
    }
  }

  function lowerFunctionBody(
    fnName: string,
    paramRecords: { name: string; type: string; isFnPtr: boolean }[],
    bodyNodes: readonly SyntaxNode[],
    startBlock: BasicBlock,
    line: number,
    col: number,
  ): BasicBlock {
    functions.push(fnName);
    startBlock.addInstruction(cfg.createInstruction("c_func_enter", fnName, [fnName], { line, col }));
    for (const p of paramRecords) {
      if (p.isFnPtr) fnPtrVarTypes.set(p.name, p.type);
      startBlock.addInstruction(cfg.createInstruction("c_param", p.name, [p.type], { line, col }));
    }

    const funcExit = cfg.createBlock(`func_exit_${fnName}`);
    const bodyLowerer = new FunctionBodyLowerer(funcExit.id);
    const bodyEnd = bodyLowerer.lowerNodeList(bodyNodes, startBlock);
    bodyLowerer.finalizeGotos();
    if (bodyEnd !== null) {
      cfg.addEdge(bodyEnd.id, funcExit.id, CFGEdgeKind.Normal);
    }
    funcExit.addInstruction(cfg.createInstruction("c_func_exit", fnName, [fnName], { line, col }));
    return funcExit;
  }

  let currentTop: BasicBlock | null = entry;
  const topNodes = root.namedChildren;

  for (let i = 0; i < topNodes.length; i++) {
    const child = topNodes[i];
    if (!child) continue;

    if (child.type === "Declaration") {
      // Check if an earlier ERROR function header with `(*fp)(...)` spilled body statements into SourceFile
      const rawText = nodeSlice(source, child).trim();
      const prevNode = i > 0 ? topNodes[i - 1] : null;
      if (prevNode && prevNode.type === "ERROR") {
        // Already handled below when encountering ERROR header
      }
      if (/^return\b/.test(rawText)) {
        // Recovered top-level return from an ERROR-split function header
        const { line, col } = pos1Based(child);
        if (currentTop) {
          collectCallsInNode(child, currentTop);
          currentTop.addInstruction(cfg.createInstruction("c_return", undefined, [rawText], { line, col }));
          cfg.addEdge(currentTop.id, exit.id, CFGEdgeKind.Return);
          currentTop = null;
        }
        continue;
      }
      processDeclarationNode(child, currentTop);
      continue;
    }

    if (child.type === "FunctionDefinition") {
      const body =
        child.childForFieldName("body") ?? child.namedChildren.find((c) => c.type === "CompoundStatement") ?? null;
      const sigEndOffset = body ? body.startOffset : child.endOffset;
      const decl =
        child.descendantsOfType("FunctionDeclarator").find((d) => d.endOffset <= sigEndOffset) ??
        child.childForFieldName("declarator") ??
        child.namedChildren.find((c) => c.type === "FunctionDeclarator") ??
        null;
      const fnName = decl?.childForFieldName("name")?.text.trim() ?? "anonymous";
      const paramsList =
        decl?.childForFieldName("parameters") ?? decl?.namedChildren.find((c) => c.type === "ParameterList") ?? null;
      const paramRecords: { name: string; type: string; isFnPtr: boolean }[] = [];
      const seenParamNames = new Set<string>();

      const headerSlice = source.slice(child.startOffset, sigEndOffset);
      const fpParamRegex = /([A-Za-z_][A-Za-z0-9_\s*]*?)\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\(([^)]*)\)/g;
      let fpMatch: RegExpExecArray | null = fpParamRegex.exec(headerSlice);
      while (fpMatch !== null) {
        if (fpMatch[2]) {
          const pName = fpMatch[2].trim();
          seenParamNames.add(pName);
          paramRecords.push({
            name: pName,
            type: `${(fpMatch[1] ?? "").trim()} (*)(${(fpMatch[3] ?? "").trim()})`,
            isFnPtr: true,
          });
        }
        fpMatch = fpParamRegex.exec(headerSlice);
      }

      if (paramsList) {
        for (const p of paramsList.namedChildren) {
          if (p.type !== "ParameterDeclaration") continue;
          const pType = p.childForFieldName("type")?.text.trim() ?? "";
          const pDecl = p.childForFieldName("declarator") ?? null;
          const pName = unwrapDeclaratorIdentifier(pDecl);
          if (pName && !seenParamNames.has(pName)) {
            seenParamNames.add(pName);
            paramRecords.push({
              name: pName,
              type: pType,
              isFnPtr: fnPtrTypedefs.has(pType),
            });
          }
        }
      }

      const { line, col } = pos1Based(child);
      const fnBlock = currentTop ?? cfg.createBlock(`func_${fnName}`);
      currentTop = lowerFunctionBody(fnName, paramRecords, body ? body.namedChildren : [], fnBlock, line, col);
      continue;
    }

    // Recover functions whose parameter list had a raw C11 function pointer `int (*fp)(int, int)`
    // causing `FunctionDefinition` to split into `ERROR` + top-level body nodes.
    if (child.type === "ERROR") {
      const fnDecl = child.descendantsOfType("FunctionDeclarator")[0];
      if (fnDecl) {
        const fnName = fnDecl.childForFieldName("name")?.text.trim() ?? "anonymous";
        const { line, col } = pos1Based(child);
        const paramRecords: { name: string; type: string; isFnPtr: boolean }[] = [];

        // Gather consecutive ERROR nodes that make up the function signature until `{`
        let sigEnd = i;
        let sigText = nodeSlice(source, child);
        while (!sigText.includes("{") && sigEnd + 1 < topNodes.length) {
          const next = topNodes[sigEnd + 1];
          if (!next || next.type !== "ERROR") break;
          sigEnd++;
          sigText += " " + nodeSlice(source, next);
        }
        const fpParamRegex = /([A-Za-z_][A-Za-z0-9_\s*]*?)\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\(([^)]*)\)/g;
        let m: RegExpExecArray | null = fpParamRegex.exec(sigText);
        while (m !== null) {
          if (m[2]) {
            paramRecords.push({
              name: m[2].trim(),
              type: `${(m[1] ?? "").trim()} (*)(${(m[3] ?? "").trim()})`,
              isFnPtr: true,
            });
          }
          m = fpParamRegex.exec(sigText);
        }

        // Collect body nodes belonging to this recovered function
        const recoveredBody: SyntaxNode[] = [];
        for (let k = sigEnd + 1; k < topNodes.length; k++) {
          const bodyItem = topNodes[k];
          if (!bodyItem) break;
          if (bodyItem.type === "FunctionDefinition") break;
          if (bodyItem.type === "ERROR" && bodyItem.descendantsOfType("FunctionDeclarator").length > 0) break;
          recoveredBody.push(bodyItem);
          i = k;
        }

        const fnBlock = currentTop ?? cfg.createBlock(`func_${fnName}`);
        currentTop = lowerFunctionBody(fnName, paramRecords, recoveredBody, fnBlock, line, col);
        continue;
      }
    }

    if (currentTop) {
      const bodyLowerer = new FunctionBodyLowerer(exit.id);
      currentTop = bodyLowerer.lowerNodeList([child], currentTop);
      bodyLowerer.finalizeGotos();
    }
  }

  if (currentTop !== null) {
    cfg.addEdge(currentTop.id, exit.id, CFGEdgeKind.Normal);
  }

  return {
    cfg,
    rootNode: root,
    functions,
    unions,
    bitfields,
    functionPointerCalls,
    typedefs,
    gotoLabels,
  };
}

interface LogicalLine {
  readonly text: string;
  readonly line: number;
}

function stripCommentsPreservingLines(source: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
    } else if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i++;
      }
    } else if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function joinPreprocessorLines(source: string): LogicalLine[] {
  const clean = stripCommentsPreservingLines(source);
  const rawLines = clean.split(/\r?\n/);
  const result: LogicalLine[] = [];

  let i = 0;
  while (i < rawLines.length) {
    const startLine = i + 1;
    let combined = rawLines[i] ?? "";
    while (/\\\s*$/.test(combined) && i + 1 < rawLines.length) {
      combined = combined.replace(/\\\s*$/, " ") + (rawLines[i + 1] ?? "");
      i++;
    }
    result.push({ text: combined, line: startLine });
    i++;
  }
  return result;
}

interface BodyToken {
  readonly kind: "ident" | "punct" | "string" | "other";
  readonly text: string;
  readonly offset: number;
}

function tokenizeMacroBody(body: string): BodyToken[] {
  const tokens: BodyToken[] = [];
  let i = 0;
  while (i < body.length) {
    const ch = body[i] ?? "";
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      const start = i++;
      while (i < body.length) {
        if (body[i] === "\\" && i + 1 < body.length) {
          i += 2;
          continue;
        }
        if (body[i] === q) {
          i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: "string", text: body.slice(start, i), offset: start });
      continue;
    }
    if (ch === "#" && body[i + 1] === "#") {
      tokens.push({ kind: "punct", text: "##", offset: i });
      i += 2;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i++;
      while (i < body.length && /[A-Za-z0-9_]/.test(body[i] ?? "")) i++;
      tokens.push({ kind: "ident", text: body.slice(start, i), offset: start });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i++;
      while (i < body.length && /[A-Za-z0-9_.]/.test(body[i] ?? "")) i++;
      tokens.push({ kind: "other", text: body.slice(start, i), offset: start });
      continue;
    }
    tokens.push({ kind: "punct", text: ch, offset: i });
    i++;
  }
  return tokens;
}

/**
 * Checks C preprocessor directives for MISRA C:2012 compliance:
 *  - MISRA Dir 4.9: Function-like macro definitions (`#define F(x) ...`)
 *  - MISRA Rule 20.5: `#undef` usage
 *  - MISRA Rule 20.7: Unparenthesized macro parameters in macro expansion body
 *  - MISRA Rule 20.10: `#` stringification or `##` token-pasting operators
 */
export function verifyMisraPreprocessor(source: string): MisraPreprocessorDiagnostic[] {
  const diagnostics: MisraPreprocessorDiagnostic[] = [];
  const logicalLines = joinPreprocessorLines(source);

  for (const { text, line } of logicalLines) {
    const hashIdx = text.indexOf("#");
    if (hashIdx === -1) continue;
    if (!/^[ \t]*$/.test(text.slice(0, hashIdx))) continue;

    const afterHash = text.slice(hashIdx + 1);
    const dirMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)(.*)$/.exec(afterHash);
    if (!dirMatch || !dirMatch[1]) continue;

    const directive = dirMatch[1];
    const rest = dirMatch[2] ?? "";
    const col = hashIdx + 1;

    // Rule 20.5: #undef shall not be used
    if (directive === "undef") {
      const nameMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
      const macroName = nameMatch?.[1] ?? "";
      diagnostics.push({
        rule: "MISRA-C:2012-Rule-20.5",
        code: "MISRA_20_5",
        severity: "warning",
        message: `Directive '#undef ${macroName}' violates MISRA C:2012 Rule 20.5; '#undef' should not be used.`,
        line,
        col,
        macroName: macroName || undefined,
      });
      continue;
    }

    if (directive !== "define") continue;

    // Function-like macro requires '(' immediately following the macro name (no whitespace)
    const funcMacroMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)\(([^)]*)\)(.*)$/.exec(rest);
    if (funcMacroMatch && funcMacroMatch[1]) {
      const macroName = funcMacroMatch[1];
      const rawParams = funcMacroMatch[2] ?? "";
      const body = (funcMacroMatch[3] ?? "").trim();

      // Dir 4.9: A function should be used in preference to a function-like macro
      diagnostics.push({
        rule: "MISRA-C:2012-Dir-4.9",
        code: "MISRA_DIR_4_9",
        severity: "warning",
        message: `Function-like macro '${macroName}' violates MISRA C:2012 Dir 4.9; prefer a 'static inline' function.`,
        line,
        col,
        macroName,
      });

      const params = rawParams
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0 && p !== "...");
      const paramSet = new Set(params);
      const tokens = tokenizeMacroBody(body);

      // Rule 20.10: # and ## preprocessor operators
      let reported20_10 = false;
      for (let ti = 0; ti < tokens.length; ti++) {
        const tok = tokens[ti];
        if (!tok) continue;
        if (tok.kind === "punct" && (tok.text === "##" || tok.text === "#")) {
          const nextTok = tokens[ti + 1];
          const isStringify = tok.text === "#" && nextTok?.kind === "ident" && paramSet.has(nextTok.text);
          if (tok.text === "##" || isStringify) {
            if (!reported20_10) {
              diagnostics.push({
                rule: "MISRA-C:2012-Rule-20.10",
                code: "MISRA_20_10",
                severity: "warning",
                message: `Preprocessor operator '${tok.text}' in macro '${macroName}' violates MISRA C:2012 Rule 20.10.`,
                line,
                col,
                macroName,
              });
              reported20_10 = true;
            }
          }
        }
      }

      // Rule 20.7: Expressions resulting from macro parameter expansion shall be parenthesized
      const flaggedParams = new Set<string>();
      for (let ti = 0; ti < tokens.length; ti++) {
        const tok = tokens[ti];
        if (!tok || tok.kind !== "ident" || !paramSet.has(tok.text)) continue;

        const prev = ti > 0 ? tokens[ti - 1] : undefined;
        const next = ti + 1 < tokens.length ? tokens[ti + 1] : undefined;

        // Skip operands of # or ## (already governed by Rule 20.10 and cannot be parenthesized in C)
        if (prev?.kind === "punct" && (prev.text === "#" || prev.text === "##")) continue;
        if (next?.kind === "punct" && next.text === "##") continue;

        const isParenthesized =
          prev?.kind === "punct" && prev.text === "(" && next?.kind === "punct" && next.text === ")";

        if (!isParenthesized && !flaggedParams.has(tok.text)) {
          flaggedParams.add(tok.text);
          diagnostics.push({
            rule: "MISRA-C:2012-Rule-20.7",
            code: "MISRA_20_7",
            severity: "error",
            message: `Unparenthesized macro parameter '${tok.text}' in expansion of '${macroName}' violates MISRA C:2012 Rule 20.7.`,
            line,
            col,
            macroName,
            parameterName: tok.text,
          });
        }
      }
      continue;
    }

    // Object-like macro: `#define NAME body` (check for Rule 20.10 `##` token-pasting)
    const objMacroMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s+([\s\S]*))?$/.exec(rest);
    if (objMacroMatch && objMacroMatch[1]) {
      const macroName = objMacroMatch[1];
      const body = (objMacroMatch[2] ?? "").trim();
      if (body) {
        const tokens = tokenizeMacroBody(body);
        const pasteTok = tokens.find((t) => t.kind === "punct" && t.text === "##");
        if (pasteTok) {
          diagnostics.push({
            rule: "MISRA-C:2012-Rule-20.10",
            code: "MISRA_20_10",
            severity: "warning",
            message: `Preprocessor operator '##' in macro '${macroName}' violates MISRA C:2012 Rule 20.10.`,
            line,
            col,
            macroName,
          });
        }
      }
    }
  }

  return diagnostics;
}

// =============================================================================
// CST-Level ReducedProduct Transfer Functions (KnownBitsDomain + TypestateDomain)
// =============================================================================

export interface CCstTransferOptions {
  /** Whether heap allocation leaks on scope exit should emit RTE diagnostics (default true). */
  checkHeapLeaks?: boolean | undefined;
}

export interface CCstTransferFunctions {
  instructionTransfer: InstructionTransferFunction;
  edgeTransfer: EdgeTransferFunction;
}

export interface CCstVerificationResult {
  readonly cfgResult: CCstCfgResult;
  readonly summary: VerificationSummary;
}

type CTextExpr =
  | { kind: "int"; value: bigint }
  | { kind: "var"; name: string }
  | { kind: "unary"; op: "~" | "-" | "+" | "!"; arg: CTextExpr }
  | { kind: "binary"; op: string; left: CTextExpr; right: CTextExpr };

function parseIntLiteralText(raw: string): bigint | null {
  const cleaned = raw.replace(/[uUlL]+$/g, "");
  if (/^0[xX][0-9a-fA-F]+$/.test(cleaned)) return BigInt(cleaned);
  if (/^0[bB][01]+$/.test(cleaned)) return BigInt(cleaned);
  if (/^0[0-7]+$/.test(cleaned)) return BigInt(`0o${cleaned.slice(1)}`);
  if (/^[0-9]+$/.test(cleaned)) return BigInt(cleaned);
  return null;
}

interface ExprTok {
  kind: "int" | "ident" | "op";
  text: string;
}

function tokenizeCTextExpr(text: string): ExprTok[] {
  const out: ExprTok[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (i + 1 < text.length) {
      const two = text.slice(i, i + 2);
      if (["==", "!=", "<=", ">=", "&&", "||", "<<", ">>"].includes(two)) {
        out.push({ kind: "op", text: two });
        i += 2;
        continue;
      }
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < text.length && /[0-9a-fA-FxXbBuUlL]/.test(text[i] ?? "")) i++;
      out.push({ kind: "int", text: text.slice(start, i) });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < text.length && /[A-Za-z0-9_]/.test(text[i] ?? "")) i++;
      out.push({ kind: "ident", text: text.slice(start, i) });
      continue;
    }
    out.push({ kind: "op", text: ch });
    i++;
  }
  return out;
}

function parseCTextExpr(text: string): CTextExpr | null {
  const toks = tokenizeCTextExpr(text.trim());
  if (toks.length === 0) return null;
  let pos = 0;

  const peek = () => toks[pos];
  const consume = () => toks[pos++];

  function parseOr(): CTextExpr | null {
    let left = parseAnd();
    if (!left) return null;
    while (peek()?.kind === "op" && peek()?.text === "||") {
      consume();
      const right = parseAnd();
      if (!right) return null;
      left = { kind: "binary", op: "||", left, right };
    }
    return left;
  }

  function parseAnd(): CTextExpr | null {
    let left = parseBitOr();
    if (!left) return null;
    while (peek()?.kind === "op" && peek()?.text === "&&") {
      consume();
      const right = parseBitOr();
      if (!right) return null;
      left = { kind: "binary", op: "&&", left, right };
    }
    return left;
  }

  function parseBitOr(): CTextExpr | null {
    let left = parseBitXor();
    if (!left) return null;
    while (peek()?.kind === "op" && peek()?.text === "|") {
      consume();
      const right = parseBitXor();
      if (!right) return null;
      left = { kind: "binary", op: "|", left, right };
    }
    return left;
  }

  function parseBitXor(): CTextExpr | null {
    let left = parseBitAnd();
    if (!left) return null;
    while (peek()?.kind === "op" && peek()?.text === "^") {
      consume();
      const right = parseBitAnd();
      if (!right) return null;
      left = { kind: "binary", op: "^", left, right };
    }
    return left;
  }

  function parseBitAnd(): CTextExpr | null {
    let left = parseEq();
    if (!left) return null;
    while (peek()?.kind === "op" && peek()?.text === "&") {
      consume();
      const right = parseEq();
      if (!right) return null;
      left = { kind: "binary", op: "&", left, right };
    }
    return left;
  }

  function parseEq(): CTextExpr | null {
    let left = parseRel();
    if (!left) return null;
    while (peek()?.kind === "op" && (peek()?.text === "==" || peek()?.text === "!=")) {
      const op = consume()?.text ?? "==";
      const right = parseRel();
      if (!right) return null;
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  function parseRel(): CTextExpr | null {
    let left = parseShift();
    if (!left) return null;
    while (peek()?.kind === "op" && ["<", "<=", ">", ">="].includes(peek()?.text ?? "")) {
      const op = consume()?.text ?? "<";
      const right = parseShift();
      if (!right) return null;
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  function parseShift(): CTextExpr | null {
    let left = parseAdd();
    if (!left) return null;
    while (peek()?.kind === "op" && (peek()?.text === "<<" || peek()?.text === ">>")) {
      const op = consume()?.text ?? "<<";
      const right = parseAdd();
      if (!right) return null;
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  function parseAdd(): CTextExpr | null {
    let left = parseUnary();
    if (!left) return null;
    while (peek()?.kind === "op" && (peek()?.text === "+" || peek()?.text === "-")) {
      const op = consume()?.text ?? "+";
      const right = parseUnary();
      if (!right) return null;
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  function parseUnary(): CTextExpr | null {
    const t = peek();
    if (t?.kind === "op" && (t.text === "~" || t.text === "-" || t.text === "+" || t.text === "!")) {
      consume();
      const arg = parseUnary();
      if (!arg) return null;
      return { kind: "unary", op: t.text, arg };
    }
    return parsePrimary();
  }

  function parsePrimary(): CTextExpr | null {
    const t = peek();
    if (!t) return null;
    if (t.kind === "op" && t.text === "(") {
      consume();
      const inner = parseOr();
      if (peek()?.kind === "op" && peek()?.text === ")") consume();
      return inner;
    }
    if (t.kind === "int") {
      consume();
      const v = parseIntLiteralText(t.text);
      return v !== null ? { kind: "int", value: v } : null;
    }
    if (t.kind === "ident") {
      consume();
      if (t.text === "NULL") return { kind: "int", value: 0n };
      return { kind: "var", name: t.text };
    }
    return null;
  }

  const parsed = parseOr();
  return pos === toks.length ? parsed : null;
}

function evalConstTextBigInt(expr: CTextExpr): bigint | null {
  switch (expr.kind) {
    case "int":
      return expr.value;
    case "unary": {
      const v = evalConstTextBigInt(expr.arg);
      if (v === null) return null;
      if (expr.op === "-") return -v;
      if (expr.op === "+") return v;
      if (expr.op === "~") return ~v & 0xffffffffn;
      return null;
    }
    case "binary": {
      const l = evalConstTextBigInt(expr.left);
      const r = evalConstTextBigInt(expr.right);
      if (l === null || r === null) return null;
      switch (expr.op) {
        case "&":
          return l & r;
        case "|":
          return l | r;
        case "^":
          return l ^ r;
        case "<<":
          return r >= 0n && r < 64n ? l << r : null;
        case ">>":
          return r >= 0n && r < 64n ? l >> r : null;
        case "+":
          return l + r;
        case "-":
          return l - r;
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

/**
 * Creates `ReducedProductState` instruction and edge transfer functions wired with
 * `KnownBitsDomain` (`&`, `|`, `^`, `~`, `<<`, `>>`, alignment, bitmask guards) and
 * `TypestateDomain` (`malloc`/`free`, `fopen`/`fclose`, `pthread_mutex_lock`/`unlock`)
 * for CFGs generated by `lowerCCstToCfg`.
 */
export function createCCstCfgTransferFunctions(options: CCstTransferOptions = {}): CCstTransferFunctions {
  const knownBitsDomain = new KnownBitsDomain(32);
  const typestateDomain = new TypestateDomain();
  const checkHeapLeaks = options.checkHeapLeaks ?? true;

  function withKbAndTs(
    state: ReducedProductState,
    knownBits: ReducedProductState["knownBits"],
    typestate: ReducedProductState["typestate"],
    intervals: ReducedProductState["intervals"] = state.intervals,
  ): ReducedProductState {
    return new ReducedProductState(
      intervals,
      state.octagon,
      state.varIndices,
      state.arraySegments,
      state.isBottomState || knownBits.isBottomState || typestate.isBottomState,
      state.tvpi,
      state.memory,
      knownBits,
      typestate,
    );
  }

  function emitTsViolations(
    violations: readonly TypestateViolation[],
    instId: number,
    collector: (c: RTECheckResult) => void,
  ): void {
    for (const v of violations) {
      let category: RTECheckResult["category"] = "use_after_free";
      if (v.rule === "MISRA-C-22.2" || v.op === "free") {
        category = "double_free";
      } else if (v.message.includes("NULL")) {
        category = "null_dereference";
      } else if (v.protocol === MUTEX_PROTOCOL.name) {
        category = "alias_violation";
      }
      collector({
        instId,
        category,
        verdict: v.kind === "definite" ? "definite_bug" : "potential_bug",
        description: `[${v.rule}] ${v.message}`,
      });
    }
  }

  function evalTextKnownBits(expr: CTextExpr, state: ReducedProductState): KnownBitsValue {
    const width = 32;
    switch (expr.kind) {
      case "int":
        return KnownBitsValue.const(expr.value, width);
      case "var": {
        const kb = state.knownBits.get(expr.name);
        return kb.width === width ? kb : kb.zeroExtend(width);
      }
      case "unary": {
        const inner = evalTextKnownBits(expr.arg, state);
        if (expr.op === "~") return inner.not();
        if (expr.op === "-") return inner.neg();
        return KnownBitsValue.top(width);
      }
      case "binary": {
        const l = evalTextKnownBits(expr.left, state);
        const r = evalTextKnownBits(expr.right, state);
        switch (expr.op) {
          case "&":
            return l.and(r);
          case "|":
            return l.or(r);
          case "^":
            return l.xor(r);
          case "<<":
            return l.shl(r);
          case ">>":
            return l.shr(r, false);
          case "+":
            return l.add(r);
          case "-":
            return l.sub(r);
          default:
            return KnownBitsValue.top(width);
        }
      }
    }
  }

  function stripAddrAndParens(raw: string | undefined): string {
    if (!raw) return "";
    return raw
      .trim()
      .replace(/^[(&*\s]+/, "")
      .replace(/[)\s]+$/, "");
  }

  function parseFopenMode(rhsText: string): string | null {
    const m = /^fopen\s*\([^,]+,\s*"([^"]*)"\s*\)$/.exec(rhsText.trim());
    if (!m) return null;
    const mode = m[1] ?? "r";
    if (mode.includes("+")) return "fopen_rw_may_fail";
    if (mode.includes("w") || mode.includes("a")) return "fopen_w_may_fail";
    return "fopen_r_may_fail";
  }

  function handleTargetAssignment(
    state: ReducedProductState,
    targetVar: string,
    op: string,
    rhsText: string,
    instId: number,
    collector: (c: RTECheckResult) => void,
  ): ReducedProductState {
    let ts = state.typestate.isTopState ? TypestateState.empty() : state.typestate;
    const trimmedRhs = rhsText.trim();

    const fopenOp = parseFopenMode(trimmedRhs);
    if (fopenOp) {
      ts = typestateDomain.initResource(ts, targetVar, FILE_PROTOCOL);
      const tr = typestateDomain.transition(ts, targetVar, FILE_PROTOCOL, fopenOp);
      emitTsViolations(tr.violations, instId, collector);
      return withKbAndTs(state, state.knownBits, tr.state);
    }

    if (/^(?:malloc|calloc|realloc)\s*\(/.test(trimmedRhs)) {
      const heapId = `heap:${targetVar}`;
      ts = typestateDomain.initResource(ts, heapId, HEAP_LEAK_PROTOCOL);
      const tr = typestateDomain.transition(ts, heapId, HEAP_LEAK_PROTOCOL, "malloc");
      emitTsViolations(tr.violations, instId, collector);
      return withKbAndTs(state, state.knownBits, tr.state);
    }

    const parsedRhs = parseCTextExpr(trimmedRhs);
    if (!parsedRhs) {
      return withKbAndTs(state, state.knownBits, ts);
    }

    const rhsKb = evalTextKnownBits(parsedRhs, state);
    const prevRaw = state.knownBits.get(targetVar);
    const prevKb = prevRaw.width === 32 ? prevRaw : prevRaw.zeroExtend(32);

    let nextKb = rhsKb;
    if (op === "+=") nextKb = prevKb.add(rhsKb);
    else if (op === "-=") nextKb = prevKb.sub(rhsKb);
    else if (op === "&=") nextKb = prevKb.and(rhsKb);
    else if (op === "|=") nextKb = prevKb.or(rhsKb);
    else if (op === "^=") nextKb = prevKb.xor(rhsKb);
    else if (op === "<<=") nextKb = prevKb.shl(rhsKb);
    else if (op === ">>=") nextKb = prevKb.shr(rhsKb, false);

    const updatedKbEnv = state.knownBits.set(targetVar, nextKb);
    const kbIv = nextKb.toNumericalInterval(false);
    let nextIvs = state.intervals;
    if (!kbIv.isBottom() && Number.isFinite(kbIv.low) && Number.isFinite(kbIv.high)) {
      nextIvs = nextIvs.set(targetVar, kbIv);
    }
    return withKbAndTs(state, updatedKbEnv, ts, nextIvs).reduce();
  }

  const instructionTransfer: InstructionTransferFunction = (
    inst: CFGInstruction,
    inState: ReducedProductState,
    collector: (check: RTECheckResult) => void,
  ): ReducedProductState => {
    if (inState.isBottom()) return inState;
    let state = inState.clone();
    let ts = state.typestate.isTopState ? TypestateState.empty() : state.typestate;

    switch (inst.op) {
      case "c_func_enter":
        return withKbAndTs(state, state.knownBits, ts);

      case "c_decl": {
        const targetVar = inst.targetVar;
        const typeText = typeof inst.operands?.[0] === "string" ? inst.operands[0] : "";
        const initText = typeof inst.operands?.[1] === "string" ? inst.operands[1] : undefined;
        if (!targetVar) return state;

        if (typeText.includes("FILE")) {
          ts = typestateDomain.initResource(ts, targetVar, FILE_PROTOCOL);
          state = withKbAndTs(state, state.knownBits, ts);
        } else if (typeText.toLowerCase().includes("mutex")) {
          ts = typestateDomain.initResource(ts, targetVar, MUTEX_PROTOCOL);
          state = withKbAndTs(state, state.knownBits, ts);
        }
        if (initText !== undefined) {
          return handleTargetAssignment(state, targetVar, "=", initText, inst.id, collector);
        }
        return state;
      }

      case "c_assign": {
        const targetVar = inst.targetVar ?? "";
        const op = typeof inst.operands?.[0] === "string" ? inst.operands[0] : "=";
        const rhsText = typeof inst.operands?.[1] === "string" ? inst.operands[1] : "";
        if (!targetVar) return state;
        return handleTargetAssignment(state, targetVar, op, rhsText, inst.id, collector);
      }

      case "c_call": {
        const callee = (typeof inst.operands?.[0] === "string" ? inst.operands[0] : "").toLowerCase();
        const args = (inst.operands?.slice(1) ?? []).map((a) => String(a));

        if (callee === "fclose" || callee === "close") {
          const fp = stripAddrAndParens(args[0]);
          if (fp) {
            const tr = typestateDomain.transition(ts, fp, FILE_PROTOCOL, "fclose");
            emitTsViolations(tr.violations, inst.id, collector);
            return withKbAndTs(state, state.knownBits, tr.state);
          }
        } else if (callee === "fread" || callee === "fgetc" || callee === "fgets") {
          const fp = stripAddrAndParens(callee === "fread" ? args[3] : callee === "fgets" ? args[2] : args[0]);
          if (fp) {
            const tr = typestateDomain.transition(ts, fp, FILE_PROTOCOL, "fread");
            emitTsViolations(tr.violations, inst.id, collector);
            return withKbAndTs(state, state.knownBits, tr.state);
          }
        } else if (callee === "fwrite" || callee === "fputc" || callee === "fputs") {
          const fp = stripAddrAndParens(callee === "fwrite" ? args[3] : args[1]);
          if (fp) {
            const tr = typestateDomain.transition(ts, fp, FILE_PROTOCOL, "fwrite");
            emitTsViolations(tr.violations, inst.id, collector);
            return withKbAndTs(state, state.knownBits, tr.state);
          }
        } else if (callee === "pthread_mutex_lock" || callee === "mtx_lock") {
          const m = stripAddrAndParens(args[0]);
          if (m) {
            const tr = typestateDomain.transition(ts, m, MUTEX_PROTOCOL, "lock");
            emitTsViolations(tr.violations, inst.id, collector);
            const cycles = typestateDomain.detectLockOrderCycles(tr.state);
            for (const c of cycles) {
              collector({
                instId: inst.id,
                category: "alias_violation",
                verdict: "definite_bug",
                description: `[CON31-C] ${c.message}`,
              });
            }
            return withKbAndTs(state, state.knownBits, tr.state);
          }
        } else if (callee === "pthread_mutex_unlock" || callee === "mtx_unlock") {
          const m = stripAddrAndParens(args[0]);
          if (m) {
            const tr = typestateDomain.transition(ts, m, MUTEX_PROTOCOL, "unlock");
            emitTsViolations(tr.violations, inst.id, collector);
            return withKbAndTs(state, state.knownBits, tr.state);
          }
        } else if (callee === "free") {
          const p = stripAddrAndParens(args[0]);
          const heapId = `heap:${p}`;
          if (p && ts.getResource(heapId)?.protocolName === HEAP_LEAK_PROTOCOL.name) {
            const tr = typestateDomain.transition(ts, heapId, HEAP_LEAK_PROTOCOL, "free");
            emitTsViolations(tr.violations, inst.id, collector);
            return withKbAndTs(state, state.knownBits, tr.state);
          }
        }
        return state;
      }

      case "c_return": {
        const retText = typeof inst.operands?.[0] === "string" ? stripAddrAndParens(inst.operands[0]) : "";
        if (retText) {
          const heapId = `heap:${retText}`;
          if (ts.getResource(heapId)?.protocolName === HEAP_LEAK_PROTOCOL.name) {
            ts = typestateDomain.addPointsTo(ts, "return", heapId);
            return withKbAndTs(state, state.knownBits, ts);
          }
        }
        return state;
      }

      case "c_func_exit": {
        if (!ts.isTopState) {
          const exitViolations = typestateDomain
            .checkScopeExit(ts)
            .filter((v) => checkHeapLeaks || v.protocol !== HEAP_LEAK_PROTOCOL.name);
          emitTsViolations(exitViolations, inst.id, collector);
        }
        return state;
      }

      default:
        return state;
    }
  };

  function refineTextCond(expr: CTextExpr, branch: boolean, state: ReducedProductState): ReducedProductState {
    if (state.isBottom()) return state;
    if (expr.kind === "unary" && expr.op === "!") {
      return refineTextCond(expr.arg, !branch, state);
    }
    if (expr.kind === "binary" && expr.op === "&&" && branch) {
      return refineTextCond(expr.right, true, refineTextCond(expr.left, true, state));
    }
    if (expr.kind === "binary" && expr.op === "||" && !branch) {
      return refineTextCond(expr.right, false, refineTextCond(expr.left, false, state));
    }

    if (expr.kind === "var" && state.typestate.getResource(expr.name)?.protocolName === FILE_PROTOCOL.name) {
      const refinedTs = typestateDomain.assumeResourceStates(
        state.typestate,
        expr.name,
        FILE_PROTOCOL,
        branch ? ["open_read", "open_write", "open_rw"] : ["null"],
      );
      if (refinedTs.isBottomState) return ReducedProductState.bottom(state.octagon.numVars);
      return withKbAndTs(state, state.knownBits, refinedTs);
    }

    if (expr.kind !== "binary") return state;

    const negate = (op: string): string => {
      switch (op) {
        case "==":
          return "!=";
        case "!=":
          return "==";
        case "<":
          return ">=";
        case "<=":
          return ">";
        case ">":
          return "<=";
        case ">=":
          return "<";
        default:
          return op;
      }
    };
    const effOp = branch ? expr.op : negate(expr.op);

    // FILE * null check: `fp != NULL` / `fp == NULL`
    if (
      (effOp === "!=" || effOp === "==") &&
      expr.left.kind === "var" &&
      expr.right.kind === "int" &&
      expr.right.value === 0n &&
      state.typestate.getResource(expr.left.name)?.protocolName === FILE_PROTOCOL.name
    ) {
      const refinedTs = typestateDomain.assumeResourceStates(
        state.typestate,
        expr.left.name,
        FILE_PROTOCOL,
        effOp === "!=" ? ["open_read", "open_write", "open_rw"] : ["null"],
      );
      if (refinedTs.isBottomState) return ReducedProductState.bottom(state.octagon.numVars);
      return withKbAndTs(state, state.knownBits, refinedTs);
    }

    // Bitmask guard: `(flags & mask) == expected`
    if (effOp === "==") {
      const bitNode =
        expr.left.kind === "binary" && expr.left.op === "&"
          ? expr.left
          : expr.right.kind === "binary" && expr.right.op === "&"
            ? expr.right
            : null;
      const valNode = bitNode === expr.left ? expr.right : expr.left;
      if (bitNode && bitNode.left.kind === "var") {
        const maskConst = evalConstTextBigInt(bitNode.right);
        const expConst = evalConstTextBigInt(valNode);
        if (maskConst !== null && expConst !== null) {
          const kb = knownBitsDomain.assumeBitmaskEqual(state.knownBits, bitNode.left.name, maskConst, expConst);
          if (kb.isBottomState) return ReducedProductState.bottom(state.octagon.numVars);
          return withKbAndTs(state, kb, state.typestate).reduce();
        }
      }
      if (expr.left.kind === "var") {
        const expConst = evalConstTextBigInt(expr.right);
        if (expConst !== null && expConst >= 0n) {
          const kb = knownBitsDomain.assumeEqualConst(state.knownBits, expr.left.name, expConst);
          if (kb.isBottomState) return ReducedProductState.bottom(state.octagon.numVars);
          return withKbAndTs(state, kb, state.typestate).reduce();
        }
      }
    }

    if (expr.op === "&" && expr.left.kind === "var" && !branch) {
      const maskConst = evalConstTextBigInt(expr.right);
      if (maskConst !== null) {
        const kb = knownBitsDomain.assumeBitmaskEqual(state.knownBits, expr.left.name, maskConst, 0n);
        if (kb.isBottomState) return ReducedProductState.bottom(state.octagon.numVars);
        return withKbAndTs(state, kb, state.typestate).reduce();
      }
    }

    return state;
  }

  const edgeTransfer: EdgeTransferFunction = (edge: CFGEdge, outState: ReducedProductState): ReducedProductState => {
    if (outState.isBottom()) return outState;
    if (edge.kind !== CFGEdgeKind.TrueBranch && edge.kind !== CFGEdgeKind.FalseBranch) {
      return outState;
    }
    if (typeof edge.conditionExpr !== "string") return outState;
    let raw = edge.conditionExpr.trim();
    let branch = edge.kind === CFGEdgeKind.TrueBranch;
    if (raw.startsWith("!(") && raw.endsWith(")")) {
      raw = raw.slice(2, -1).trim();
      branch = false;
    }
    const parsed = parseCTextExpr(raw);
    if (!parsed) return outState;
    return refineTextCond(parsed, branch, outState);
  };

  return { instructionTransfer, edgeTransfer };
}

function runFixpointOnCstCfg(cfgResult: CCstCfgResult, options: CCstTransferOptions = {}): CCstVerificationResult {
  const { instructionTransfer, edgeTransfer } = createCCstCfgTransferFunctions(options);
  const solver = new FixpointSolver(cfgResult.cfg, instructionTransfer, undefined, 20, edgeTransfer);
  const summary = solver.solve(ReducedProductState.top(32));
  return { cfgResult, summary };
}

/**
 * Lowers C11 source via WASM CST (`lowerCCstToCfg`) and runs `FixpointSolver`
 * with `KnownBitsDomain` and `TypestateDomain` transfer functions.
 */
export async function verifyCCstWithFixpoint(
  source: string,
  options: CCstTransferOptions = {},
): Promise<CCstVerificationResult> {
  const cfgResult = await lowerCCstToCfg(source);
  return runFixpointOnCstCfg(cfgResult, options);
}

/**
 * Synchronously lowers C11 source via WASM CST (`lowerCCstToCfgSync`) and runs
 * `FixpointSolver` with `KnownBitsDomain` and `TypestateDomain` transfer functions.
 */
export function verifyCCstWithFixpointSync(source: string, options: CCstTransferOptions = {}): CCstVerificationResult {
  const cfgResult = lowerCCstToCfgSync(source);
  return runFixpointOnCstCfg(cfgResult, options);
}
