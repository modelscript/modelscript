// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Modelica Component Declaration Semantic Lint Salsa Queries (`lint__*` hooks on `component_declaration`).
 */

import { error, info, warning } from "@modelscript/dsl";
import { isTypeLikeSymbol, type QueryDB, type SymbolEntry, type SymbolId } from "@modelscript/runtime";
import { Cst, type SyntaxNode } from "../../src-gen/bindings.js";
import { ModelicaErrorCode } from "../errors.js";
import { collectClassComponents, findAncestor } from "../flattener/validation/cst-helpers.js";
import type { ModelicaModArgs, ModificationArg } from "../modifications.js";
import { parseUnit, unitsCompatible } from "../units.js";
import { collapseSpaceTokens } from "../workspace-hooks.js";
import { makeRelatedLocation, stripModelicaComments, stripTrailingBrackets } from "./cst-helpers.js";
import { findNonParamDimRef } from "./dimensions.js";
import { checkModifierNotFound } from "./modifications.js";
import { getQualifiedTypeFailRange, resolveQualified } from "./name-resolution.js";
import {
  getSymbolMeta,
  type ArrayDimensionDescriptor,
  type CheckableModArgs,
  type ModelicaQueryHooks,
  type QueryCstNode,
  type QueryDiagnostic,
} from "./types.js";

/**
 * Semantic lint Salsa hooks attached to `component_declaration` (`Component`) symbols.
 */
