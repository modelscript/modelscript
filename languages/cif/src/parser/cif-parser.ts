// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CifCommand, CifDocument, CifParseError, CifSymbolDef } from "../types.js";
import { parseCifViaWasm } from "./wasm-loader.js";

/**
 * Parses a Caltech Intermediate Form 2.0 (CIF) source string strictly using the
 * native WebAssembly GLR parser (`parser.wasm`) via zero-allocation linear CST traversal.
 */
export function parseCif(source: string): CifDocument {
  const { commands, hasEndCommand, parseErrors: wasmErrors } = parseCifViaWasm(source);

  const symbols = new Map<number, CifSymbolDef>();
  const symbolOrder: number[] = [];
  const duplicateSymbolIds: Array<{
    id: number;
    line: number;
    column: number;
    startOffset?: number;
    endOffset?: number;
  }> = [];
  const unmatchedDefFinishes: Array<{
    line: number;
    column: number;
    startOffset?: number;
    endOffset?: number;
  }> = [];
  const nestedDefStarts: Array<{
    id: number;
    parentId: number;
    line: number;
    column: number;
    startOffset?: number;
    endOffset?: number;
  }> = [];
  const topLevelCommands: CifCommand[] = [];
  const allCommands: CifCommand[] = [];
  const parseErrors: CifParseError[] = [...wasmErrors];

  let activeSymbol: CifSymbolDef | null = null;
  let lastSymbolForUserName: CifSymbolDef | null = null;

  for (const cmd of commands) {
    allCommands.push(cmd);

    switch (cmd.kind) {
      case "DS": {
        if (activeSymbol !== null) {
          nestedDefStarts.push({
            id: cmd.symbolId,
            parentId: activeSymbol.id,
            line: cmd.line,
            column: cmd.column,
            startOffset: cmd.startOffset,
            endOffset: cmd.endOffset,
          });
          activeSymbol.endLine = cmd.line;
          activeSymbol.endOffset = cmd.endOffset;
          activeSymbol.closed = false;
        }
        if (symbols.has(cmd.symbolId)) {
          duplicateSymbolIds.push({
            id: cmd.symbolId,
            line: cmd.line,
            column: cmd.column,
            startOffset: cmd.startOffset,
            endOffset: cmd.endOffset,
          });
        }
        const def: CifSymbolDef = {
          id: cmd.symbolId,
          scaleA: cmd.a,
          scaleB: cmd.b,
          commands: [],
          startLine: cmd.line,
          endLine: cmd.line,
          startOffset: cmd.startOffset,
          endOffset: cmd.endOffset,
          closed: false,
        };
        if (!symbols.has(cmd.symbolId)) {
          symbolOrder.push(cmd.symbolId);
        }
        symbols.set(cmd.symbolId, def);
        activeSymbol = def;
        lastSymbolForUserName = def;
        topLevelCommands.push(cmd);
        break;
      }
      case "DF": {
        if (activeSymbol === null) {
          unmatchedDefFinishes.push({
            line: cmd.line,
            column: cmd.column,
            startOffset: cmd.startOffset,
            endOffset: cmd.endOffset,
          });
        } else {
          activeSymbol.endLine = cmd.line;
          activeSymbol.endOffset = cmd.endOffset;
          activeSymbol.closed = true;
          activeSymbol = null;
        }
        topLevelCommands.push(cmd);
        break;
      }
      case "User": {
        // CIF convention: `9 <symbol_name>;` inside a definition assigns the symbol name
        if (cmd.digit === 9 && cmd.text.length > 0 && (activeSymbol ?? lastSymbolForUserName)) {
          const target = activeSymbol ?? lastSymbolForUserName!;
          if (!target.name) {
            target.name = cmd.text;
          }
        }
        if (activeSymbol !== null) {
          activeSymbol.commands.push(cmd);
        } else {
          topLevelCommands.push(cmd);
        }
        break;
      }
      case "E": {
        topLevelCommands.push(cmd);
        break;
      }
      default: {
        if (activeSymbol !== null) {
          activeSymbol.commands.push(cmd);
        } else {
          topLevelCommands.push(cmd);
        }
        break;
      }
    }
  }

  return {
    symbols,
    symbolOrder,
    duplicateSymbolIds,
    unmatchedDefFinishes,
    nestedDefStarts,
    topLevelCommands,
    allCommands,
    hasEndCommand,
    parseErrors,
    rawLength: source.length,
    rawText: source,
  };
}
