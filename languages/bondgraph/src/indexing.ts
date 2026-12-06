// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * UnifiedWorkspace indexing configuration for `@modelscript/bondgraph`.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseBondgraph } from "./parser/index.js";

export const bondgraphIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".bg") || lower.endsWith(".enp") || lower.endsWith(".enport")) {
      return true;
    }
    if (!text) return false;

    const hasPowerBond =
      /(?:^|\s)(?:BOND\s+)?(?:[A-Za-z_][A-Za-z0-9_]*|[01])\s*->\s*(?:[A-Za-z_][A-Za-z0-9_]*|[01])(?:\s|$)/m.test(text);
    if (!hasPowerBond) return false;

    const hasBondGraphElement =
      /\b(?:SE|SF|TF|GY)\s+[A-Za-z_][A-Za-z0-9_]*/.test(text) ||
      /\bJUNCTION\s+[01]\s+[A-Za-z_][A-Za-z0-9_]*/i.test(text) ||
      /\b(?:NODE|ELEMENT)\s+[A-Za-z_][A-Za-z0-9_]*\s+(?:SE|SF|I|C|R|TF|GY|0|1)\b/i.test(text) ||
      (/^\s*SYSTEM\s+[A-Za-z_][A-Za-z0-9_]*/im.test(text) &&
        /(?:^|\s)[01]\s*->|\b[ICR]\s+[A-Za-z_][A-Za-z0-9_]*/m.test(text));

    return hasBondGraphElement;
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseBondgraph(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.systemName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        nodeCount: program.nodes.size,
        bondCount: program.bonds.length,
      },
      {
        ruleName: "Program",
        namePath: "name",
      },
    );

    for (const node of program.nodes.values()) {
      const isJunction = node.kind === "0" || node.kind === "1";
      ctx.addSymbol(
        node.name,
        isJunction ? "Class" : "Component",
        rootId,
        node.span.startOffset,
        node.span.endOffset,
        {
          kind: node.kind,
          ...(node.value !== undefined ? { value: node.value } : {}),
        },
        {
          ruleName: isJunction ? "JunctionDecl" : "ElementDecl",
          namePath: "name",
        },
      );
    }

    for (const param of [...program.parameters.values(), ...program.initialConditions.values()]) {
      ctx.addSymbol(
        param.name,
        "Variable",
        rootId,
        param.span.startOffset,
        param.span.endOffset,
        {
          kind: param.kind,
          value: param.value,
        },
        {
          ruleName: param.kind === "PARAM" ? "ParamDecl" : "InconDecl",
          namePath: "name",
        },
      );
    }

    for (const bond of program.bonds) {
      ctx.addSymbol(
        bond.id,
        "Property",
        rootId,
        bond.span.startOffset,
        bond.span.endOffset,
        {
          from: bond.from,
          to: bond.to,
        },
        {
          ruleName: bond.explicitSyntax === "BOND" ? "BondStmt" : "DirectBondStmt",
          namePath: "id",
        },
      );
    }
  },
};
