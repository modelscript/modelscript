// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/ada` — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes Ada 83 / Ada 95 compilation units (`.adb`, `.ads`, `.ada`)
 * into `UnifiedWorkspace`.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseAda } from "./parser/index.js";

export const adaIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".adb") || lower.endsWith(".ads") || lower.endsWith(".ada")) {
      return true;
    }
    if (!text) return false;
    const hasUnitHeader = /\b(?:package(?:\s+body)?|procedure)\s+[A-Za-z_][A-Za-z0-9_.]*(?:\s*\([^)]*\))?\s+is\b/i.test(
      text,
    );
    const hasBlockTerminator = /\b(?:begin|end)\b/i.test(text);
    return hasUnitHeader && hasBlockTerminator;
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseAda(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootKind = program.unitKind === "procedure" || program.unitKind === "function" ? "Function" : "Package";
    const rootId = ctx.addSymbol(
      program.unitName,
      rootKind,
      null,
      0,
      ctx.text.length,
      {
        unitKind: program.unitKind,
        packageCount: program.packages.length,
        subprogramCount: program.subprograms.length,
      },
      {
        ruleName: "Program",
        namePath: program.unitName,
      },
    );

    const indexTypes = (typeDecls: typeof program.typeDecls, parentId: number, scopePrefix: string): void => {
      for (const td of typeDecls) {
        ctx.addSymbol(
          td.name,
          "Class",
          parentId,
          td.span.startOffset,
          td.span.endOffset,
          {
            kind: td.kind,
            ...(td.digits !== undefined ? { digits: td.digits } : {}),
            ...(td.delta !== undefined ? { delta: td.delta } : {}),
            ...(td.rangeLow !== undefined ? { rangeLow: td.rangeLow } : {}),
            ...(td.rangeHigh !== undefined ? { rangeHigh: td.rangeHigh } : {}),
          },
          {
            ruleName: td.kind === "subtype" ? "SubtypeDecl" : "TypeDecl",
            namePath: `${scopePrefix}.${td.name}`,
          },
        );
      }
    };

    const indexVars = (decls: typeof program.declarations, parentId: number, scopePrefix: string): void => {
      for (const decl of decls) {
        ctx.addSymbol(
          decl.name,
          decl.isConstant ? "Constant" : "Variable",
          parentId,
          decl.span.startOffset,
          decl.span.endOffset,
          {
            typeSpecifier: decl.typeName,
            isConstant: decl.isConstant,
            ...(decl.initialValue !== undefined ? { defaultValue: decl.initialValue } : {}),
          },
          {
            ruleName: "ObjectDecl",
            namePath: `${scopePrefix}.${decl.name}`,
          },
        );
      }
    };

    const indexSubprograms = (subs: typeof program.subprograms, parentId: number, scopePrefix: string): void => {
      for (const sub of subs) {
        const subPath = `${scopePrefix}.${sub.name}`;
        const subId = ctx.addSymbol(
          sub.name,
          "Function",
          parentId,
          sub.span.startOffset,
          sub.span.endOffset,
          {
            kind: sub.kind,
            isSpecOnly: sub.isSpecOnly,
            ...(sub.returnType !== undefined ? { returnType: sub.returnType } : {}),
          },
          {
            ruleName: "SubprogramDecl",
            namePath: subPath,
          },
        );
        for (const param of sub.params) {
          ctx.addSymbol(
            param.name,
            "Variable",
            subId,
            param.span.startOffset,
            param.span.endOffset,
            {
              typeSpecifier: param.typeName,
              mode: param.mode,
            },
            {
              ruleName: "ParamDecl",
              namePath: `${subPath}.${param.name}`,
            },
          );
        }
        indexTypes(sub.typeDecls, subId, subPath);
        indexVars(sub.declarations, subId, subPath);
      }
    };

    for (const pkg of program.packages) {
      const pkgId = ctx.addSymbol(
        pkg.name,
        "Package",
        rootId,
        pkg.span.startOffset,
        pkg.span.endOffset,
        { isBody: pkg.isBody },
        {
          ruleName: "PackageDecl",
          namePath: pkg.name,
        },
      );
      indexTypes(pkg.typeDecls, pkgId, pkg.name);
      indexVars(pkg.declarations, pkgId, pkg.name);
      indexSubprograms(pkg.subprograms, pkgId, pkg.name);
      for (const t of pkg.tasks) {
        ctx.addSymbol(
          t.name,
          "Class",
          pkgId,
          t.span.startOffset,
          t.span.endOffset,
          { kind: t.kind, isBody: t.isBody },
          {
            ruleName: t.kind === "protected" ? "ProtectedDecl" : "TaskDecl",
            namePath: `${pkg.name}.${t.name}`,
          },
        );
      }
    }

    indexTypes(program.typeDecls, rootId, program.unitName);
    indexVars(program.declarations, rootId, program.unitName);
    indexSubprograms(program.subprograms, rootId, program.unitName);
    for (const t of program.tasks) {
      ctx.addSymbol(
        t.name,
        "Class",
        rootId,
        t.span.startOffset,
        t.span.endOffset,
        { kind: t.kind, isBody: t.isBody },
        {
          ruleName: t.kind === "protected" ? "ProtectedDecl" : "TaskDecl",
          namePath: `${program.unitName}.${t.name}`,
        },
      );
    }
  },
};
