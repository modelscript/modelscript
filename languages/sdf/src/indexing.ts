// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/sdf` — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes IEEE 1497 Standard Delay Format (SDF) back-annotation files (`.sdf`, `.sdf3`)
 * into `UnifiedWorkspace`, strictly requiring `(DELAYFILE` content sniffing so `.sdf`
 * files never collide with `molfile`, `smiles`, or `urdf`.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseSdf } from "./parser/index.js";

export const sdfIndexing: LanguageIndexingConfig = {
  canIndex(_uri: string, text: string): boolean {
    if (!text) return false;
    return /\(\s*DELAYFILE\b/i.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseSdf(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootName = program.header.design ?? "DELAYFILE";
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        sdfVersion: program.header.sdfVersion ?? "3.0",
        timescale: program.header.timescale?.raw ?? "1ns",
        cellCount: program.cells.length,
      },
      {
        ruleName: "DelayFile",
        namePath: "design",
      },
    );

    for (const cell of program.cells) {
      const cellName = cell.instance ?? cell.cellType ?? "cell";
      const cellId = ctx.addSymbol(
        cellName,
        "Class",
        rootId,
        cell.span.startOffset,
        cell.span.endOffset,
        {
          cellType: cell.cellType ?? "unknown",
          instance: cell.instance ?? "*",
          delayBlockCount: cell.delays.length,
          timingCheckCount: cell.timingChecks.length,
        },
        {
          ruleName: "CellDecl",
          namePath: "instance",
        },
      );

      for (const block of cell.delays) {
        for (const spec of block.specs) {
          if (spec.kind === "IOPATH") {
            ctx.addSymbol(
              `${spec.inputPort.name}->${spec.outputPort.name}`,
              "Property",
              cellId,
              spec.span.startOffset,
              spec.span.endOffset,
              {
                kind: "IOPATH",
                mode: block.mode,
                delays: spec.delays.map((d) => d.raw),
              },
              {
                ruleName: "IoPathSpec",
                namePath: "output",
              },
            );
          } else if (spec.kind === "INTERCONNECT") {
            ctx.addSymbol(
              `${spec.fromPort.name}->${spec.toPort.name}`,
              "Property",
              cellId,
              spec.span.startOffset,
              spec.span.endOffset,
              {
                kind: "INTERCONNECT",
                mode: block.mode,
                delays: spec.delays.map((d) => d.raw),
              },
              {
                ruleName: "InterconnectSpec",
                namePath: "to",
              },
            );
          }
        }
      }

      for (const chk of cell.timingChecks) {
        ctx.addSymbol(
          `${chk.kind}:${chk.dataPort.name}`,
          "Function",
          cellId,
          chk.span.startOffset,
          chk.span.endOffset,
          {
            kind: chk.kind,
            dataPort: chk.dataPort.raw,
            refPort: chk.refPort?.raw,
            limits: chk.limits.map((l) => l.raw),
          },
          {
            ruleName: "TimingCheckSpec",
            namePath: "dataPort",
          },
        );
      }
    }
  },
};