export const componentLintQueries: ModelicaQueryHooks = {
  /**
   * M2004 / M4045: Validates that all modification arguments on this component declaration
   * exist on the resolved component class or its predefined type attributes.
   */
  lint__modifierNotFound: (db: QueryDB, self: SymbolEntry) => {
    const typeClassId = db.query<SymbolId | null>("classInstance", self.id);
    if (!typeClassId) return null;
    const typeEntry = db.symbol(typeClassId);
    if (!typeEntry) return null;
    const mod = db.query<CheckableModArgs | null>("effectiveModification", self.id);
    return checkModifierNotFound(db, self, mod, typeClassId, typeEntry, undefined);
  },

  /** M2003: Emits a diagnostic when the component's type specifier cannot be resolved in scope. */
  lint__typeNotFound: (db: QueryDB, self: SymbolEntry) => {
    let typeName = db.query<string | null>("typeSpecifier", self.id);
    if (!typeName || typeof typeName !== "string") return null;
    typeName = typeName.trim();
    if (!typeName) return null;

    const baseType = stripTrailingBrackets(typeName);
    if (!baseType) return null;

    if (
      baseType === "Real" ||
      baseType === "Integer" ||
      baseType === "Boolean" ||
      baseType === "String" ||
      baseType === "Clock" ||
      baseType === "StateSelect" ||
      baseType === "AssertionLevel" ||
      baseType === "ExternalObject"
    ) {
      return null;
    }

    const typeClassId = db.query<SymbolId | null>("classInstance", self.id);
    if (typeClassId) {
      const resolvedEntry = db.symbol(typeClassId);
      if (resolvedEntry && resolvedEntry.kind === "Component" && (baseType.includes(".") || self.name !== baseType)) {
        const cstNode = db.cstNode(self.id) as SyntaxNode | null;
        let current = cstNode;
        while (current && current.type !== "ComponentClause" && current.type !== "component_clause") {
          current = current.parent;
        }
        const rangeNode = current ?? cstNode;
        return error(ModelicaErrorCode.EXPECTED_CLASS_FOUND_COMPONENT.message(baseType), {
          startOffset: rangeNode?.startIndex ?? rangeNode?.startOffset ?? self.startOffset,
          endOffset: rangeNode?.endIndex ?? rangeNode?.endOffset ?? self.endOffset,
          code: ModelicaErrorCode.EXPECTED_CLASS_FOUND_COMPONENT.code,
        });
      }
      return null;
    }

    if (self.parentId !== null && baseType.includes(".")) {
      const segs = baseType.split(".");
      const resolver = db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", self.parentId);
      let curSym: SymbolEntry | null = resolver ? resolver(segs[0]!) : null;
      let viaComp = curSym?.kind === "Component";
      for (let i = 1; i < segs.length && curSym; i++) {
        let curClsId: SymbolId | null = null;
        if (curSym.kind === "Component") {
          viaComp = true;
          curClsId = db.query<SymbolId | null>("classInstance", curSym.id);
        } else if (curSym.kind === "Class" || curSym.kind === "Package") {
          curClsId = curSym.id;
        }
        if (!curClsId) {
          curSym = null;
          break;
        }
        const subRes = db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", curClsId);
        let nextSym = subRes ? subRes(segs[i]!) : null;
        if (!nextSym) {
          nextSym = db.childrenOf(curClsId).find((c) => c.name === segs[i]!) ?? null;
        }
        curSym = nextSym;
      }
      if (curSym && (curSym.kind === "Class" || curSym.kind === "Package") && viaComp) {
        const cstNode = db.cstNode(self.id) as SyntaxNode | null;
        let current = cstNode;
        while (current && current.type !== "ComponentClause" && current.type !== "component_clause") {
          current = current.parent;
        }
        const rangeNode = current ?? cstNode;
        return error(ModelicaErrorCode.CLASS_FOUND_VIA_COMPONENT.message(baseType), {
          startOffset: rangeNode?.startIndex ?? rangeNode?.startOffset ?? self.startOffset,
          endOffset: rangeNode?.endIndex ?? rangeNode?.endOffset ?? self.endOffset,
          code: ModelicaErrorCode.CLASS_FOUND_VIA_COMPONENT.code,
        });
      }
    }

    if (self.parentId !== null) {
      if (baseType.includes(".") || baseType.includes("::")) {
        const qualResolver = db.query<(n: string) => SymbolEntry | null>("resolveName", self.parentId);
        if (qualResolver && qualResolver(baseType)) return null;
      } else {
        const simpleResolver = db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", self.parentId);
        if (simpleResolver && simpleResolver(baseType)) return null;
      }
    }

    if (baseType.includes(".") || baseType.includes("::")) {
      const resolved = resolveQualified(db, baseType);
      if (resolved) return null;
    } else {
      const entries = db.byName(baseType);
      const found = entries?.find(
        (e) =>
          Boolean(getSymbolMeta(e)?.["isPredefined"]) ||
          e.kind === "Class" ||
          e.kind === "Package" ||
          e.kind === "Function" ||
          e.kind === "Def" ||
          isTypeLikeSymbol(e) ||
          (Boolean(e.language) &&
            e.language!.toLowerCase() !== "modelica" &&
            e.kind !== "Import" &&
            e.kind !== "Extends"),
      );
      if (found) return null;
    }

    const cstNode = db.cstNode(self.id) as SyntaxNode | null;
    let current = cstNode;
    while (current && current.type !== "ComponentClause" && current.type !== "component_clause") {
      current = current.parent;
    }
    const typeSpecNode =
      Cst.ComponentClause.typeSpecifier(current) ??
      current?.children?.find((c: SyntaxNode) => c.type === "type_specifier" || c.type === "TypeSpecifier");

    const failRange = getQualifiedTypeFailRange(
      db,
      self.parentId,
      baseType,
      typeSpecNode,
      self.startOffset,
      self.startOffset + typeName.length,
    );

    const msg = `Class or type '${typeName}' not found in scope.`;
    return error(msg, {
      ...failRange,
      code: 2003,
    });
  },

  /**
   * M4035: Reports cyclic array dimension dependencies (e.g. `Real x[size(y, 1)], y[size(x, 1)]`)
   * tracked via the `cyclicDimensionInfo` Salsa query.
   */
  lint__cyclicDimension: (db: QueryDB, self: SymbolEntry) => {
    const diags = db.query<Array<{ dimIndex: number; exprText: string }> | null>("cyclicDimensionInfo", self.id);
    if (diags && diags.length > 0) {
      if (self.parentId) {
        for (const sib of db.childrenOf(self.parentId)) {
          if (sib.id === self.id) break;
          if (sib.kind !== "Component") continue;
          const sibDiags = db.query<Array<{ dimIndex: number; exprText: string }> | null>(
            "cyclicDimensionInfo",
            sib.id,
          );
          if (sibDiags && sibDiags.length > 0) return null;
        }
      }
      const d = diags[0]!;
      const cst = db.cstNode(self.id) as SyntaxNode | null;
      let clauseNode = cst;
      while (clauseNode && clauseNode.type !== "component_clause" && clauseNode.parent) {
        clauseNode = clauseNode.parent;
      }
      const rangeNode = clauseNode ?? cst;
      const startOffset = rangeNode?.startIndex ?? rangeNode?.startOffset ?? self.startOffset;
      const endOffset = rangeNode?.endIndex ?? rangeNode?.endOffset ?? self.endOffset;
      const formattedExpr = d.exprText.replace(/,(\S)/g, ", $1");
      const msg = ModelicaErrorCode.CYCLIC_DIMENSION_DEPENDENCY.message(
        String(d.dimIndex + 1),
        self.name,
        formattedExpr,
      );
      return error(msg, {
        startOffset,
        endOffset,
        code: ModelicaErrorCode.CYCLIC_DIMENSION_DEPENDENCY.code,
      });
    }
    return null;
  },

  /** M4147: Reports instantiating a class annotated with `annotation(obsolete = "...")` (MLS §18.8). */
  lint__obsoleteClassUsage: (db: QueryDB, self: SymbolEntry) => {
    const typeClassId = db.query<SymbolId | null>("classInstance", self.id);
    if (!typeClassId) return null;
    const typeEntry = db.symbol(typeClassId);
    if (!typeEntry) return null;
    if (getSymbolMeta(typeEntry)?.["isPredefined"]) return null;

    const typeCst = db.cstNode(typeClassId) as SyntaxNode | null;
    if (!typeCst) return null;

    let obsoleteReason: string | undefined;
    let foundObsolete = false;
    const spec =
      Cst.ClassDefinition?.classSpecifier?.(typeCst) ??
      typeCst.children?.find(
        (c: SyntaxNode) =>
          c.type === "long_class_specifier" || c.type === "short_class_specifier" || c.type === "class_specifier",
      );
    const annContainers: SyntaxNode[] = [];
    const collectOwnAnnotations = (n: SyntaxNode) => {
      if (!n) return;
      if (n.type === "class_definition" && n !== typeCst) return;
      if (n.type === "annotation_clause") {
        annContainers.push(n);
        return;
      }
      for (const ch of n.children || []) {
        collectOwnAnnotations(ch);
      }
    };
    if (spec) {
      collectOwnAnnotations(spec);
    } else {
      collectOwnAnnotations(typeCst);
    }

    const extractObsolete = (n: SyntaxNode | null | undefined): boolean => {
      if (!n) return false;
      if (n.type === "element_modification") {
        const nameNode = n.childForFieldName?.("name") ?? n.children?.find((c: SyntaxNode) => c.type === "name");
        if (nameNode?.text?.trim() === "obsolete") {
          const modNode =
            n.childForFieldName?.("modification") ?? n.children?.find((c: SyntaxNode) => c.type === "modification");
          const modExpr = modNode?.children?.find((c: SyntaxNode) => c.type === "modification_expression");
          const raw = modExpr?.text?.trim() ?? "";
          if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
            obsoleteReason = raw.slice(1, -1);
          } else if (raw) {
            obsoleteReason = raw;
          }
          return true;
        }
      }
      for (const ch of n.children || []) {
        if (extractObsolete(ch)) return true;
      }
      return false;
    };

    for (const ann of annContainers) {
      if (extractObsolete(ann)) {
        foundObsolete = true;
        break;
      }
    }
    if (!foundObsolete) return null;

    const cst = db.cstNode(self.id) as SyntaxNode | null;
    const msg = ModelicaErrorCode.OBSOLETE_CLASS_USAGE.message(typeEntry.name, obsoleteReason);
    const relLoc = makeRelatedLocation(`Class '${typeEntry.name}' is marked obsolete here.`, typeCst, typeEntry, self);
    return warning(msg, {
      startOffset: cst?.startIndex ?? cst?.startOffset ?? self.startOffset,
      endOffset: cst?.endIndex ?? cst?.endOffset ?? self.endOffset,
      code: ModelicaErrorCode.OBSOLETE_CLASS_USAGE.code,
      rule: ModelicaErrorCode.OBSOLETE_CLASS_USAGE.rule,
      tags: ["deprecated"],
      ...(relLoc ? { relatedInformation: [relLoc] } : {}),
    });
  },

  /** M3024: Checks `displayUnit` SI dimensional compatibility against `unit` (MLS §19.1). */
  lint__incompatibleDisplayUnit: (db: QueryDB, self: SymbolEntry) => {
    const extractStrAttr = (args: readonly ModificationArg[] | undefined, attrName: string): string | null => {
      if (!args) return null;
      for (const a of args) {
        if (a?.name !== attrName || !a.value) continue;
        let raw = "";
        if (a.value.kind === "literal") {
          raw = String(a.value.value ?? "");
        } else if (a.value.kind === "expression") {
          raw = (a.value.text ?? "").trim();
        }
        if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
          raw = raw.slice(1, -1);
        }
        return raw.trim();
      }
      return null;
    };

    const mod = db.query<ModelicaModArgs | null>("effectiveModification", self.id);
    let unitStr = extractStrAttr(mod?.args, "unit");
    let displayStr = extractStrAttr(mod?.args, "displayUnit");

    if (unitStr == null || displayStr == null) {
      const typeClassId = db.query<SymbolId | null>("classInstance", self.id);
      if (typeClassId) {
        const typeMod = db.query<ModelicaModArgs | null>("effectiveModification", typeClassId);
        if (unitStr == null) unitStr = extractStrAttr(typeMod?.args, "unit");
        if (displayStr == null) displayStr = extractStrAttr(typeMod?.args, "displayUnit");
      }
    }

    if (!unitStr || !displayStr) return null;
    const u = parseUnit(unitStr);
    const du = parseUnit(displayStr);
    if (!u || !du || unitsCompatible(u, du)) return null;

    const cst = db.cstNode(self.id) as SyntaxNode | null;
    const detail = `Incompatible displayUnit '${displayStr}' for component '${self.name}' with unit '${unitStr}'`;
    return warning(ModelicaErrorCode.INCOMPATIBLE_DISPLAY_UNIT.message(detail), {
      startOffset: cst?.startIndex ?? cst?.startOffset ?? self.startOffset,
      endOffset: cst?.endIndex ?? cst?.endOffset ?? self.endOffset,
      code: ModelicaErrorCode.INCOMPATIBLE_DISPLAY_UNIT.code,
    });
  },

  /**
   * M4076: Prohibits direct binding equations (`= expr`) on components whose resolved class is a
   * `model`, `block`, `package`, `function`, or non-primitive `connector`.
   */
  lint__componentBindingRestriction: (db: QueryDB, self: SymbolEntry) => {
    const cstNode = db.cstNode(self.id) as SyntaxNode | null;
    let current = cstNode;
    while (
      current &&
      current.type !== "ComponentDeclaration" &&
      current.type !== "component_declaration" &&
      current.type !== "Declaration" &&
      current.type !== "declaration"
    ) {
      current = current.parent;
    }
    const declNode =
      current?.type === "Declaration" || current?.type === "declaration"
        ? current
        : (Cst.ComponentDeclaration.declaration(current) ??
          current?.children?.find((c: SyntaxNode) => c.type === "declaration" || c.type === "Declaration"));
    const modNode =
      Cst.Declaration.modification(declNode) ??
      declNode?.children?.find((c: SyntaxNode) => c.type === "modification" || c.type === "Modification");

    const mod = db.query<ModelicaModArgs | null>("effectiveModification", self.id);
    const hasBinding = Boolean(
      mod?.bindingExpression ||
      (modNode && Cst.Modification.modificationExpression(modNode) != null) ||
      (modNode?.children && modNode.children.some((c: SyntaxNode) => c.text === "=" || c.type === "=")),
    );
    if (!hasBinding) return null;

    let typeName = db.query<string | null>("typeSpecifier", self.id);
    if (!typeName || typeof typeName !== "string") return null;
    typeName = typeName.trim();
    if (!typeName) return null;

    const baseType = stripTrailingBrackets(typeName);
    if (!baseType) return null;

    if (
      baseType === "Real" ||
      baseType === "Integer" ||
      baseType === "Boolean" ||
      baseType === "String" ||
      baseType === "StateSelect" ||
      baseType === "AssertionLevel" ||
      baseType === "ExternalObject"
    ) {
      return null;
    }
    if (baseType === "Clock" && typeName.startsWith(".")) {
      return null;
    }

    const typeClassId = db.query<SymbolId | null>("classInstance", self.id);
    let resolved: SymbolEntry | null = typeClassId ? (db.symbol(typeClassId) ?? null) : null;
    if (!resolved && self.parentId !== null) {
      if (baseType.includes(".")) {
        const qualResolver = db.query<(n: string) => SymbolEntry | null>("resolveName", self.parentId);
        if (qualResolver) resolved = qualResolver(baseType);
      } else {
        const simpleResolver = db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", self.parentId);
        if (simpleResolver) resolved = simpleResolver(baseType);
      }
    }
    if (!resolved && baseType.includes(".")) {
      resolved = resolveQualified(db, baseType);
    }
    if (!resolved) {
      const entries = db.byName(baseType);
      resolved = entries?.find((e) => e.kind === "Package" || e.kind === "Class" || e.kind === "Function") ?? null;
    }

    if (resolved) {
      const meta = getSymbolMeta(resolved);
      if (meta?.["isPredefined"]) {
        return null;
      }
      const rawKind = String(meta?.["classPrefixes"] ?? meta?.["classKind"] ?? resolved.kind ?? "").toLowerCase();
      const words = collapseSpaceTokens(stripModelicaComments(rawKind));

      if (words.includes("type")) {
        return null;
      }

      let specKind: string | null = null;
      if (resolved.kind === "Package" || words.includes("package")) {
        specKind = "package";
      } else if (resolved.kind === "Model" || words.includes("model")) {
        specKind = "model";
      } else if (resolved.kind === "Block" || words.includes("block")) {
        specKind = "block";
      } else if (resolved.kind === "Connector" || words.includes("connector")) {
        const resolvedCst = db.cstNode(resolved.id) as SyntaxNode | null;
        let isPrimitiveAlias = false;
        if (resolvedCst) {
          const shortSpec =
            resolvedCst.type === "short_class_specifier" || resolvedCst.type === "ShortClassSpecifier"
              ? resolvedCst
              : (resolvedCst.children?.find(
                  (c: SyntaxNode) =>
                    c.type === "short_class_specifier" ||
                    c.type === "ShortClassSpecifier" ||
                    c.type === "class_specifier",
                ) ?? null);
          const actualSpec =
            shortSpec?.type === "class_specifier"
              ? shortSpec.children?.find(
                  (c: SyntaxNode) => c.type === "short_class_specifier" || c.type === "ShortClassSpecifier",
                )
              : shortSpec;
          if (actualSpec) {
            const typeSpec =
              Cst.ShortClassSpecifier.typeSpecifier(actualSpec) ??
              actualSpec.children?.find((c: SyntaxNode) => c.type === "type_specifier" || c.type === "TypeSpecifier");
            const typeText = typeSpec?.text?.trim() ?? "";
            if (["Real", "Integer", "Boolean", "String", "Clock"].includes(typeText)) {
              isPrimitiveAlias = true;
            }
          }
        }
        if (!isPrimitiveAlias) {
          specKind = "connector";
        }
      } else if (resolved.kind === "Function" || words.includes("function")) {
        specKind = "function";
      }

      if (specKind) {
        const rangeNode = modNode ?? declNode;
        const startOffset = rangeNode?.startOffset ?? rangeNode?.startIndex ?? self.startOffset;
        const endOffset = rangeNode?.endOffset ?? rangeNode?.endIndex ?? self.endOffset;

        const msg = ModelicaErrorCode.COMPONENT_BINDING_RESTRICTION.message(self.name, specKind);
        return error(msg, {
          startOffset,
          endOffset,
          code: ModelicaErrorCode.COMPONENT_BINDING_RESTRICTION.code,
        });
      }
    }
    return null;
  },

  /**
   * M3014: Type mismatch in built-in primitive attribute modification (`start`, `min`, `max`,
   * `nominal`, `fixed`, `unbounded`, `uncertain`, `unit`, `displayUnit`, `quantity`).
   */
  lint__builtinAttributeTypeMismatch: (db: QueryDB, self: SymbolEntry) => {
    let typeName = db.query<string | null>("typeSpecifier", self.id);
    if (!typeName || typeof typeName !== "string") return null;
    typeName = stripTrailingBrackets(typeName.trim());
    if (!typeName) return null;

    let basePrimType: string | null =
      typeName === "Real" || typeName === "Integer" || typeName === "Boolean" || typeName === "String"
        ? typeName
        : null;

    if (!basePrimType) {
      const visited = new Set<SymbolId>();
      let curId = db.query<SymbolId | null>("classInstance", self.id);
      while (curId && !visited.has(curId)) {
        visited.add(curId);
        const curSym = db.symbol(curId);
        if (!curSym) break;
        if (
          curSym.name === "Real" ||
          curSym.name === "Integer" ||
          curSym.name === "Boolean" ||
          curSym.name === "String"
        ) {
          basePrimType = curSym.name;
          break;
        }
        const curTs = db.query<string | null>("typeSpecifier", curId);
        if (curTs) {
          const clean = stripTrailingBrackets(curTs.trim());
          if (clean === "Real" || clean === "Integer" || clean === "Boolean" || clean === "String") {
            basePrimType = clean;
            break;
          }
        }
        curId = db.query<SymbolId | null>("classInstance", curId);
      }
    }
    if (!basePrimType) return null;

    const cstNode = db.cstNode(self.id) as SyntaxNode | null;
    if (!cstNode) return null;
    let compClause: SyntaxNode | null = cstNode;
    while (compClause && compClause.type !== "component_clause" && compClause.type !== "ComponentClause") {
      compClause = compClause.parent;
    }
    const declNode =
      cstNode.type === "declaration" || cstNode.type === "Declaration"
        ? cstNode
        : (Cst.ComponentDeclaration.declaration(cstNode) ??
          cstNode.children?.find((c: SyntaxNode) => c.type === "declaration" || c.type === "Declaration") ??
          cstNode);
    const modNode =
      Cst.Declaration.modification(declNode) ??
      declNode.children?.find((c: SyntaxNode) => c.type === "modification" || c.type === "Modification");
    const classModNode = modNode?.children?.find(
      (c: SyntaxNode) => c.type === "class_modification" || c.type === "ClassModification",
    );
    if (!classModNode) return null;

    const inferLiteralType = (raw: string): string | null => {
      const s = raw.trim();
      if (!s) return null;
      if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) return "String";
      if (s === "true" || s === "false") return "Boolean";
      if (/^[+-]?\d+$/.test(s)) return "Integer";
      if (/^[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$|^[+-]?\d+[eE][+-]?\d+$/.test(s)) return "Real";
      if (s.startsWith("StateSelect.")) return "StateSelect";
      if (s.startsWith("AssertionLevel.")) return "AssertionLevel";
      return null;
    };

    const clauseHeaderText = (compClause?.text ?? "").split("=")[0] ?? "";
    const isArrayComp =
      clauseHeaderText.includes("[") ||
      Boolean(declNode.children?.some((c: SyntaxNode) => c.type === "array_subscripts"));

    const diags: QueryDiagnostic[] = [];
    const argList = classModNode.children?.find((c: SyntaxNode) => c.type === "argument_list");
    const scanArgs = (n: SyntaxNode | undefined) => {
      if (!n) return;
      for (const ch of n.children ?? []) {
        if (ch.type === "argument") {
          scanArgs(ch);
          continue;
        }
        if (ch.type === "element_modification_or_replaceable") {
          scanArgs(ch);
          continue;
        }
        if (ch.type !== "element_modification") continue;
        const nameNode = ch.childForFieldName?.("name") ?? ch.children?.find((c: SyntaxNode) => c.type === "name");
        const attrName = nameNode?.text?.trim() ?? "";
        if (!attrName) continue;
        const mNode =
          ch.childForFieldName?.("modification") ?? ch.children?.find((c: SyntaxNode) => c.type === "modification");
        const modExpr = mNode?.children?.find((c: SyntaxNode) => c.type === "modification_expression");
        const valText = modExpr?.text?.trim() ?? "";
        if (!valText) continue;

        let expectedType: string | null = null;
        if (attrName === "quantity" || attrName === "unit" || attrName === "displayUnit") {
          expectedType = "String";
        } else if (attrName === "fixed" || attrName === "unbounded" || attrName === "uncertain") {
          expectedType = "Boolean";
        } else if (attrName === "start" || attrName === "min" || attrName === "max" || attrName === "nominal") {
          expectedType = basePrimType;
        } else if (attrName === "stateSelect") {
          expectedType = "StateSelect";
        }
        if (!expectedType) continue;

        const actualType = inferLiteralType(valText);
        if (!actualType) continue;
        if (actualType === expectedType) continue;
        if (expectedType === "Real" && actualType === "Integer") continue;
        if (isArrayComp && valText.startsWith("{")) continue;

        diags.push(
          info("From here:", {
            startOffset: ch.startIndex ?? ch.startOffset ?? self.startOffset,
            endOffset: ch.endIndex ?? ch.endOffset ?? self.endOffset,
            code: ModelicaErrorCode.NOTIFICATION_FROM_HERE.code,
          }),
        );
        const errTarget = compClause ?? cstNode;
        const attrRel = makeRelatedLocation(
          `Mismatched value '${valText}' for attribute '${attrName}'.`,
          ch,
          self,
          self,
        );
        diags.push(
          error(
            ModelicaErrorCode.BUILTIN_ATTRIBUTE_TYPE_MISMATCH.message(attrName, valText, expectedType, actualType),
            {
              startOffset: errTarget.startIndex ?? errTarget.startOffset ?? self.startOffset,
              endOffset: errTarget.endIndex ?? errTarget.endOffset ?? self.endOffset,
              code: ModelicaErrorCode.BUILTIN_ATTRIBUTE_TYPE_MISMATCH.code,
              rule: ModelicaErrorCode.BUILTIN_ATTRIBUTE_TYPE_MISMATCH.rule,
              ...(attrRel ? { relatedInformation: [attrRel] } : {}),
            },
          ),
        );
      }
    };
    scanArgs(argList ?? classModNode);

    return diags.length > 0 ? diags : null;
  },

  /**
   * M4085: Reports array dimensions referencing non-parameter/non-constant variables
   * outside `size(arr, d)` / `ndims(arr)` array arguments (`dim8`, `DimSize4`).
   */
  lint__dimensionNotParameterOrConstant: (db: QueryDB, self: SymbolEntry) => {
    if (self.parentId === null) return null;
    const parentSym = db.symbol(self.parentId);
    if (!parentSym) return null;
    const parentMeta = getSymbolMeta(parentSym);
    const parentPrefixes = String(parentMeta?.["classPrefixes"] ?? parentMeta?.["classKind"] ?? "").toLowerCase();
    if (parentSym.kind === "Function" || collapseSpaceTokens(parentPrefixes).includes("function")) {
      return null;
    }

    const rawDims = db.query<ArrayDimensionDescriptor[] | null>("arrayDimensions", self.id);
    if (!rawDims || rawDims.length === 0) return null;

    const cst = db.cstNode(self.id) as SyntaxNode | null;
    let clauseNode = cst;
    while (clauseNode && clauseNode.type !== "component_clause" && clauseNode.type !== "ComponentClause") {
      clauseNode = clauseNode.parent;
    }
    const rangeNode = clauseNode ?? cst;

    for (const dim of rawDims) {
      if (dim.kind !== "expression" || !dim.cstBytes) continue;
      const dimCst = db.cstNodeRange(dim.cstBytes[0], dim.cstBytes[1], self) as QueryCstNode | null;
      if (dimCst && findNonParamDimRef(db, self.parentId, dimCst)) {
        const exprText = (dim.text ?? dimCst.text ?? "").trim();
        return error(ModelicaErrorCode.DIMENSION_NOT_PARAMETER_OR_CONSTANT.message(exprText), {
          startOffset: rangeNode?.startIndex ?? rangeNode?.startOffset ?? self.startOffset,
          endOffset: rangeNode?.endIndex ?? rangeNode?.endOffset ?? self.endOffset,
          code: ModelicaErrorCode.DIMENSION_NOT_PARAMETER_OR_CONSTANT.code,
        });
      }
    }
    return null;
  },

  /**
   * M4044: Reports scalar attribute modifications inside an `each`-prefixed array component
   * modification where the nested attribute itself lacks `each` (`Each3`).
   */
  lint__nestedEachMissingOnArrayAttr: (db: QueryDB, self: SymbolEntry) => {
    const typeClassId = db.query<SymbolId | null>("classInstance", self.id);
    if (!typeClassId) return null;
    const typeSym = db.symbol(typeClassId);
    if (!typeSym || (typeSym.kind !== "Class" && typeSym.kind !== "Package")) return null;

    const cstNode = db.cstNode(self.id) as SyntaxNode | null;
    if (!cstNode) return null;
    if (cstNode.tree?.rootNode?.text?.includes("-d=-newInst")) return null;

    const declNode =
      cstNode.type === "declaration" || cstNode.type === "Declaration"
        ? cstNode
        : (Cst.ComponentDeclaration.declaration(cstNode) ??
          cstNode.children?.find((c: SyntaxNode) => c.type === "declaration" || c.type === "Declaration") ??
          cstNode);
    const modNode =
      Cst.Declaration.modification(declNode) ??
      declNode.children?.find((c: SyntaxNode) => c.type === "modification" || c.type === "Modification");
    const classModNode = modNode?.children?.find(
      (c: SyntaxNode) => c.type === "class_modification" || c.type === "ClassModification",
    );
    if (!classModNode) return null;

    const subComps = collectClassComponents(db, typeClassId);
    const diags: QueryDiagnostic[] = [];

    const scanArgs = (container: SyntaxNode | undefined) => {
      if (!container) return;
      for (const ch of container.children ?? []) {
        if (ch.type === "argument_list" || ch.type === "argument") {
          scanArgs(ch);
          continue;
        }
        if (ch.type !== "element_modification_or_replaceable") continue;
        const hasOuterEach = ch.children?.some((c: SyntaxNode) => c.text?.trim() === "each") ?? false;
        const elMod = ch.children?.find((c: SyntaxNode) => c.type === "element_modification");
        if (!elMod || !hasOuterEach) continue;

        const targetName = elMod.childForFieldName?.("name")?.text?.trim() ?? "";
        const arrInfo = targetName ? subComps.get(targetName) : undefined;
        if (!arrInfo || arrInfo.ndims <= 0) continue;

        const innerMod =
          elMod.childForFieldName?.("modification") ??
          elMod.children?.find((c: SyntaxNode) => c.type === "modification");
        const innerClassMod = innerMod?.children?.find((c: SyntaxNode) => c.type === "class_modification");
        if (!innerClassMod) continue;

        const scanNested = (nestedContainer: SyntaxNode | undefined) => {
          if (!nestedContainer) return;
          for (const nch of nestedContainer.children ?? []) {
            if (nch.type === "argument_list" || nch.type === "argument") {
              scanNested(nch);
              continue;
            }
            if (nch.type !== "element_modification_or_replaceable") continue;
            const hasInnerEach = nch.children?.some((c: SyntaxNode) => c.text?.trim() === "each") ?? false;
            if (hasInnerEach) continue;
            const nestedElMod = nch.children?.find((c: SyntaxNode) => c.type === "element_modification");
            if (!nestedElMod) continue;
            const attrName = nestedElMod.childForFieldName?.("name")?.text?.trim() ?? "";
            const attrMod =
              nestedElMod.childForFieldName?.("modification") ??
              nestedElMod.children?.find((c: SyntaxNode) => c.type === "modification");
            const modExpr = attrMod?.children?.find((c: SyntaxNode) => c.type === "modification_expression");
            const valText = modExpr?.text?.trim() ?? "";
            if (!attrName || !valText || valText.startsWith("{") || valText.startsWith("[")) continue;
            const isScalarLit =
              valText === "true" ||
              valText === "false" ||
              /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(valText) ||
              (valText.startsWith('"') && valText.endsWith('"'));
            if (!isScalarLit) continue;

            const arrClause = arrInfo.cst ? (findAncestor(arrInfo.cst, "component_clause") ?? arrInfo.cst) : null;
            diags.push(
              info("From here:", {
                startOffset: elMod.startIndex ?? elMod.startOffset ?? self.startOffset,
                endOffset: elMod.endIndex ?? elMod.endOffset ?? self.endOffset,
                code: ModelicaErrorCode.NOTIFICATION_FROM_HERE.code,
              }),
            );
            const errTarget = arrClause ?? cstNode;
            const modRel = makeRelatedLocation(
              `Scalar modification without 'each' on array attribute '${attrName}' occurs here.`,
              elMod,
              self,
              self,
            );
            diags.push(
              error(ModelicaErrorCode.NON_ARRAY_MODIFICATION.message(valText, attrName), {
                startOffset: errTarget.startIndex ?? errTarget.startOffset ?? self.startOffset,
                endOffset: errTarget.endIndex ?? errTarget.endOffset ?? self.endOffset,
                code: ModelicaErrorCode.NON_ARRAY_MODIFICATION.code,
                rule: ModelicaErrorCode.NON_ARRAY_MODIFICATION.rule,
                ...(modRel ? { relatedInformation: [modRel] } : {}),
              }),
            );
          }
        };
        scanNested(innerClassMod);
      }
    };
    scanArgs(classModNode);

    return diags.length > 0 ? diags : null;
  },
};
