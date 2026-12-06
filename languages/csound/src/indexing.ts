// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/csound` — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes Csound / MUSIC-N orchestra (`.orc`), score (`.sco`), and unified
 * synthesizer (`.csd`) files with content sniffing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseCsound } from "./parser/index.js";

export const csoundIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".orc") || lower.endsWith(".sco") || lower.endsWith(".csd")) {
      return true;
    }
    if (!text) return false;
    if (/<CsoundSynthesizer>/i.test(text)) {
      return true;
    }
    return /\binstr\b/.test(text) && /\bendin\b/.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseCsound(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.title,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        format: program.format,
        headers: program.headers.length,
        instruments: program.instruments.length,
        scoreStatements: program.scoreStatements.length,
      },
      {
        ruleName: "Program",
        namePath: "title",
      },
    );

    for (const hdr of program.headers) {
      ctx.addSymbol(
        hdr.name,
        "Constant",
        rootId,
        hdr.span.startOffset,
        hdr.span.endOffset,
        { kind: "HEADER", value: hdr.value },
        {
          ruleName: "HeaderAssignment",
          namePath: hdr.name,
          nameStartOffset: hdr.nameSpan.startOffset,
          nameEndOffset: hdr.nameSpan.endOffset,
        },
      );
    }

    for (const instr of program.instruments) {
      const instrName = `instr ${instr.id}`;
      const instrSymbolId = ctx.addSymbol(
        instrName,
        "Class",
        rootId,
        instr.span.startOffset,
        instr.span.endOffset,
        { kind: "INSTR", id: instr.id, statements: instr.statements.length },
        {
          ruleName: "InstrBlock",
          namePath: instrName,
          nameStartOffset: instr.headerSpan.startOffset,
          nameEndOffset: instr.headerSpan.endOffset,
        },
      );

      for (const stmt of instr.statements) {
        if (stmt.kind === "assignment") {
          ctx.addSymbol(
            stmt.target,
            "Variable",
            instrSymbolId,
            stmt.span.startOffset,
            stmt.span.endOffset,
            { kind: "ASSIGN" },
            {
              ruleName: "AssignmentStmt",
              namePath: stmt.target,
              nameStartOffset: stmt.targetSpan.startOffset,
              nameEndOffset: stmt.targetSpan.endOffset,
            },
          );
        } else {
          for (const target of stmt.targets) {
            ctx.addSymbol(
              target,
              "Variable",
              instrSymbolId,
              stmt.span.startOffset,
              stmt.span.endOffset,
              { kind: "OPCODE", opcode: stmt.opcode },
              {
                ruleName: "OpcodeStmt",
                namePath: target,
              },
            );
          }
        }
      }
    }

    for (const sco of program.scoreStatements) {
      if (sco.opcode === "f" && sco.pfields.length > 0) {
        const tableNum = sco.pfields[0]!;
        ctx.addSymbol(
          `ftable ${tableNum}`,
          "Function",
          rootId,
          sco.span.startOffset,
          sco.span.endOffset,
          { kind: "FTABLE", pfields: sco.pfields },
          {
            ruleName: "ScoreStmt",
            namePath: `f${tableNum}`,
          },
        );
      }
    }
  },
};
