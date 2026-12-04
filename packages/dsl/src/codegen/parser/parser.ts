// SPDX-License-Identifier: AGPL-3.0-or-later

import type * as fsType from "node:fs";
import type * as pathType from "node:path";
import { GLRTable, LRAutomaton } from "../../dsl/automata.js";
import { NormalizedGrammar } from "../../dsl/grammar.js";
import { LanguageOptions, SOURCE_PATH_SYMBOL, SOURCE_TEXT_SYMBOL } from "../../dsl/language.js";
import { extractLanguageAST } from "../transpiler/ast-loader.js";
import {
  buildSemanticLegendState,
  classifyTerminalByStructure,
  extractSemanticModifierNames,
} from "./semantic-tokens.js";

import {
  aliasCode,
  arenaCode,
  bdfCode,
  bltCode,
  branch_and_boundCode,
  builtins_mathCode,
  casCode,
  coloringCode,
  correspondenceCode,
  cseCode,
  daeAccessorsCode,
  daeBuilderCode,
  daeTypesCode,
  delayCode,
  doeCode,
  dualCode,
  engineCode,
  evalCode,
  eventsCode,
  fmi2_wasmCode,
  fmi3_wasmCode,
  foldCode,
  groebnerCode,
  gssCode,
  hashmapCode,
  homotopyCode,
  integrateCode,
  integratorsCode,
  intervalCode,
  isolationCode,
  linalgCode,
  lspCode,
  matrixCode,
  mccormickCode,
  monte_carloCode,
  ontologyCode,
  ontology_projectionCode,
  pantelidesCode,
  parserLoopCode,
  polyglot_arenaCode,
  recoveryCode,
  rootShimFiles,
  runtimeTemplateFiles,
  scalarizeCode,
  scope_stackCode,
  sparse_choleskyCode,
  sparse_luCode,
  statementsCode,
  string_poolCode,
  stubCode,
  tapeCode,
  tearingCode,
  tgg_reconcilerCode,
  trigramCode,
  verifierCode,
  vmapCode,
} from "../../src-gen/runtime-templates.js";
import { generateCFG } from "../analysis/cfg.js";
import { generateDataflow } from "../analysis/dataflow.js";
import { generateIsolationDomain } from "../analysis/isolation.js";
import { generatePantelidesDomain } from "../analysis/pantelides.js";
import { generateSimplex } from "../analysis/simplex.js";
import { generateSSA } from "../analysis/ssa.js";
import { generateBlockLayoutConstants } from "../emitters/ir_layout.js";
import { generateTypes } from "../emitters/types.js";
import { compileMcpConfig } from "../rewriting/compile_mcp.js";
import { compileTGGRules } from "../rewriting/compile_tgg.js";
import { generateEGraphEngine } from "../rewriting/egraph.js";
import { generateAliasAnalysis } from "../shared/alias.js";
import { generateCodeGraphBridge, generateLanguageHooksModule } from "../shared/graph.js";
import { transpileClass, transpileHelperFunction } from "../transpiler/transpiler.js";
import { generateOctagonDomain } from "../typesys/octagon.js";
import { generateReasoner } from "../typesys/reasoner.js";
import { generateSAT } from "../typesys/sat.js";
import { generateTypeSystem } from "../typesys/typesys.js";
import { generateLexer, toCodePoints } from "./lexer.js";
import type { CollectedParserTable, CollectedParserTables } from "./tables-blob.js";

/**
 * The consolidated result of a successful grammar analysis and parsing phase.
 */
export interface ParserGenerationResult {
  /** The normalized grammar AST containing rules, precedence matrices, and aliases. */
  grammar: NormalizedGrammar;
  /** The generated LR State Machine handling states, GOTO, and lookaheads. */
  automaton: LRAutomaton;
  /** The action and goto lookup tables computed for the GLR parser. */
  table: GLRTable;
}

/**
 * Orchestrates the compilation of a raw DSL definition into a normalized grammar,
 * builds the LALR(1) state machine, and generates the GLR lookup tables.
 *
 * @param options The compiler options / DSL definition
 * @returns The generated grammar, LR automaton, and GLR action/goto tables
 */
export function generateParser<RuleName extends string>(options: LanguageOptions<RuleName>): ParserGenerationResult {
  const grammar = new NormalizedGrammar(options as unknown as LanguageOptions);
  const automaton = new LRAutomaton(grammar);
  const table = new GLRTable(grammar, automaton);

  return { grammar, automaton, table };
}

/**
 * A virtual file object representing an AssemblyScript source file.
 */
export interface GeneratedFile {
  /** The desired relative filename (e.g. `parser.ts`, `arena.ts`). */
  filename: string;
  /** The generated source code content. */
  content: string;
}

/**
 * Orchestrates the conversion of the GLR lookup tables and AST logic
 * into executable AssemblyScript source files. Generates static WASM
 * arrays and injects token/preprocessor hooks into the runtime templates.
 *
 * Key algorithmic responsibilities:
 * 1. Encodes `ACTION` and `GOTO` tables into flat hex-decoded linear memory arrays,
 *    sorting `REDUCE` actions by dynamic precedence and production ID.
 * 2. Computes Minimum Repair Distance (`mrd_data`), token insertion/deletion cost tables,
 *    and the bounded 64-step lookahead reachability relaxation (`reachability_matrix` and
 *    1-token `precomputed_repairs`) used by the GLR error recovery engine.
 * 3. Precomputes structural field projection tables (`type_fields` / `type_field_data`),
 *    tagging indirect synthetic (`_`-prefixed) child hops with the `0x8000` bitflag so
 *    `FieldCursor._advance` can transparently traverse hidden grammar rules at runtime.
 * 4. Emits LSP semantic token tables, bracket balance deltas, compiled CST lint dispatchers,
 *    E-graph equality saturation hooks, TGG reconcilers, and abstract interpretation domains.
 *
 * @param originalGrammar The original DSL definition block
 * @param grammar The normalized grammar representation
 * @param table The precomputed GLR tables
 * @param syncTokens Tokens marked explicitly for error recovery anchors
 * @param preprocessorHook The name of the lexer entry function (default: "lex")
 * @returns Array of AssemblyScript file payloads to be compiled by `asc`
 */
export interface GenerateParserTablesOptions {
  patchStaticTables?: boolean | undefined;
  staticTablesOut?: { blob?: Uint8Array | undefined } | undefined;
  collectedTablesOut?: { data?: CollectedParserTables | undefined } | undefined;
  tablesOnly?: boolean | undefined;
  runtimeProfile?: "full" | "parser" | undefined;
}

export function generateParserTables(
  originalGrammar: LanguageOptions,
  grammar: NormalizedGrammar,
  table: GLRTable,
  syncTokens: string[] = [],
  preprocessorHook = "",
  options?: GenerateParserTablesOptions,
): GeneratedFile[] {
  (originalGrammar as LanguageOptions & { fieldToInt?: Map<string, number> }).fieldToInt = grammar.fieldToInt;
  const LEX_FN = preprocessorHook ? preprocessorHook : "lex";
  const isParserOnly = options?.runtimeProfile === "parser";
  const tablesOnly = Boolean(options?.tablesOnly);
  const collectedTables = options?.collectedTablesOut ? new Map<string, CollectedParserTable>() : null;
  const STATIC_TABLES_PLACEHOLDER = "/* __STATIC_TABLES_BASE__ */\n";
  const needsDaeInParser =
    !isParserOnly || Boolean(originalGrammar.simplification?.rules && originalGrammar.simplification.rules.length > 0);
  const fullOnlyImports = !isParserOnly
    ? `import { CorrespondenceIndex } from "./correspondence";\nimport { PolyglotArena } from "./polyglot_arena";\n`
    : "";
  const daeImportLine = needsDaeInParser ? `import { DaeBuilder } from "./dae";\n` : "";
  let code = `import { ChunkedUint32Array, ChunkedInt32Array, UnmanagedUint32Array } from "./array";\nimport { allocNode, getInputBuffer, atomicChunkAlloc, getArenaOffset, getNodeType, getNodeFirstChild, getNodeNextSibling } from "./arena";\n${daeImportLine}import { allocDiagnostic } from "./graph";\n${fullOnlyImports}export { getInputBuffer } from "./arena";\nimport { decodeHexIntArray, decodeHexU16Array, decodeHexByteArray, decodePackedIntArray, decodePackedU16Array, decodePackedByteArray } from "./encoding";\nexport { decodeHexIntArray, decodeHexU16Array, decodeHexByteArray, decodePackedIntArray, decodePackedU16Array, decodePackedByteArray };\n\n@external("parser", "logInt")\nexport declare function logInt(val: i32): void;\n\nexport let expected_tokens: usize = 0;\n\n${STATIC_TABLES_PLACEHOLDER}`;

  // Types & SyntaxType enum (kept internal to WASM; JS/TS reads them from generated types/constants)
  const typesContent = generateTypes(originalGrammar, grammar);
  code += `\nimport { SyntaxType, FieldId, NodeFlag } from "./types";\n`;

  code += `\n// GLR Parser Tables\n`;
  code += `// Generated for ${grammar.productions.length} productions and ${table.actionTable.size} states\n\n`;

  // Section 1: Symbol & State Count Validation
  // AST node types are packed into a 10-bit field in the 32-bit node header, capping grammar symbols at 1023.
  const symToInt = grammar.symToInt;
  let maxSymbolId = 0;
  for (const [sym, id] of symToInt.entries()) {
    if (sym !== "EOF" && id > maxSymbolId) {
      maxSymbolId = id;
    }
  }
  if (maxSymbolId >= 1023) {
    throw new Error(
      `Grammar '${originalGrammar.name}' exceeds maximum supported symbol count of 1022 (has ${maxSymbolId}). AST node type is packed into 10 bits and ID 1023 is reserved for EOF.`,
    );
  }
  const startSymName = Object.keys(originalGrammar.rules ?? {})[0] || "Program";
  const startSymId = symToInt.get(startSymName) || 1;
  let maxTerminalId = 0;
  for (const term of grammar.terminals) {
    if (term !== "EOF" && term !== "ERROR") {
      const id = symToInt.get(term);
      if (id !== undefined && id > maxTerminalId) {
        maxTerminalId = id;
      }
    }
  }
  const eofSymId = symToInt.get("EOF") ?? 1023;
  code += `export const SYMBOL_COUNT = ${maxSymbolId};\n`;
  code += `export const STATE_COUNT = ${table.actionTable.size};\n`;
  code += `export const START_SYMBOL_ID = ${startSymId};\n\n`;

  // Section 2: Flatten GLR ACTION Table
  // Group actions by state and lookahead symbol, sorting REDUCE actions by descending dynamic precedence
  // (and breaking ties by production ID) so higher-priority reductions are explored first.
  const actionOffsets: number[] = [];
  const actionData: number[] = [];
  const actionDispRows: Array<[number, number][]> = [];
  const actionMultiOffsets: number[] = [];
  if (table.actionTable.size >= 16384 || grammar.productions.length >= 16384) {
    throw new Error(
      `Grammar '${originalGrammar.name}' exceeds 14-bit inline action tag limit (${table.actionTable.size} states, ${grammar.productions.length} productions; max 16383).`,
    );
  }
  const laStrideBytes = (maxTerminalId + 2 + 7) >> 3;
  const pureReduceLaRow = new Uint16Array(table.actionTable.size).fill(0xffff);
  const pureReduceLaSeen = new Map<string, number>();
  const pureReduceLaUnique: Uint8Array[] = [];

  const prodById = new Map<number, (typeof grammar.productions)[0]>(grammar.productions.map((p) => [p.id, p]));

  for (let stateId = 0; stateId < table.actionTable.size; stateId++) {
    actionOffsets.push(actionData.length);
    const actions = table.actionTable.get(stateId)!;

    let entries: { symId: number; acts: Array<{ type: number; target?: number | undefined }> }[] = [];
    for (const [sym, acts] of actions.entries()) {
      const sortedActs = [...acts].sort((a, b) => {
        if (a.type !== b.type) return a.type - b.type;
        if (a.type === 1) {
          // ActionType.REDUCE
          const prodA = a.target !== undefined ? prodById.get(a.target) : undefined;
          const prodB = b.target !== undefined ? prodById.get(b.target) : undefined;
          const precDiff = (prodB?.dynamicPrec || 0) - (prodA?.dynamicPrec || 0);
          if (precDiff !== 0) return precDiff;
          return (b.target || 0) - (a.target || 0);
        }

        return (a.target || 0) - (b.target || 0);
      });
      entries.push({
        symId: symToInt.get(sym) ?? 0,
        acts: sortedActs,
      });
    }

    entries.sort((a, b) => a.symId - b.symId);

    // Lossless bitset-guarded pure-reduce folding: when > 1 lookaheads all perform the
    // exact same single REDUCE action, store their exact lookahead bitset in a deduplicated
    // bitmap table (`pure_reduce_la_row` / `pure_reduce_la_bits`) and emit 1 canonical entry.
    let isBitsetPureReduce = false;
    if (entries.length > 1 && entries[0]!.acts.length === 1 && entries[0]!.acts[0]!.type === 1) {
      const targetProd = entries[0]!.acts[0]!.target;
      let qualifies = true;
      for (let i = 0; i < entries.length; i++) {
        const ent = entries[i]!;
        const acts = ent.acts;
        const dispSym = ent.symId === eofSymId ? maxTerminalId + 1 : ent.symId;
        if (
          acts.length !== 1 ||
          acts[0]!.type !== 1 ||
          acts[0]!.target !== targetProd ||
          ent.symId === 0 ||
          dispSym < 0 ||
          dispSym > maxTerminalId + 1
        ) {
          qualifies = false;
          break;
        }
      }
      if (qualifies) {
        const bits = new Uint8Array(laStrideBytes);
        for (let i = 0; i < entries.length; i++) {
          const ent = entries[i]!;
          const dispSym = ent.symId === eofSymId ? maxTerminalId + 1 : ent.symId;
          bits[dispSym >> 3] = bits[dispSym >> 3]! | (1 << (dispSym & 7));
        }
        let key = "";
        for (let b = 0; b < laStrideBytes; b++) {
          const v = bits[b]!;
          if (v !== 0) key += `${b}:${v},`;
        }
        let rowIdx = pureReduceLaSeen.get(key);
        if (rowIdx === undefined) {
          if (pureReduceLaUnique.length >= 65535) {
            qualifies = false;
          } else {
            rowIdx = pureReduceLaUnique.length;
            pureReduceLaSeen.set(key, rowIdx);
            pureReduceLaUnique.push(bits);
          }
        }
        if (qualifies && rowIdx !== undefined) {
          pureReduceLaRow[stateId] = rowIdx;
          entries = [{ symId: 0, acts: [{ type: 1, target: targetProd }] }];
          isBitsetPureReduce = true;
        }
      }
    }

    const dispRow: [number, number][] = [];
    actionData.push(entries.length);
    for (const entry of entries) {
      const matchIdx = actionData.length;
      if (!isBitsetPureReduce) {
        const dispSym = entry.symId === eofSymId ? maxTerminalId + 1 : entry.symId;
        if (dispSym >= 0 && dispSym <= maxTerminalId + 1) {
          if (entry.acts.length === 1) {
            const act = entry.acts[0]!;
            const tagged = ((act.type & 0x3) << 14) | ((act.target || 0) & 0x3fff);
            dispRow.push([dispSym, tagged]);
          } else {
            const multiIdx = actionMultiOffsets.length;
            if (multiIdx >= 16383) {
              throw new Error(`Grammar '${originalGrammar.name}' exceeds 14-bit GLR conflict cell limit (16382).`);
            }
            actionMultiOffsets.push(matchIdx);
            dispRow.push([dispSym, 0xc000 | multiIdx]);
          }
        }
      }
      actionData.push(entry.symId);
      actionData.push(entry.acts.length);
      for (const act of entry.acts) {
        actionData.push(act.type);
        actionData.push(act.target || 0);
      }
    }
    actionDispRows.push(dispRow);
  }

  // Tarjan-Yao comb-compressed row-displacement builder for O(1) 2-load ACTION & GOTO tables.
  const buildRowDisplacement = (rows: Array<[number, number][]>) => {
    const numStates = rows.length;
    if (numStates >= 65535) {
      throw new Error(`Parser has ${numStates} states, exceeding 16-bit displacement sentinel limit (65534).`);
    }
    const base = new Int32Array(numStates).fill(-1);
    let cap = Math.max(256, numStates * 4);
    let check = new Int32Array(cap).fill(-1);
    let val = new Int32Array(cap).fill(-1);
    let usedLen = 0;

    const rowSyms = new Array<Int32Array | null>(numStates);
    const rowVals = new Array<Int32Array | null>(numStates);
    for (let s = 0; s < numStates; s++) {
      const row = rows[s]!;
      const len = row.length;
      if (len === 0) {
        rowSyms[s] = null;
        rowVals[s] = null;
        continue;
      }
      const syms = new Int32Array(len);
      const vals = new Int32Array(len);
      for (let k = 0; k < len; k++) {
        syms[k] = row[k]![0];
        vals[k] = row[k]![1];
      }
      rowSyms[s] = syms;
      rowVals[s] = vals;
    }

    const order = Array.from({ length: numStates }, (_, i) => i).sort((a, b) => rows[b]!.length - rows[a]!.length);
    let minFree = 0;
    for (let oi = 0; oi < order.length; oi++) {
      const stateId = order[oi]!;
      const syms = rowSyms[stateId];
      if (!syms) continue;
      const vals = rowVals[stateId]!;
      const rowLen = syms.length;
      const s0 = syms[0]!;
      let offset = minFree > s0 ? minFree - s0 : 0;
      while (true) {
        if (offset + s0 < usedLen && check[offset + s0] !== -1) {
          offset++;
          continue;
        }
        let fits = true;
        for (let k = 1; k < rowLen; k++) {
          const slot = offset + syms[k]!;
          if (slot < usedLen && check[slot] !== -1) {
            fits = false;
            break;
          }
        }
        if (fits) break;
        offset++;
      }
      base[stateId] = offset;
      let maxSlot = usedLen - 1;
      for (let k = 0; k < rowLen; k++) {
        const slot = offset + syms[k]!;
        if (slot > maxSlot) maxSlot = slot;
      }
      if (maxSlot + 1 > cap) {
        let nextCap = cap;
        while (nextCap <= maxSlot) nextCap *= 2;
        const nextCheck = new Int32Array(nextCap).fill(-1);
        nextCheck.set(check.subarray(0, usedLen));
        const nextVal = new Int32Array(nextCap).fill(-1);
        nextVal.set(val.subarray(0, usedLen));
        check = nextCheck;
        val = nextVal;
        cap = nextCap;
      }
      if (maxSlot + 1 > usedLen) {
        usedLen = maxSlot + 1;
      }
      for (let k = 0; k < rowLen; k++) {
        const slot = offset + syms[k]!;
        check[slot] = stateId;
        val[slot] = vals[k]!;
      }
      while (minFree < usedLen && check[minFree] !== -1) minFree++;
    }
    return {
      base,
      check: check.subarray(0, usedLen),
      val: val.subarray(0, usedLen),
    };
  };

  // Emit static binary WASM data segments (`memory.data<i32>`) for normal-sized tables
  // (zero startup allocation/decoding), falling back to 15-bit-per-UTF16-char packed
  // strings for very large tables (> 16,384 words) to keep `asc` parse times fast and
  // avoid 4x UTF-16 hex bloat.
  const MAX_STATIC_DATA_WORDS = 16384;

  const encodePacked15 = (bytes: Uint8Array): string => {
    const chunks: string[] = [];
    let acc = 0;
    let bits = 0;
    for (let i = 0; i < bytes.length; i++) {
      acc |= bytes[i]! << bits;
      bits += 8;
      if (bits >= 15) {
        chunks.push(String.fromCharCode(0x4e00 + (acc & 0x7fff)));
        acc >>>= 15;
        bits -= 15;
      }
    }
    if (bits > 0) {
      chunks.push(String.fromCharCode(0x4e00 + (acc & 0x7fff)));
    }
    return chunks.join("");
  };

  const patchStaticTables = Boolean(options?.patchStaticTables);
  const patchedChunks: Uint8Array[] = [];
  let totalPatchedBytes = 0;

  const appendPatchedTable = (numElements: number, rawPayload: Uint8Array, name: string): string => {
    const alignedLen = (4 + rawPayload.length + 3) & ~3;
    const chunk = new Uint8Array(alignedLen);
    const dv = new DataView(chunk.buffer);
    dv.setInt32(0, numElements | 0, true);
    chunk.set(rawPayload, 4);
    const offset = totalPatchedBytes;
    totalPatchedBytes += alignedLen;
    patchedChunks.push(chunk);
    return `export const ${name}: usize = __parse_tables_base + ${offset + 4};\n`;
  };

  const generateStaticArray = (arr: ArrayLike<number>, name: string) => {
    if (collectedTables) {
      const copy = new Int32Array(arr.length);
      for (let i = 0; i < arr.length; i++) {
        const item = arr[i];
        copy[i] = (item === undefined ? 1 : item) | 0;
      }
      collectedTables.set(name, { width: 4, data: copy });
      if (tablesOnly) return "";
    }
    if (arr.length === 0) return `export const ${name}: usize = memory.data<i32>([0, 0]) + 4;\n`;
    if (arr.length <= MAX_STATIC_DATA_WORDS) {
      const words: number[] = [arr.length];
      for (let i = 0; i < arr.length; i++) {
        const item = arr[i];
        words.push((item === undefined ? 1 : item) | 0);
      }
      return `export const ${name}: usize = memory.data<i32>([${words.join(",")}]) + 4;\n`;
    }
    const bytes = new Uint8Array(arr.length * 4);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      view.setInt32(i * 4, item === undefined ? 1 : item | 0, true);
    }
    if (patchStaticTables) {
      return appendPatchedTable(arr.length, bytes, name);
    }
    return `export const ${name}: usize = decodePackedIntArray("${encodePacked15(bytes)}", ${arr.length});\n`;
  };

  const generateStaticU16Array = (arr: ArrayLike<number>, name: string) => {
    if (collectedTables) {
      const copy = new Uint16Array(arr.length);
      for (let i = 0; i < arr.length; i++) {
        copy[i] = arr[i] === undefined ? 0 : arr[i]! & 0xffff;
      }
      collectedTables.set(name, { width: 2, data: copy });
      if (tablesOnly) return "";
    }
    if (arr.length === 0) return `export const ${name}: usize = memory.data<i32>([0, 0]) + 4;\n`;
    const wordCount = (arr.length + 1) >>> 1;
    if (wordCount <= MAX_STATIC_DATA_WORDS) {
      const words: number[] = [arr.length];
      for (let i = 0; i < arr.length; i += 2) {
        const lo = arr[i] === undefined ? 0 : arr[i]! & 0xffff;
        const hi = i + 1 < arr.length && arr[i + 1] !== undefined ? arr[i + 1]! & 0xffff : 0;
        words.push(lo | (hi << 16) | 0);
      }
      return `export const ${name}: usize = memory.data<i32>([${words.join(",")}]) + 4;\n`;
    }
    const bytes = new Uint8Array(arr.length * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < arr.length; i++) {
      view.setUint16(i * 2, arr[i] === undefined ? 0 : arr[i]! & 0xffff, true);
    }
    if (patchStaticTables) {
      return appendPatchedTable(arr.length, bytes, name);
    }
    return `export const ${name}: usize = decodePackedU16Array("${encodePacked15(bytes)}", ${arr.length});\n`;
  };

  const generateStaticByteArray = (arr: ArrayLike<number>, name: string) => {
    if (collectedTables) {
      const copy = new Uint8Array(arr.length);
      for (let i = 0; i < arr.length; i++) {
        copy[i] = arr[i] === undefined ? 0 : arr[i]! & 0xff;
      }
      collectedTables.set(name, { width: 1, data: copy });
      if (tablesOnly) return "";
    }
    if (arr.length === 0) return `export const ${name}: usize = memory.data<i32>([0, 0]) + 4;\n`;
    const wordCount = (arr.length + 3) >>> 2;
    if (wordCount <= MAX_STATIC_DATA_WORDS) {
      const words: number[] = [arr.length];
      for (let i = 0; i < arr.length; i += 4) {
        const b0 = arr[i] === undefined ? 0 : arr[i]! & 0xff;
        const b1 = i + 1 < arr.length && arr[i + 1] !== undefined ? arr[i + 1]! & 0xff : 0;
        const b2 = i + 2 < arr.length && arr[i + 2] !== undefined ? arr[i + 2]! & 0xff : 0;
        const b3 = i + 3 < arr.length && arr[i + 3] !== undefined ? arr[i + 3]! & 0xff : 0;
        words.push(b0 | (b1 << 8) | (b2 << 16) | (b3 << 24) | 0);
      }
      return `export const ${name}: usize = memory.data<i32>([${words.join(",")}]) + 4;\n`;
    }
    const bytes = new Uint8Array(arr.length);
    for (let i = 0; i < arr.length; i++) {
      bytes[i] = arr[i] === undefined ? 0 : arr[i]! & 0xff;
    }
    if (patchStaticTables) {
      return appendPatchedTable(arr.length, bytes, name);
    }
    return `export const ${name}: usize = decodePackedByteArray("${encodePacked15(bytes)}", ${arr.length});\n`;
  };

  const toU16WithSentinel = (arr: Int32Array): Uint16Array => {
    const out = new Uint16Array(arr.length);
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i]!;
      out[i] = v < 0 ? 0xffff : v & 0xffff;
    }
    return out;
  };

  for (let i = 0; i < actionData.length; i++) {
    const v = actionData[i]!;
    if (v < 0 || v > 65535) {
      throw new Error(`action_data[${i}]=${v} exceeds 16-bit unsigned table range.`);
    }
  }
  code += generateStaticArray(actionOffsets, "action_offsets");
  code += generateStaticU16Array(actionData, "action_data");
  code += generateStaticArray([], "action_entry_offsets");
  code += generateStaticArray([], "action_entry_data");
  const actionDisp = buildRowDisplacement(actionDispRows);
  code += generateStaticArray(actionDisp.base, "action_disp_base");
  code += generateStaticU16Array(toU16WithSentinel(actionDisp.check), "action_disp_check");
  code += generateStaticU16Array(toU16WithSentinel(actionDisp.val), "action_disp_val");
  code += generateStaticArray(actionMultiOffsets, "action_multi_offsets");
  const pureReduceLaBits = new Uint8Array(pureReduceLaUnique.length * laStrideBytes);
  for (let i = 0; i < pureReduceLaUnique.length; i++) {
    pureReduceLaBits.set(pureReduceLaUnique[i]!, i * laStrideBytes);
  }
  code += generateStaticU16Array(pureReduceLaRow, "pure_reduce_la_row");
  code += generateStaticByteArray(pureReduceLaBits, "pure_reduce_la_bits");

  // Section 3: Flatten GLR GOTO Table (row-displaced O(1) lookup via `goto_disp_*`; legacy arrays left empty)
  const gotoDispRows: Array<[number, number][]> = [];

  for (let stateId = 0; stateId < table.gotoTable.size; stateId++) {
    const gotos = table.gotoTable.get(stateId)!;
    const gRow: [number, number][] = [];
    const sortedSyms: Array<[number, number]> = [];
    for (const [sym, target] of gotos.entries()) {
      const symId = symToInt.get(sym)!;
      if (symId >= 0 && symId <= maxSymbolId) {
        sortedSyms.push([symId, target]);
      }
    }
    sortedSyms.sort((a, b) => a[0] - b[0]);
    for (const pair of sortedSyms) {
      gRow.push(pair);
    }
    gotoDispRows.push(gRow);
  }

  code += generateStaticArray([], "goto_offsets");
  code += generateStaticArray([], "goto_data");
  const gotoDisp = buildRowDisplacement(gotoDispRows);
  code += generateStaticArray(gotoDisp.base, "goto_disp_base");
  code += generateStaticU16Array(toU16WithSentinel(gotoDisp.check), "goto_disp_check");
  code += generateStaticU16Array(toU16WithSentinel(gotoDisp.val), "goto_disp_val");

  // Section 4: Error Recovery Cost & Reachability Tables
  const mrd = table.automaton.computeMRD().map((v) => Math.min(255, v));
  code += generateStaticByteArray(mrd, "mrd_data");

  const defaultBracketsForCosts: [string, string][] = [
    ["{", "}"],
    ["[", "]"],
    ["(", ")"],
  ];
  const declaredBracketsForCosts: [string, string][] =
    originalGrammar.brackets && originalGrammar.brackets.length > 0
      ? originalGrammar.brackets
      : defaultBracketsForCosts;
  const closeBracketSet = new Set<string>(declaredBracketsForCosts.map(([, close]) => close));
  const recoveryDelimSet = new Set<string>(originalGrammar.recovery?.delimiters ?? []);

  const tokenInsertCosts: number[] = new Array(maxTerminalId + 1).fill(50);
  tokenInsertCosts[0] = 255; // ERROR token (0) forbidden from insertion

  for (const term of grammar.terminals) {
    const symId = symToInt.get(term);
    if (symId === undefined || symId > maxTerminalId) continue;
    const cleanSym = term.replace(/^"|"$/g, "");

    if (cleanSym === ";" || cleanSym === "," || cleanSym === ":") {
      tokenInsertCosts[symId] = 1; // Low cost strictly for structural punctuation and list separators ; , :
    } else if (closeBracketSet.has(cleanSym)) {
      tokenInsertCosts[symId] = 2; // Low cost for closing delimiters ), ], } to localize unclosed scopes
    } else if (recoveryDelimSet.has(cleanSym) || recoveryDelimSet.has(term)) {
      tokenInsertCosts[symId] = 3; // Declared recovery delimiters (e.g., end, then, done)
    } else {
      tokenInsertCosts[symId] = 50; // Restricted insertion cost (50) for operators, keywords, types, and data terminals
    }
  }
  code += generateStaticByteArray(tokenInsertCosts, "token_insert_costs");

  const typeIsStructural: number[] = new Array(maxSymbolId + 1).fill(0);
  if (originalGrammar.recovery?.structuralRules) {
    for (const ruleName of originalGrammar.recovery.structuralRules) {
      const symId = symToInt.get(ruleName);
      if (symId !== undefined && symId <= maxSymbolId) {
        typeIsStructural[symId] = 1;
      }
    }
  }
  code += generateStaticByteArray(typeIsStructural, "type_is_structural");

  const tokenIsWord = new Array(maxSymbolId + 1).fill(0);
  for (const [sym, symId] of symToInt.entries()) {
    if (sym.startsWith('"')) {
      const cleanOp = sym.slice(1, -1);
      if (/^[a-zA-Z_]/.test(cleanOp)) {
        tokenIsWord[symId] = 1;
      }
    } else if (sym.startsWith("/")) {
      if (sym.includes("a-z") || sym.includes("A-Z") || sym.includes("_") || sym.includes("\\w")) {
        tokenIsWord[symId] = 1;
      }
    }
  }
  code += generateStaticByteArray(tokenIsWord, "token_is_word");

  // Precompute Minimal Yield Terminal Sequences (needed to weight GOTO transitions in reachability_matrix)
  const minYieldMap = new Map<string, number[]>();
  for (const term of grammar.terminals) {
    const id = symToInt.get(term);
    if (id !== undefined) {
      minYieldMap.set(term, [id]);
    }
  }

  let yieldChanged = true;
  while (yieldChanged) {
    yieldChanged = false;
    for (const p of grammar.productions) {
      const lhs = p.left;
      let valid = true;
      const sequence: number[] = [];

      for (const sym of p.right) {
        const symYield = minYieldMap.get(sym);
        if (!symYield) {
          valid = false;
          break;
        }
        sequence.push(...symYield);
      }

      if (valid) {
        const existing = minYieldMap.get(lhs);
        if (!existing || sequence.length < existing.length) {
          minYieldMap.set(lhs, sequence);
          yieldChanged = true;
        }
      }
    }
  }

  // Initialize the `[stateId, terminalId]` reachability distance matrix to `254` (infinity),
  // seeding all direct `SHIFT` transitions in `stateId` with distance `0`.
  const MAX_REACHABILITY_DEPTH = Math.min(64, table.actionTable.size);
  const reachabilityMatrix = new Uint8Array(table.actionTable.size * (maxTerminalId + 1));
  reachabilityMatrix.fill(254);

  for (let stateId = 0; stateId < table.actionTable.size; stateId++) {
    const actions = table.actionTable.get(stateId);
    if (actions) {
      for (const [sym, acts] of actions.entries()) {
        if (acts.some((a) => a.type === 0)) {
          // 0 is SHIFT
          const symId = symToInt.get(sym);
          if (symId !== undefined && symId <= maxTerminalId) {
            reachabilityMatrix[stateId * (maxTerminalId + 1) + symId] = 0;
          }
        }
      }
    }
  }

  console.log(
    "Building Unbounded Reachability Matrix for",
    table.actionTable.size,
    "states and",
    maxTerminalId,
    "terminals",
  );

  // Build integer-keyed reverse transition index (targetState * symStride + symId -> predecessor states)
  const extraSymIds = new Map<string, number>();
  let nextExtraSymId = maxSymbolId + 1;
  const getSymNumericId = (sym: string): number => {
    const id = symToInt.get(sym);
    if (id !== undefined) return id;
    let extra = extraSymIds.get(sym);
    if (extra === undefined) {
      extra = nextExtraSymId++;
      extraSymIds.set(sym, extra);
    }
    return extra;
  };
  const symStride = maxSymbolId + table.grammar.terminals.size + table.grammar.nonTerminals.size + 16;
  const reverseTransitions = new Map<number, number[]>();
  const reverseTransitionSets = new Map<number, Set<number>>();
  const addReverseTrans = (targetState: number, sym: string, fromState: number) => {
    const key = targetState * symStride + getSymNumericId(sym);
    let set = reverseTransitionSets.get(key);
    if (!set) {
      set = new Set<number>();
      reverseTransitionSets.set(key, set);
      reverseTransitions.set(key, []);
    }
    if (!set.has(fromState)) {
      set.add(fromState);
      reverseTransitions.get(key)!.push(fromState);
    }
  };
  for (let s = 0; s < table.actionTable.size; s++) {
    const actions = table.actionTable.get(s);
    if (actions) {
      for (const [sym, acts] of actions.entries()) {
        for (let a = 0; a < acts.length; a++) {
          const act = acts[a]!;
          if (act.type === 0 && act.target !== undefined) {
            addReverseTrans(act.target, sym, s);
          }
        }
      }
    }
    const gotos = table.gotoTable.get(s);
    if (gotos) {
      for (const [sym, target] of gotos.entries()) {
        addReverseTrans(target, sym, s);
      }
    }
  }

  const numStates = table.actionTable.size;
  const numProds = table.grammar.productions.length;
  const prodLeftIds = new Int32Array(numProds);
  const prodRhsSymIds: Int32Array[] = new Array(numProds);
  for (let pIdx = 0; pIdx < numProds; pIdx++) {
    const prod = table.grammar.productions[pIdx]!;
    prodLeftIds[pIdx] = getSymNumericId(prod.left);
    const rhs = new Int32Array(prod.right.length);
    for (let r = 0; r < prod.right.length; r++) {
      rhs[r] = getSymNumericId(prod.right[r]!);
    }
    prodRhsSymIds[pIdx] = rhs;
  }

  // Helper that walks backward through `reverseTransitions` for each symbol on the RHS of `prodIdx`
  // from `stateId` to find all valid source states, then resolves their post-reduction `GOTO(sourceState, prod.left)` targets.
  const reduceGotoTargets = new Map<number, Int32Array>();
  const getReduceTargets = (stateId: number, prodIdx: number): Int32Array => {
    const cacheKey = stateId * numProds + prodIdx;
    const cached = reduceGotoTargets.get(cacheKey);
    if (cached) return cached;
    const prod = table.grammar.productions[prodIdx]!;
    const rhsIds = prodRhsSymIds[prodIdx]!;
    let currStates: number[] = [stateId];
    // Walk RHS symbols in reverse order to simulate popping `prod.right.length` states off the LR automaton stack.
    for (let i = rhsIds.length - 1; i >= 0; i--) {
      const rhsSymId = rhsIds[i]!;
      const prevSet = new Set<number>();
      const prevStates: number[] = [];
      for (let c = 0; c < currStates.length; c++) {
        const preds = reverseTransitions.get(currStates[c]! * symStride + rhsSymId);
        if (preds) {
          for (let p = 0; p < preds.length; p++) {
            const pred = preds[p]!;
            if (!prevSet.has(pred)) {
              prevSet.add(pred);
              prevStates.push(pred);
            }
          }
        }
      }
      currStates = prevStates;
      if (currStates.length === 0) break;
    }
    // From each reachable stack bottom state, follow the non-terminal GOTO transition for `prod.left`.
    const targetSet = new Set<number>();
    const targetArr: number[] = [];
    for (let c = 0; c < currStates.length; c++) {
      const nextState = table.gotoTable.get(currStates[c]!)?.get(prod.left);
      if (nextState !== undefined && !targetSet.has(nextState)) {
        targetSet.add(nextState);
        targetArr.push(nextState);
      }
    }
    const targets = new Int32Array(targetArr);
    reduceGotoTargets.set(cacheKey, targets);
    return targets;
  };

  // Precompute deduplicated flat TypedArray transitions per state for fast Bellman-Ford propagation
  const stride = maxTerminalId + 1;
  const stateShiftOffsets = new Array<Int32Array>(numStates);
  const stateShiftCosts = new Array<Int32Array>(numStates);
  const stateDefReduceOffsets = new Array<Int32Array>(numStates);
  const stateNonDefReduceOffsets = new Array<Int32Array>(numStates);
  const stateExactReduceOffsets = new Array<Int32Array>(numStates);
  const stateExactReduceSyms = new Array<Int32Array>(numStates);

  for (let stateId = 0; stateId < numStates; stateId++) {
    const actions = table.actionTable.get(stateId);
    const gotos = table.gotoTable.get(stateId);

    // Shifts & Gotos: deduplicate nextState, keeping min cost (1 for shift, >=1 for goto)
    const edgeMinCost = new Map<number, number>();
    if (actions) {
      for (const [, acts] of actions.entries()) {
        for (let a = 0; a < acts.length; a++) {
          const act = acts[a]!;
          if (act.type === 0 && act.target !== undefined) {
            edgeMinCost.set(act.target, 1);
          }
        }
      }
    }
    if (gotos) {
      for (const [sym, nextState] of gotos.entries()) {
        const yieldLen = minYieldMap.get(sym)?.length ?? 1;
        const cost = yieldLen > 1 ? yieldLen : 1;
        const existing = edgeMinCost.get(nextState);
        if (existing === undefined || cost < existing) {
          edgeMinCost.set(nextState, cost);
        }
      }
    }
    const sOffs = new Int32Array(edgeMinCost.size);
    const sCosts = new Int32Array(edgeMinCost.size);
    let si = 0;
    for (const [nextState, cost] of edgeMinCost.entries()) {
      sOffs[si] = nextState * stride;
      sCosts[si] = cost;
      si++;
    }
    stateShiftOffsets[stateId] = sOffs;
    stateShiftCosts[stateId] = sCosts;

    // Reduces: deduplicate into default targets, non-default targets, and exact (nextState, symId) pairs
    const defTargets = new Set<number>();
    const nonDefTargets = new Set<number>();
    const exactPairs = new Map<number, number[]>();
    const exactSeen = new Set<number>();

    if (actions) {
      for (const [sym, acts] of actions.entries()) {
        const isDef = sym === "$default";
        const symId = isDef ? 0 : (symToInt.get(sym) ?? -1);
        for (let a = 0; a < acts.length; a++) {
          const act = acts[a]!;
          if (act.type === 1 && act.target !== undefined) {
            const targets = getReduceTargets(stateId, act.target);
            for (let j = 0; j < targets.length; j++) {
              const target = targets[j]!;
              if (isDef) {
                defTargets.add(target);
              } else {
                nonDefTargets.add(target);
                if (symId >= 1 && symId <= maxTerminalId) {
                  const pairKey = target * stride + symId;
                  if (!exactSeen.has(pairKey)) {
                    exactSeen.add(pairKey);
                    let list = exactPairs.get(target);
                    if (!list) {
                      list = [];
                      exactPairs.set(target, list);
                    }
                    list.push(symId);
                  }
                }
              }
            }
          }
        }
      }
    }

    const defOffs = new Int32Array(defTargets.size);
    let di = 0;
    for (const target of defTargets) {
      defOffs[di++] = target * stride;
    }
    stateDefReduceOffsets[stateId] = defOffs;

    const nonDefList: number[] = [];
    for (const target of nonDefTargets) {
      if (!defTargets.has(target)) nonDefList.push(target * stride);
    }
    stateNonDefReduceOffsets[stateId] = new Int32Array(nonDefList);

    const exactOffList: number[] = [];
    const exactSymList: number[] = [];
    for (const [target, syms] of exactPairs.entries()) {
      if (defTargets.has(target)) continue;
      const targetOff = target * stride;
      for (let k = 0; k < syms.length; k++) {
        exactOffList.push(targetOff);
        exactSymList.push(syms[k]!);
      }
    }
    stateExactReduceOffsets[stateId] = new Int32Array(exactOffList);
    stateExactReduceSyms[stateId] = new Int32Array(exactSymList);
  }

  // Alternating forward-backward Gauss-Seidel Bellman-Ford reachability relaxation:
  // Updates propagate in-place across the automaton graph in alternating sweeps,
  // converging in a fraction of iterations compared to Jacobi relaxation.
  for (let iter = 0; iter < MAX_REACHABILITY_DEPTH; iter++) {
    let matrixChanged = false;
    const forward = iter % 2 === 0;
    const startState = forward ? 0 : numStates - 1;
    const endState = forward ? numStates : -1;
    const step = forward ? 1 : -1;

    for (let stateId = startState; stateId !== endState; stateId += step) {
      const stateOffset = stateId * stride;

      // Relax across SHIFT and non-terminal GOTO edges
      const sOffs = stateShiftOffsets[stateId]!;
      const sCosts = stateShiftCosts[stateId]!;
      for (let i = 0; i < sOffs.length; i++) {
        const nextOffset = sOffs[i]!;
        const cost = sCosts[i]!;
        for (let t = 1; t <= maxTerminalId; t++) {
          const baseCost = reachabilityMatrix[nextOffset + t]!;
          if (baseCost >= 254) continue;
          const altCost = cost + baseCost;
          if (altCost < reachabilityMatrix[stateOffset + t]!) {
            reachabilityMatrix[stateOffset + t] = altCost;
            matrixChanged = true;
          }
        }
      }

      // Relax across deduplicated $default REDUCE transitions (exact cost)
      const defOffs = stateDefReduceOffsets[stateId]!;
      for (let i = 0; i < defOffs.length; i++) {
        const nextOffset = defOffs[i]!;
        for (let t = 1; t <= maxTerminalId; t++) {
          const baseCost = reachabilityMatrix[nextOffset + t]!;
          if (baseCost < reachabilityMatrix[stateOffset + t]!) {
            reachabilityMatrix[stateOffset + t] = baseCost;
            matrixChanged = true;
          }
        }
      }

      // Relax across deduplicated non-$default REDUCE transitions (min cost >= 1)
      const nonDefOffs = stateNonDefReduceOffsets[stateId]!;
      for (let i = 0; i < nonDefOffs.length; i++) {
        const nextOffset = nonDefOffs[i]!;
        for (let t = 1; t <= maxTerminalId; t++) {
          const baseCost = reachabilityMatrix[nextOffset + t]!;
          if (baseCost >= 254) continue;
          const altCost = baseCost === 0 ? 1 : baseCost;
          if (altCost < reachabilityMatrix[stateOffset + t]!) {
            reachabilityMatrix[stateOffset + t] = altCost;
            matrixChanged = true;
          }
        }
      }

      // Relax exact lookahead symbols where target is at distance 0
      const exactOffs = stateExactReduceOffsets[stateId]!;
      const exactSyms = stateExactReduceSyms[stateId]!;
      for (let i = 0; i < exactOffs.length; i++) {
        const symId = exactSyms[i]!;
        if (reachabilityMatrix[exactOffs[i]! + symId] === 0 && reachabilityMatrix[stateOffset + symId]! > 0) {
          reachabilityMatrix[stateOffset + symId] = 0;
          matrixChanged = true;
        }
      }
    }

    if (!matrixChanged) break;
  }
  // Build Cost-Aware Precomputed 1-Token Repair Table & Non-Terminal Placeholder Table
  const precomputedRepairs = new Uint16Array(table.actionTable.size * (maxTerminalId + 1));
  const precomputedNtRepairs = new Uint16Array(table.actionTable.size * (maxTerminalId + 1));
  for (let stateId = 0; stateId < table.actionTable.size; stateId++) {
    const actions = table.actionTable.get(stateId);
    const validShiftSyms: { symId: number; targetState: number; insCost: number }[] = [];
    if (actions) {
      for (const [sym, acts] of actions.entries()) {
        const symId = symToInt.get(sym);
        if (symId !== undefined && symId <= maxTerminalId) {
          const insCost = tokenInsertCosts[symId] ?? 50;
          for (const act of acts) {
            if (act.type === 0 && act.target !== undefined) {
              validShiftSyms.push({ symId, targetState: act.target, insCost });
            }
          }
        }
      }
    }

    const gotos = table.gotoTable.get(stateId);
    const validGotoNts: { symId: number; targetState: number; ntScore: number }[] = [];
    if (gotos) {
      for (const [ntSym, nextState] of gotos.entries()) {
        const symId = symToInt.get(ntSym);
        if (symId === undefined || symId <= 0 || symId > maxSymbolId) continue;
        // Prefer named non-terminals over synthetic `_`-prefixed helpers, and smaller minimal yield
        const yieldLen = minYieldMap.get(ntSym)?.length ?? 50;
        const ntScore = (ntSym.startsWith("_") ? 1000 : 0) + yieldLen;
        validGotoNts.push({ symId, targetState: nextState, ntScore });
      }
    }

    const rowOffset = stateId * (maxTerminalId + 1);
    for (let unexpectedTok = 1; unexpectedTok <= maxTerminalId; unexpectedTok++) {
      let bestRepairTok = 0;
      let minScore = 254 * 100 + 255;

      for (const { symId, targetState, insCost } of validShiftSyms) {
        const dist = reachabilityMatrix[targetState * (maxTerminalId + 1) + unexpectedTok]!;
        if (dist >= 254) continue;
        const score = dist * 100 + insCost;
        if (score < minScore || (score === minScore && (bestRepairTok === 0 || symId < bestRepairTok))) {
          minScore = score;
          bestRepairTok = symId;
        }
      }
      precomputedRepairs[rowOffset + unexpectedTok] = bestRepairTok;

      let bestNtSym = 0;
      let minNtScore = 1000000;
      for (const { symId, targetState, ntScore } of validGotoNts) {
        // Strictly require distance-0 acceptance of unexpectedTok from GOTO(stateId, NT)
        if (reachabilityMatrix[targetState * (maxTerminalId + 1) + unexpectedTok] === 0) {
          if (ntScore < minNtScore || (ntScore === minNtScore && (bestNtSym === 0 || symId < bestNtSym))) {
            minNtScore = ntScore;
            bestNtSym = symId;
          }
        }
      }
      precomputedNtRepairs[rowOffset + unexpectedTok] = bestNtSym;
    }
  }
  // At runtime in WASM, only distance-0 reachability (`isReachableZeroDist`) is queried.
  // Bit-pack `reachabilityMatrix` (1 bit per `(state, tok)` pair: 1 if distance === 0, 0 otherwise)
  // to shrink the static table by 8x while preserving natural 0-default semantics for out-of-bounds indices.
  const reachabilityBitset = new Uint8Array((reachabilityMatrix.length + 7) >> 3);
  for (let i = 0; i < reachabilityMatrix.length; i++) {
    if (reachabilityMatrix[i] === 0) {
      reachabilityBitset[i >> 3] = reachabilityBitset[i >> 3]! | (1 << (i & 7));
    }
  }
  // Deduplicate identical rows in `precomputedRepairs` and `precomputedNtRepairs` so sparse/repeated states share a single row.
  const deduplicateU16Rows = (
    flat: Uint16Array,
    numRows: number,
    stride: number,
  ): { rowIndex: Uint16Array; uniqueData: Uint16Array } => {
    if (numRows >= 65535) {
      throw new Error(`Parser has ${numRows} rows, exceeding 16-bit row index limit.`);
    }
    const rowIndex = new Uint16Array(numRows);
    const seen = new Map<string, number>();
    const uniqueRows: Uint16Array[] = [];
    for (let r = 0; r < numRows; r++) {
      const off = r * stride;
      let key = "";
      for (let j = 0; j < stride; j++) {
        const v = flat[off + j]!;
        if (v !== 0) {
          key += `${j}:${v},`;
        }
      }
      let idx = seen.get(key);
      if (idx === undefined) {
        idx = uniqueRows.length;
        seen.set(key, idx);
        uniqueRows.push(flat.subarray(off, off + stride));
      }
      rowIndex[r] = idx;
    }
    const uniqueData = new Uint16Array(uniqueRows.length * stride);
    for (let i = 0; i < uniqueRows.length; i++) {
      uniqueData.set(uniqueRows[i]!, i * stride);
    }
    return { rowIndex, uniqueData };
  };

  const repairStride = maxTerminalId + 1;
  const repDedup = deduplicateU16Rows(precomputedRepairs, table.actionTable.size, repairStride);
  const ntRepDedup = deduplicateU16Rows(precomputedNtRepairs, table.actionTable.size, repairStride);

  code += generateStaticByteArray(reachabilityBitset, "reachability_matrix");
  code += generateStaticU16Array(repDedup.rowIndex, "precomputed_repairs_row");
  code += generateStaticU16Array(repDedup.uniqueData, "precomputed_repairs");
  code += generateStaticU16Array(ntRepDedup.rowIndex, "precomputed_nt_repairs_row");
  code += generateStaticU16Array(ntRepDedup.uniqueData, "precomputed_nt_repairs");

  // Literal terminal strings for keyword/symbol similarity matching
  const tokenStringOffsets: number[] = new Array(maxSymbolId + 1).fill(-1);
  const tokenStringBytes: number[] = [];
  for (const [sym, symId] of symToInt.entries()) {
    if (sym.startsWith('"') && sym.endsWith('"') && sym.length > 2) {
      const literal = sym.slice(1, -1);
      const cps = toCodePoints(literal);
      tokenStringOffsets[symId] = tokenStringBytes.length;
      tokenStringBytes.push(cps.length);
      for (const cp of cps) {
        tokenStringBytes.push(cp);
      }
    }
  }
  code += generateStaticArray(tokenStringOffsets, "token_string_offsets");
  code += generateStaticArray(tokenStringBytes, "token_string_bytes");

  // 1. Identify list separators
  const listSeparators = new Set<string>();
  for (const p of grammar.productions) {
    if (p.isList && p.right.length >= 2 && p.right[0] === p.left) {
      const potentialSeparator = p.right[1]!;
      if (grammar.terminals.has(potentialSeparator)) {
        listSeparators.add(potentialSeparator);
      }
    }
  }

  // 2. Generate tokenDeleteCosts
  const eofId = symToInt.get("EOF");
  const maxAllocId = Math.max(maxSymbolId, eofId ?? 0);
  const tokenDeleteCosts: number[] = new Array(maxAllocId + 1).fill(10);
  for (const [sym, id] of symToInt.entries()) {
    let cost = 10;
    if (listSeparators.has(sym)) {
      cost = 200;
    }
    if (syncTokens.includes(sym.replace(/^"|"$/g, "")) || syncTokens.includes(sym)) {
      cost = 1000;
    }
    tokenDeleteCosts[id] = cost;
  }

  if (eofId !== undefined) {
    tokenDeleteCosts[eofId] = 5000;
  }

  code += generateStaticU16Array(tokenDeleteCosts, "token_delete_costs");

  // Section 5: Production Metadata & Aliasing Tables
  const prodLengths: number[] = [];
  const prodRightOffsets: number[] = [];
  const prodRightSymbols: number[] = [];
  const prodLhs: number[] = [];
  const prodIsInvisible: number[] = [];
  const prodIsList: number[] = [];
  const prodDynamicPrec: number[] = [];
  const prodAliases: number[] = [];
  const aliasData: number[] = [];

  const sortedProds = [...grammar.productions].sort((a, b) => a.id - b.id);
  for (const p of sortedProds) {
    prodRightOffsets.push(prodRightSymbols.length);
    for (const sym of p.right) {
      prodRightSymbols.push(symToInt.get(sym) || 0);
    }
    prodLengths.push(p.right.length);
    const lhs = symToInt.get(p.left);
    if (lhs === undefined) {
      console.log("prod_lhs is undefined for:", p.left);
    }
    prodLhs.push(lhs || 0);
    prodIsInvisible.push(p.isInvisible ? 1 : 0);
    prodIsList.push(p.isList ? 1 : 0);
    prodDynamicPrec.push(p.dynamicPrec || 0);

    if (p.aliases && p.aliases.length > 0) {
      prodAliases.push(aliasData.length);
      aliasData.push(p.aliases.length);
      for (const a of p.aliases) {
        aliasData.push(a.index);
        aliasData.push(symToInt.get(a.target) || 0);
      }
    } else {
      prodAliases.push(-1);
    }
  }

  // Section 6: Named Field Projection Tables (`type_fields` & `type_field_data`)
  const maxSymId = Math.max(0, ...Array.from(symToInt.values()));
  const typeFields: number[] = new Array(maxSymId + 1).fill(-1);
  const typeFieldData: number[] = [];

  let maxSyntheticDepth = 0;

  // Pre-index productions by left symbol for O(1) rule lookup
  const prodsByLeft = new Map<string, typeof grammar.productions>();
  for (const p of grammar.productions) {
    let list = prodsByLeft.get(p.left);
    if (!list) {
      list = [];
      prodsByLeft.set(p.left, list);
    }
    list.push(p);
  }

  const memoFields = new Map<string, Map<number, { index: number; expectedType: number }[]>>();
  const activeInStack = new Set<string>();

  /**
   * Computes the mapping from `fieldId` to candidate `(childIndex, expectedType)` pairs for
   * all productions of `symName`.
   *
   * Direct fields on `p` record their physical RHS index `f.index` (`0 <= f.index < 0x8000`).
   * When a production's RHS contains a synthetic/auxiliary rule (`childSym.startsWith("_")`,
   * generated by `.optional()`, `.repeat()`, or `.choice()` combinators), `getFieldsForSymbol`
   * recursively collects fields declared inside `childSym` and records the parent's RHS slot `i`
   * with the `0x8000` indirect-hop bitflag (`idx = i | 0x8000`).
   *
   * At runtime in WASM, `FieldCursor._advance` checks `(entryIndex & 0x8000) !== 0`:
   * - If clear (`0`), the child at `entryIndex` is the target field node itself.
   * - If set (`0x8000`), `FieldCursor._advance` strips the flag (`entryIndex & 0x7FFF`),
   *   pushes the synthetic intermediate child node onto its traversal stack, and continues
   *   searching `type_fields[childType]` for `fieldId` until it reaches the concrete leaf field.
   */
  function getFieldsForSymbol(symName: string, depth = 0): Map<number, { index: number; expectedType: number }[]> {
    if (depth > maxSyntheticDepth) {
      maxSyntheticDepth = depth;
    }
    const cached = memoFields.get(symName);
    if (cached) return cached;
    if (activeInStack.has(symName)) return new Map();
    activeInStack.add(symName);

    const map = new Map<number, { index: number; expectedType: number }[]>();
    const prods = prodsByLeft.get(symName);
    if (prods) {
      for (const p of prods) {
        // 1. Direct fields attached to this production rule.
        if (p.fields) {
          for (const f of p.fields) {
            let list = map.get(f.fieldId);
            if (!list) {
              list = [];
              map.set(f.fieldId, list);
            }
            const alias = p.aliases?.find((a) => a.index === f.index);
            const childSym = alias ? alias.target : p.right[f.index];
            const expectedType = (childSym && symToInt.get(childSym)) || 0;
            if (!list.some((e) => e.index === f.index && e.expectedType === expectedType)) {
              list.push({ index: f.index, expectedType });
            }
          }
        }
        // 2. Indirect fields nested inside synthetic (`_`-prefixed) or inline child non-terminals:
        // tag the child index with `0x8000` so `FieldCursor._advance` descends into child `i`.
        for (let i = 0; i < p.right.length; i++) {
          const childSym = p.right[i];
          if (
            childSym &&
            (childSym.startsWith("_") || (grammar.inlineRules && grammar.inlineRules.includes(childSym)))
          ) {
            const childFields = getFieldsForSymbol(childSym, depth + 1);
            const expectedType = symToInt.get(childSym) || 0;
            for (const fieldId of childFields.keys()) {
              let list = map.get(fieldId);
              if (!list) {
                list = [];
                map.set(fieldId, list);
              }
              const idx = i | 0x8000;
              if (!list.some((existing) => existing.index === idx && existing.expectedType === expectedType)) {
                list.push({ index: idx, expectedType });
              }
            }
          }
        }
      }
    }
    activeInStack.delete(symName);
    memoFields.set(symName, map);
    return map;
  }

  // Flatten each symbol's field map into `typeFields` (offset table) and `typeFieldData` (packed entries).
  for (const [symName, symId] of symToInt.entries()) {
    const fieldsMap = getFieldsForSymbol(symName);

    if (fieldsMap.size > 0) {
      typeFields[symId] = typeFieldData.length;
      typeFieldData.push(fieldsMap.size);
      for (const [fieldId, entries] of fieldsMap.entries()) {
        typeFieldData.push(fieldId);
        typeFieldData.push(entries.length);
        for (const entry of entries) {
          typeFieldData.push(entry.index);
          typeFieldData.push(entry.expectedType);
        }
      }
    }
  }

  const maxFieldCursorDepth = Math.max(16, maxSyntheticDepth + 8);

  // Section 7: LSP Semantic Highlighting, Folding, Outline & Scope Indexing Tables
  // Pre-seed with the canonical global LSP legend so every compiled WASM parser emits
  // directly compatible tokenTypeId / bitmask values without per-language remapping.
  const { tokenTypesMap, tokenModifiersMap, extraSemantics } = buildSemanticLegendState(grammar);

  const typeSemantics: number[] = new Array(maxSymbolId + 1).fill(-1);
  const typeSemanticData: number[] = [];
  const semanticsBySymId = new Map<
    number,
    Map<string, { index: number; expectedSymId: number; type: number; bitmask: number }>
  >();

  for (const p of sortedProds) {
    if (!p.semantics) continue;
    const symId = symToInt.get(p.left) || 0;
    if (symId < 1 || symId > maxSymbolId) continue;
    let semanticsList = semanticsBySymId.get(symId);
    if (!semanticsList) {
      semanticsList = new Map();
      semanticsBySymId.set(symId, semanticsList);
    }
    for (const s of p.semantics) {
      let bitmask = 0;
      for (const m of extractSemanticModifierNames(s.modifiers)) {
        bitmask |= 1 << tokenModifiersMap.get(m)!;
      }
      const typeIdx = tokenTypesMap.get(s.type)!;
      const aliasEntry = p.aliases?.find((a) => a.index === s.index);
      const expectedSymName = aliasEntry
        ? aliasEntry.target
        : s.index >= 0 && s.index < p.right.length
          ? p.right[s.index]
          : undefined;
      const expectedSymId = expectedSymName ? symToInt.get(expectedSymName) || 0 : 0;
      const entryKey = `${s.index}:${expectedSymId}`;
      const existing = semanticsList.get(entryKey);
      if (!existing) {
        semanticsList.set(entryKey, { index: s.index, expectedSymId, type: typeIdx, bitmask });
      } else if (existing.type === typeIdx) {
        existing.bitmask |= bitmask;
      }
    }
  }

  for (const ex of extraSemantics) {
    if (ex.symId < 1 || ex.symId > maxSymbolId) continue;
    let semanticsList = semanticsBySymId.get(ex.symId);
    if (semanticsList && semanticsList.has("-1:0")) continue;
    if (!semanticsList) {
      semanticsList = new Map();
      semanticsBySymId.set(ex.symId, semanticsList);
    }
    let bitmask = 0;
    for (const m of extractSemanticModifierNames(ex.modifiers)) {
      bitmask |= 1 << tokenModifiersMap.get(m)!;
    }
    semanticsList.set("-1:0", { index: -1, expectedSymId: 0, type: tokenTypesMap.get(ex.type)!, bitmask });
  }

  const addAutoSelfSemantic = (symId: number, tokenTypeName: string) => {
    let semanticsList = semanticsBySymId.get(symId);
    if (semanticsList && semanticsList.size > 0) return;
    if (!semanticsList) {
      semanticsList = new Map();
      semanticsBySymId.set(symId, semanticsList);
    }
    semanticsList.set("-1:0", { index: -1, expectedSymId: 0, type: tokenTypesMap.get(tokenTypeName)!, bitmask: 0 });
  };

  for (const [symName, symId] of symToInt.entries()) {
    if (symId < 1 || symId > maxSymbolId) continue;
    const inferredType = classifyTerminalByStructure(symName);
    if (inferredType) {
      addAutoSelfSemantic(symId, inferredType);
    }
  }

  for (let symId = 1; symId <= maxSymbolId; symId++) {
    const semanticsList = semanticsBySymId.get(symId);
    if (semanticsList && semanticsList.size > 0) {
      typeSemantics[symId] = typeSemanticData.length;
      typeSemanticData.push(semanticsList.size);
      for (const sem of semanticsList.values()) {
        typeSemanticData.push(sem.index);
        typeSemanticData.push(sem.expectedSymId);
        typeSemanticData.push(sem.type);
        typeSemanticData.push(sem.bitmask);
      }
    }
  }

  for (let p = 0; p < prodLengths.length; p++) {
    const len = prodLengths[p]!;
    if (len > 255) {
      const prod = grammar.productions[p];
      throw new Error(
        `Production '${prod?.left ?? p}' has ${len} RHS symbols, exceeding the maximum of 255 for u8 prod_lengths.`,
      );
    }
  }

  code += generateStaticByteArray(prodLengths, "prod_lengths");
  code += generateStaticArray(prodRightOffsets, "prod_right_offsets");
  code += generateStaticU16Array(prodRightSymbols, "prod_right_symbols");
  code += generateStaticU16Array(prodLhs, "prod_lhs");
  code += generateStaticByteArray(prodIsInvisible, "prod_is_invisible");
  code += generateStaticByteArray(prodIsList, "prod_is_list");
  code += generateStaticArray(prodDynamicPrec, "prod_dynamic_prec");
  code += generateStaticArray(prodAliases, "prod_aliases");
  code += generateStaticArray(aliasData.length > 0 ? aliasData : [0], "alias_data");
  code += generateStaticArray(typeFields, "type_fields");
  code += generateStaticArray(typeFieldData.length > 0 ? typeFieldData : [0], "type_field_data");
  code += generateStaticArray(typeSemantics, "type_semantics");
  code += generateStaticArray(typeSemanticData.length > 0 ? typeSemanticData : [0], "type_semantic_data");

  const typeIsList: number[] = new Array(maxSymbolId + 1).fill(0);
  for (let p = 0; p < prodLhs.length; p++) {
    if (prodIsList[p] === 1) typeIsList[prodLhs[p]!] = 1;
  }
  code += generateStaticByteArray(typeIsList, "type_is_list");

  const AUTO_FOLDING_NAME_RE =
    /(?:Def|Definition|Decl|Declaration|Block|Section|Module|Package|Model|Class|Function|Subroutine|Component|Element|Circuit|Subckt|Entity|Rule|Process|System|Architecture|Program|Body|Group|Unit|Device|Card|Table|Header|Data|Equation|Algorithm|Constraint|Requirement|State|Action|Case)$/;
  const AUTO_OUTLINE_NAME_RE =
    /(?:Def|Definition|Decl|Declaration|Section|Module|Package|Model|Class|Function|Subroutine|Component|Subckt|Entity|Card|Directive|Requirement|State|Action|Port|Attribute|Part|Constraint|Element|Device|Bus|Line|Generator|Load|Node|Link|Pipe|Tank|Pump|Valve|Block|Rule|Table|Unit|Program)$/;

  // Identify rules whose productions contain block delimiters or have a `name`/`id` field
  const blockRuleSymIds = new Set<number>();
  const namedFieldBySymId = new Map<number, number>();
  const nameFieldId = grammar.fieldToInt?.get("name") ?? 0;
  const idFieldId = grammar.fieldToInt?.get("id") ?? 0;

  for (const p of sortedProds) {
    const symId = symToInt.get(p.left) || 0;
    if (symId < 1 || symId > maxSymbolId) continue;
    if (p.left.startsWith("_")) continue;
    const rhs = p.right ?? [];
    const hasBraces = rhs.includes('"{"') && rhs.includes('"}"');
    const hasBeginEnd =
      (rhs.includes('"begin"') && rhs.includes('"end"')) || (rhs.includes('"BEGIN"') && rhs.includes('"END"'));
    if (hasBraces || hasBeginEnd) {
      blockRuleSymIds.add(symId);
    }
    if (p.fields && !namedFieldBySymId.has(symId)) {
      for (const f of p.fields) {
        if (nameFieldId > 0 && f.fieldId === nameFieldId) {
          namedFieldBySymId.set(symId, nameFieldId);
          break;
        }
        if (idFieldId > 0 && f.fieldId === idFieldId) {
          namedFieldBySymId.set(symId, idFieldId);
        }
      }
    }
  }

  const typeIsFolding: number[] = new Array(maxSymbolId + 1).fill(0);
  if (originalGrammar.lsp && originalGrammar.lsp.folding && originalGrammar.lsp.folding.length > 0) {
    for (const f of originalGrammar.lsp.folding) {
      const ruleName = typeof f === "string" ? f : f.rule;
      const id = symToInt.get(ruleName) || symToInt.get(`"${ruleName}"`);
      if (id !== undefined) {
        let mask = 1;
        if (typeof f !== "string") {
          if (f.kind === "comment") mask |= 1 << 1;
          else if (f.kind === "imports") mask |= 2 << 1;
          else if (f.kind === "region") mask |= 3 << 1;
          if (f.defaultCollapsed) mask |= 1 << 3;
        }
        typeIsFolding[id] = mask;
      }
    }
  } else {
    for (const [symName, symId] of symToInt.entries()) {
      if (symId < 1 || symId > maxSymbolId) continue;
      if (symName.startsWith("_") || symName.startsWith('"') || symName.startsWith("/")) continue;
      const commentTypeId = tokenTypesMap.get("comment");
      const symSem = semanticsBySymId.get(symId);
      const isCommentSym =
        commentTypeId !== undefined &&
        symSem !== undefined &&
        Array.from(symSem.values()).some((s) => s.type === commentTypeId);
      if (isCommentSym) {
        typeIsFolding[symId] = 1 | (1 << 1); // kind = comment
      } else if (blockRuleSymIds.has(symId) || AUTO_FOLDING_NAME_RE.test(symName)) {
        typeIsFolding[symId] = 1;
      }
    }
  }
  code += generateStaticArray(typeIsFolding, "type_is_folding");

  const typeIsOutline: number[] = new Array(maxSymbolId + 1).fill(0);
  if (originalGrammar.lsp && originalGrammar.lsp.outline && originalGrammar.lsp.outline.length > 0) {
    for (const f of originalGrammar.lsp.outline) {
      const id = symToInt.get(f) || symToInt.get(`"${f}"`);
      if (id !== undefined) typeIsOutline[id] = 1;
    }
  } else {
    for (const [symName, symId] of symToInt.entries()) {
      if (symId < 1 || symId > maxSymbolId) continue;
      if (symName.startsWith("_") || symName.startsWith('"') || symName.startsWith("/")) continue;
      if (namedFieldBySymId.has(symId) || AUTO_OUTLINE_NAME_RE.test(symName)) {
        typeIsOutline[symId] = 1;
      }
    }
  }
  code += generateStaticArray(typeIsOutline, "type_is_outline");

  const typeIsSymbol: number[] = new Array(maxSymbolId + 1).fill(0);
  const symbolNameField: number[] = new Array(maxSymbolId + 1).fill(0);
  const symbolIsScope: number[] = new Array(maxSymbolId + 1).fill(0);

  if (originalGrammar.symbols && Object.keys(originalGrammar.symbols).length > 0) {
    for (const [ruleName, config] of Object.entries(originalGrammar.symbols)) {
      const id = symToInt.get(ruleName) || symToInt.get(`"${ruleName}"`);
      if (id !== undefined && config) {
        typeIsSymbol[id] = 1;
        if (config.name && grammar.fieldToInt) {
          const fieldId = grammar.fieldToInt.get(config.name) || 0;
          symbolNameField[id] = fieldId;
        }
        symbolIsScope[id] = config.scope !== false ? 1 : 0;
      }
    }
  } else {
    for (const [symId, fieldId] of namedFieldBySymId.entries()) {
      typeIsSymbol[symId] = 1;
      symbolNameField[symId] = fieldId;
      symbolIsScope[symId] = blockRuleSymIds.has(symId) ? 1 : 0;
    }
  }
  code += generateStaticArray(typeIsSymbol, "type_is_symbol");
  code += generateStaticArray(symbolNameField, "symbol_name_field");
  code += generateStaticArray(symbolIsScope, "symbol_is_scope");

  // Section 8: Bracket Balancing & Lexer Codegen
  const defaultBrackets: [string, string][] = [
    ["{", "}"],
    ["[", "]"],
    ["(", ")"],
  ];
  const declaredBrackets: [string, string][] =
    originalGrammar.brackets && originalGrammar.brackets.length > 0 ? originalGrammar.brackets : defaultBrackets;

  const tokenBracketDeltas: number[] = new Array(maxTerminalId + 1).fill(0);
  const openBracketChars: number[] = [];
  const closeBracketChars: number[] = [];

  for (let bi = 0; bi < declaredBrackets.length; bi++) {
    const [open, close] = declaredBrackets[bi]!;
    const kind = (bi % 3) + 1; // 1, 2, or 3 (2-bit packed bracket kind)
    const openTokenId = symToInt.get(open) ?? symToInt.get(`"${open}"`);
    if (openTokenId !== undefined && openTokenId <= maxTerminalId) {
      tokenBracketDeltas[openTokenId] = kind;
    }
    const closeTokenId = symToInt.get(close) ?? symToInt.get(`"${close}"`);
    if (closeTokenId !== undefined && closeTokenId <= maxTerminalId) {
      tokenBracketDeltas[closeTokenId] = -kind;
    }
    if (open.length === 1) {
      const codePoint = open.charCodeAt(0);
      if (!openBracketChars.includes(codePoint)) openBracketChars.push(codePoint);
    }
    if (close.length === 1) {
      const codePoint = close.charCodeAt(0);
      if (!closeBracketChars.includes(codePoint)) closeBracketChars.push(codePoint);
    }
  }

  code += generateStaticArray(tokenBracketDeltas, "token_bracket_deltas");
  code += generateStaticArray(openBracketChars.length > 0 ? openBracketChars : [0], "open_bracket_chars");
  code += generateStaticArray(closeBracketChars.length > 0 ? closeBracketChars : [0], "close_bracket_chars");

  if (options?.collectedTablesOut && collectedTables) {
    const hasTokenFn = (str: string) => symToInt.has(`"${str}"`);
    const bracketMask =
      (hasTokenFn("{") ? 1 : 0) |
      (hasTokenFn("}") ? 2 : 0) |
      (hasTokenFn("[") ? 4 : 0) |
      (hasTokenFn("]") ? 8 : 0) |
      (hasTokenFn("(") ? 16 : 0) |
      (hasTokenFn(")") ? 32 : 0);
    const normLangName = (originalGrammar.name || "").trim().toLowerCase();
    const languageHookId = normLangName === "modelica" ? 1 : normLangName === "sysml2" ? 2 : 0;
    options.collectedTablesOut.data = {
      scalars: {
        maxTerminalId,
        maxSymbolId,
        startSymbolId: startSymId,
        maxFieldCursorDepth,
        numStates: table.actionTable.size,
        numProductions: grammar.productions.length,
        eofTokenId: eofSymId,
        bracketMask,
        languageHookId,
      },
      tables: collectedTables,
    };
  }

  const buildCompiledLintsSection = (lintModulePath: string): { imports: string; code: string; hasLints: boolean } => {
    if (!originalGrammar.lints) {
      return {
        imports: "",
        hasLints: false,
        code: `\nexport const HAS_COMPILED_LINTS: bool = false;\nexport function executeLints(type: u16, node: u32, nodeStart: u32, nodeEnd: u32): void {}\n`,
      };
    }
    const validLintFns: string[] = [];
    let nextLintId = 2000;
    const nodeLints = new Map<string, string[]>();
    for (const [lintName, lint] of Object.entries(originalGrammar.lints)) {
      const lintObj = (typeof lint === "object" && lint !== null ? lint : null) as {
        query?: unknown;
        code?: string | number;
        nodes?: string[];
      } | null;
      const queryFn = lintObj?.query ? lintObj.query : typeof lint === "string" ? lint : null;
      if (!queryFn) continue;
      const lintId = lintObj?.code ? lintObj.code : nextLintId++;
      const fnName = `lint_${lintName}`;
      validLintFns.push(fnName);
      for (const nodeName of lintObj?.nodes || []) {
        if (!nodeLints.has(nodeName)) nodeLints.set(nodeName, []);
        nodeLints.get(nodeName)!.push(`${fnName}(node, ${lintId}, nodeStart, nodeEnd);`);
      }
    }
    let imports = "";
    let lintSwitchStr = "";
    if (validLintFns.length > 0) {
      imports = `import { ${validLintFns.join(", ")} } from "${lintModulePath}";\n`;
      lintSwitchStr += `\nexport const HAS_COMPILED_LINTS: bool = true;\n`;
    } else {
      lintSwitchStr += `\nexport const HAS_COMPILED_LINTS: bool = false;\n`;
    }
    lintSwitchStr += `\nexport function executeLints(type: u16, node: u32, nodeStart: u32, nodeEnd: u32): void {\n  switch (type) {\n`;
    for (const [nodeName, fnCalls] of nodeLints.entries()) {
      const symId = symToInt.get(nodeName);
      if (symId !== undefined) {
        lintSwitchStr += `    case ${symId}: /* ${nodeName} */\n`;
      } else {
        lintSwitchStr += `    case <u16>SyntaxType.${nodeName.toUpperCase()}:\n`;
      }
      for (const call of fnCalls) {
        lintSwitchStr += `      ${call}\n`;
      }
      lintSwitchStr += `      break;\n`;
    }
    lintSwitchStr += "    default:\n      break;\n  }\n}\n";
    return { imports, code: lintSwitchStr, hasLints: validLintFns.length > 0 };
  };

  if (tablesOnly) {
    const hasCustomHooks = Boolean(
      originalGrammar.lints ||
      originalGrammar.queries ||
      originalGrammar.pipelines ||
      originalGrammar.model ||
      originalGrammar.lsp?.definition,
    );
    if (!hasCustomHooks) {
      return [];
    }
    const hooksMod = generateLanguageHooksModule(originalGrammar);
    const compiledLints = buildCompiledLintsSection("./hooks");
    const dispatchCode = `// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
${"// @ts-" + "nocheck"}
import { SyntaxType } from "./types";
${compiledLints.imports}export { lsp_invokeDefinition, runCustomQuery } from "./hooks";
${compiledLints.code}
`;
    return [
      { filename: "types.ts", content: typesContent },
      { filename: "hooks.ts", content: hooksMod.code },
      { filename: "hooks-dispatch.ts", content: dispatchCode },
    ];
  }

  code += generateLexer(originalGrammar, grammar);

  code += `\nexport const MAX_TERMINAL_ID = ${maxTerminalId};\nexport const MAX_SYMBOL_ID = ${maxSymbolId};\nexport const MAX_FIELD_CURSOR_DEPTH: i32 = ${maxFieldCursorDepth};\n`;
  code += `\nexport function invokeLexer(pos: u32): i32 { return ${LEX_FN}(pos); }\n`;
  code += `\nexport function setParserScalars(_maxTerminal: i32, _maxSymbol: i32, _startSymbol: i32, _maxFieldDepth: i32): void {}\n`;
  code += `export function setLspTablePtr(_sectionId: u32, _ptr: usize): void {}\n`;
  code += `export function setActiveLanguageHooks(_langId: u32): void {}\n`;

  // Section 9: Compiled CST Linter Dispatch Generation (`executeLints`)
  const compiledLints = buildCompiledLintsSection("./graph");
  code += compiledLints.imports + compiledLints.code;

  // Section 10: Runtime Module Re-exports & Subsystem Wiring
  const extractExports = (codeStr: string, moduleName: string) => {
    const exports: string[] = [];
    const regex =
      /^export\s+(?:@(?:unmanaged|inline)\s+)?(?:abstract\s+)?(function|const|let|var|enum)\s+([a-zA-Z0-9_]+)/gm;
    let match;
    const ignoreList = new Set([
      "action_offsets",
      "action_data",
      "action_entry_offsets",
      "action_entry_data",
      "action_disp_base",
      "action_disp_check",
      "action_disp_val",
      "action_multi_offsets",
      "pure_reduce_la_row",
      "pure_reduce_la_bits",
      "token_bracket_deltas",
      "open_bracket_chars",
      "close_bracket_chars",
      "goto_offsets",
      "goto_data",
      "goto_disp_base",
      "goto_disp_check",
      "goto_disp_val",
      "mrd_data",
      "token_insert_costs",
      "type_is_structural",
      "token_delete_costs",
      "token_is_word",
      "reachability_matrix",
      "precomputed_repairs_row",
      "precomputed_repairs",
      "precomputed_nt_repairs_row",
      "precomputed_nt_repairs",
      "token_string_offsets",
      "token_string_bytes",
      "prod_lengths",
      "prod_right_offsets",
      "prod_right_symbols",
      "prod_lhs",
      "prod_is_invisible",
      "prod_is_list",
      "prod_dynamic_prec",
      "prod_aliases",
      "alias_data",
      "type_fields",
      "type_field_data",
      "type_is_list",
      "expected_tokens",
      "MAX_TERMINAL_ID",
      "MAX_SYMBOL_ID",
      "START_SYMBOL_ID",
      "inputLength",
      "setInputLength",
      "inputEncoding",
      "setInputEncoding",
      "getInputBuffer",
      "ParseHead",
      "VarAccessor",
      "ExprAccessor",
      "EqAccessor",
      "StmtAccessor",
    ]);

    for (const t of runtimeTemplateFiles) {
      const classMatches = t.content.matchAll(/\b(?:class|interface)\s+([a-zA-Z0-9_]+)/g);
      for (const m of classMatches) {
        ignoreList.add(m[1]!);
      }
    }
    const localClassMatches = codeStr.matchAll(/\b(?:class|interface)\s+([a-zA-Z0-9_]+)/g);
    for (const m of localClassMatches) {
      ignoreList.add(m[1]!);
    }
    while ((match = regex.exec(codeStr)) !== null) {
      if (!ignoreList.has(match[2]!)) {
        exports.push(match[2]!);
      }
    }
    const reexportRegex = /^export\s+\{([^}]+)\}/gm;
    let reexportMatch;
    while ((reexportMatch = reexportRegex.exec(codeStr)) !== null) {
      const items = reexportMatch[1]!.split(",");
      for (const item of items) {
        const trimmed = item
          .trim()
          .split(/\bas\b/)[0]!
          .trim();
        if (trimmed && !ignoreList.has(trimmed) && !exports.includes(trimmed)) {
          exports.push(trimmed);
        }
      }
    }
    const wildcardReexportRegex = /^export\s+\*\s+from\s+["'][^"']+["']/m;
    if (wildcardReexportRegex.test(codeStr)) {
      return `export * from "${moduleName}";\n`;
    }
    if (exports.length > 0) {
      return `export { ${exports.join(", ")} } from "${moduleName}";\n`;
    }
    return "";
  };

  code += "\n";
  code += extractExports(engineCode, "./parser/engine");
  code += extractExports(lspCode, "./parser/lsp");
  code += extractExports(generateCodeGraphBridge(originalGrammar), "./graph");
  code += extractExports(arenaCode, "./arena");
  code += extractExports(parserLoopCode, "./parser/parser-loop");
  code += extractExports(gssCode, "./parser/gss");
  code += extractExports(recoveryCode, "./parser/recovery");

  if (!isParserOnly) {
    code += extractExports(bltCode, "./structural/blt");
    code += extractExports(correspondenceCode, "./indexing/correspondence");
    code += extractExports(polyglot_arenaCode, "./polyglot/polyglot_arena");
    code += extractExports(tgg_reconcilerCode, "./polyglot/tgg_reconciler");
    code += extractExports(groebnerCode, "./solvers/groebner");
    code += extractExports(linalgCode, "./solvers/linalg");
  }

  let generatedTypeSystemCode: string | undefined;
  if (originalGrammar.typeSystem) {
    generatedTypeSystemCode = generateTypeSystem(originalGrammar, originalGrammar.typeSystem.customCode || "");
    code += "\n" + extractExports(generatedTypeSystemCode, "./typesys");
  }
  let generatedReasonerCode: string | undefined;
  let generatedSimplexCode: string | undefined;
  let generatedSatCode: string | undefined;
  if (originalGrammar.semantics) {
    generatedReasonerCode = generateReasoner(originalGrammar, grammar);
    code += "\n" + extractExports(generatedReasonerCode, "./reasoner");
    const reasonerCfg = originalGrammar.semantics.reasoner as { smt?: { theories?: string[] } } | undefined;
    if (reasonerCfg?.smt) {
      if (reasonerCfg.smt.theories?.includes("LRA")) {
        generatedSimplexCode = generateSimplex(originalGrammar as Parameters<typeof generateSimplex>[0]);
        code += "\n" + extractExports(generatedSimplexCode, "./simplex");
      }
      generatedSatCode = generateSAT(originalGrammar, grammar);
      code += "\n" + extractExports(generatedSatCode, "./sat");
    }
  }

  let generatedTggCode: string | undefined;
  if (originalGrammar.polyglot) {
    generatedTggCode = compileTGGRules(originalGrammar.polyglot, { syntaxTypes: grammar.symToInt }).sourceCode;
    code += "\n" + extractExports(generatedTggCode, "./tgg");
  } else {
    code += `\nexport function tgg_forward_dispatch(sourceNodeTypeHash: u32, sourceNodeId: u32, corr: u32, arena: u32): u32 { return 0; }\nexport function tgg_backward_dispatch(targetNodeTypeHash: u32, targetNodeId: u32, corr: u32, arena: u32): u32 { return 0; }\nexport function tgg_propagate_all_stale(corr: u32): u32 { return 0; }\n`;
  }

  let generatedMcpCode: string | undefined;
  if (originalGrammar.mcp) {
    generatedMcpCode = compileMcpConfig(originalGrammar.mcp, originalGrammar.name).sourceCode;
    code += "\n" + extractExports(generatedMcpCode, "./mcp");
  } else {
    code += `\nexport function mcp_getToolCount(): u32 { return 0; }\nexport function mcp_getToolNameHash(index: u32): u32 { return 0; }\nexport function mcp_dispatchTool(toolIndex: u32, arg1: u32, arg2: u32, arg3: u32): u32 { return 0; }\nexport function mcp_getOutputBuffer(): usize { return 0; }\nexport function mcp_getOutputLength(): u32 { return 0; }\n`;
  }

  if (originalGrammar.simplification?.rules && originalGrammar.simplification.rules.length > 0) {
    code +=
      `\n` +
      generateEGraphEngine(
        originalGrammar,
        originalGrammar.simplification.rules as Parameters<typeof generateEGraphEngine>[1],
      );
  } else {
    const daeParam = needsDaeInParser ? "DaeBuilder" : "u32";
    code += `\nexport function saturateEGraph(): void {}\nexport function initDPExtractor(): void {}\nexport function extractAst(rootClass: u32, dae: ${daeParam}): u32 { return 0; }\nexport function simplifyAst(exprId: u32, dae: ${daeParam}): u32 { return exprId; }\nexport function proveInductive(rootNode: u32, dae: ${daeParam}): boolean { return false; }\n`;
  }

  let engineCodeTemplate = engineCode;

  const hasToken = (str: string) => symToInt.has(`"${str}"`);
  engineCodeTemplate = engineCodeTemplate
    .replace("export const CHAR_LBRACE: u8 = 123;", `export const CHAR_LBRACE: u8 = ${hasToken("{") ? 123 : 0};`)
    .replace("export const CHAR_RBRACE: u8 = 125;", `export const CHAR_RBRACE: u8 = ${hasToken("}") ? 125 : 0};`)
    .replace("export const CHAR_LBRACKET: u8 = 91;", `export const CHAR_LBRACKET: u8 = ${hasToken("[") ? 91 : 0};`)
    .replace("export const CHAR_RBRACKET: u8 = 93;", `export const CHAR_RBRACKET: u8 = ${hasToken("]") ? 93 : 0};`)
    .replace("export const CHAR_LPAREN: u8 = 40;", `export const CHAR_LPAREN: u8 = ${hasToken("(") ? 40 : 0};`)
    .replace("export const CHAR_RPAREN: u8 = 41;", `export const CHAR_RPAREN: u8 = ${hasToken(")") ? 41 : 0};`);
  let lspCodeTemplate = lspCode;

  let lspImports = `import { inputLength, inputEncoding, logInt, peekChar, peekCharLen, peekPrevChar, peekPrevCharLen, type_semantics, type_semantic_data, type_is_folding, type_is_outline, MAX_TERMINAL_ID, MAX_SYMBOL_ID, executeLints, HAS_COMPILED_LINTS } from "../parser";\nimport { SyntaxType } from "../types";\n`;
  let importedLints = new Set<string>();
  if (originalGrammar.lints) {
    for (const lintName of Object.keys(originalGrammar.lints)) {
      importedLints.add(`lint_${lintName}`);
    }
  }
  if (importedLints.size > 0) {
    lspImports += `import { ${Array.from(importedLints).join(", ")}, lsp_invokeDefinition } from "../graph";\n`;
  } else {
    lspImports += `import { lsp_invokeDefinition } from "../graph";\n`;
  }

  lspCodeTemplate = lspCodeTemplate.replace(/import\s*\{[^}]*\}\s*from\s*"[^"]*parser";/, lspImports);

  if (patchedChunks.length > 0 && options?.staticTablesOut) {
    const blob = new Uint8Array(totalPatchedBytes);
    let pos = 0;
    for (const chunk of patchedChunks) {
      blob.set(chunk, pos);
      pos += chunk.length;
    }
    options.staticTablesOut.blob = blob;
    code = code.replace(
      STATIC_TABLES_PLACEHOLDER,
      `export const __parse_tables_base: usize = memory.data(${totalPatchedBytes}, 4);\n\n`,
    );
  } else {
    code = code.replace(STATIC_TABLES_PLACEHOLDER, "");
  }

  const outFiles: GeneratedFile[] = [
    { filename: "parser.ts", content: code },
    { filename: "types.ts", content: typesContent },
    { filename: "graph.ts", content: generateCodeGraphBridge(originalGrammar) },
  ];

  for (const t of runtimeTemplateFiles) {
    if (outFiles.some((f) => f.filename === t.filename)) continue;
    let content = t.content;
    if (t.filename === "parser/engine.ts") {
      content = engineCodeTemplate;
    } else if (t.filename === "parser/lsp.ts") {
      content = lspCodeTemplate;
    }
    outFiles.push({ filename: t.filename, content });
  }

  for (const s of rootShimFiles) {
    if (outFiles.some((f) => f.filename === s.filename)) continue;
    outFiles.push({ filename: s.filename, content: s.content });
  }

  const proc =
    typeof process !== "undefined" ? (process as unknown as { getBuiltinModule?: (m: string) => unknown }) : undefined;
  const fs = proc?.getBuiltinModule?.("node:fs") as typeof fsType | undefined;
  const path = proc?.getBuiltinModule?.("node:path") as typeof pathType | undefined;
  const grammarExt = originalGrammar as LanguageOptions & {
    sourcePath?: string;
    sourceText?: string;
    [SOURCE_PATH_SYMBOL]?: string;
    [SOURCE_TEXT_SYMBOL]?: string;
  };
  const sourcePath = grammarExt.sourcePath || grammarExt[SOURCE_PATH_SYMBOL];
  const sourceDir = sourcePath && path ? path.dirname(sourcePath) : typeof process !== "undefined" ? process.cwd() : "";

  const loadRuntimeFile = (rf: unknown): { filename: string; content: string } | null => {
    if (!fs || !path) {
      if (rf && typeof rf === "object" && "filename" in rf && "content" in rf) {
        const obj = rf as { filename?: unknown; content?: unknown };
        if (typeof obj.filename === "string" && obj.content !== undefined) {
          return { filename: obj.filename, content: String(obj.content) };
        }
      }
      return null;
    }
    if (typeof rf === "string") {
      let resolvedPath = path.isAbsolute(rf) ? rf : path.resolve(sourceDir, rf);
      if (!fs.existsSync(resolvedPath)) {
        const stripped = resolvedPath.replace(/[/\\]dist[/\\]assembly[/\\]/, "/assembly/");
        if (fs.existsSync(stripped)) {
          resolvedPath = stripped;
        } else {
          const relToSource = path.resolve(sourceDir, "..", "assembly", path.basename(rf));
          if (fs.existsSync(relToSource)) {
            resolvedPath = relToSource;
          }
        }
      }
      if (fs.existsSync(resolvedPath)) {
        return {
          filename: path.basename(resolvedPath),
          content: fs.readFileSync(resolvedPath, "utf-8"),
        };
      }
      throw new Error(`Runtime file path not found: ${rf} (resolved to ${resolvedPath})`);
    } else if (rf && typeof rf === "object") {
      const rfObj = rf as { content?: string; filename?: string; path?: string };
      let content = rfObj.content;
      let filename = rfObj.filename;
      if (!content && rfObj.path) {
        let resolvedPath = path.isAbsolute(rfObj.path) ? rfObj.path : path.resolve(sourceDir, rfObj.path);
        if (!fs.existsSync(resolvedPath)) {
          const stripped = resolvedPath.replace(/[/\\]dist[/\\]assembly[/\\]/, "/assembly/");
          if (fs.existsSync(stripped)) {
            resolvedPath = stripped;
          } else {
            const relToSource = path.resolve(sourceDir, "..", "assembly", path.basename(rfObj.path));
            if (fs.existsSync(relToSource)) {
              resolvedPath = relToSource;
            }
          }
        }
        if (fs.existsSync(resolvedPath)) {
          content = fs.readFileSync(resolvedPath, "utf-8");
          if (!filename) filename = path.basename(resolvedPath);
        } else {
          throw new Error(`Runtime file path not found: ${rfObj.path} (resolved to ${resolvedPath})`);
        }
      }
      if (filename && content !== undefined) {
        return { filename, content };
      }
    }
    return null;
  };

  if (originalGrammar.runtimeFiles) {
    for (const rf of originalGrammar.runtimeFiles) {
      const loaded = loadRuntimeFile(rf);
      if (loaded) {
        outFiles.push(loaded);
        code += "\n" + extractExports(loaded.content, `./${loaded.filename.replace(/\.ts$/, "")}`);
      }
    }
  }

  if (originalGrammar.runtimeDir && fs && path) {
    const resolvedDir = path.isAbsolute(originalGrammar.runtimeDir)
      ? originalGrammar.runtimeDir
      : path.resolve(sourceDir, originalGrammar.runtimeDir);
    if (fs.existsSync(resolvedDir)) {
      const dirEntries = fs.readdirSync(resolvedDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
      for (const entry of dirEntries) {
        if (!outFiles.some((f) => f.filename === entry)) {
          const content = fs.readFileSync(path.join(resolvedDir, entry), "utf-8");
          outFiles.push({ filename: entry, content });
          code += "\n" + extractExports(content, `./${entry.replace(/\.ts$/, "")}`);
        }
      }
    }
  }

  if (generatedTypeSystemCode !== undefined) {
    outFiles.push({ filename: "typesys.ts", content: generatedTypeSystemCode });
  }
  if (generatedReasonerCode !== undefined) {
    outFiles.push({ filename: "reasoner.ts", content: generatedReasonerCode });
  }
  if (generatedSimplexCode !== undefined) {
    outFiles.push({ filename: "simplex.ts", content: generatedSimplexCode });
  }
  if (generatedSatCode !== undefined) {
    outFiles.push({ filename: "sat.ts", content: generatedSatCode });
  }
  if (generatedTggCode !== undefined) {
    outFiles.push({ filename: "tgg.ts", content: generatedTggCode });
  }
  if (generatedMcpCode !== undefined) {
    outFiles.push({ filename: "mcp.ts", content: generatedMcpCode });
  }

  if (!isParserOnly) {
    code += extractExports(daeBuilderCode, "./dae/builder");
    code += extractExports(daeTypesCode, "./dae/types");
    code += extractExports(daeAccessorsCode, "./dae/accessors");
    code += extractExports(aliasCode, "./dae/alias");
    code += extractExports(evalCode, "./dae/eval");
    code += extractExports(eventsCode, "./simulation/events");
    code += extractExports(integratorsCode, "./solvers/integrators");
    code += extractExports(matrixCode, "./solvers/matrix");
    code += extractExports(builtins_mathCode, "./dae/builtins_math");
    code += extractExports(casCode, "./dae/cas");
    code += extractExports(tapeCode, "./autodiff/tape");
    code += extractExports(foldCode, "./dae/fold");
    code += extractExports(tearingCode, "./structural/tearing");
    code += extractExports(pantelidesCode, "./structural/pantelides");
    code += extractExports(isolationCode, "./optimization/isolation");
    code += extractExports(scalarizeCode, "./dae/scalarize");
    code += extractExports(cseCode, "./cse");
    code += extractExports(coloringCode, "./autodiff/coloring");
    code += extractExports(sparse_luCode, "./solvers/sparse_lu");
    code += extractExports(sparse_choleskyCode, "./solvers/sparse_cholesky");
    code += extractExports(bdfCode, "./solvers/bdf");
    code += extractExports(homotopyCode, "./simulation/homotopy");
    code += extractExports(delayCode, "./simulation/delay");
    code += extractExports(fmi2_wasmCode, "./fmi/fmi2_wasm");
    code += extractExports(fmi3_wasmCode, "./fmi/fmi3_wasm");
    code += extractExports(vmapCode, "./simulation/vmap");
    code += extractExports(integrateCode, "./solvers/integrate");
    code += extractExports(intervalCode, "./autodiff/interval");
    code += extractExports(mccormickCode, "./autodiff/mccormick");
    code += extractExports(branch_and_boundCode, "./optimization/branch_and_bound");
    code += extractExports(dualCode, "./autodiff/dual");
    code += extractExports(monte_carloCode, "./simulation/monte_carlo");
    code += extractExports(doeCode, "./simulation/doe");
    code += extractExports(statementsCode, "./dae/statements");
    code += extractExports(verifierCode, "./simulation/verifier");
    code += extractExports(ontologyCode, "./ontology_module/ontology");
    code += extractExports(ontology_projectionCode, "./ontology_module/ontology_projection");
  }

  code += extractExports(stubCode, "./indexing/stub");
  code += extractExports(trigramCode, "./indexing/trigram");
  code += extractExports(scope_stackCode, "./core/scope_stack");
  code += extractExports(string_poolCode, "./core/string_pool");
  code += extractExports(hashmapCode, "./core/hashmap");

  // Section 11: Abstract Interpretation, CFG/SSA, and Custom Runtime Transpilation
  if (originalGrammar.cfgNodes || originalGrammar.analysis || Boolean(originalGrammar.domains?.["bounds"])) {
    let layoutContent = generateBlockLayoutConstants();
    let cfgContent = generateCFG(originalGrammar, grammar as unknown as Parameters<typeof generateCFG>[1]);
    let ssaContent = generateSSA();
    let aliasContent = generateAliasAnalysis();
    let octagonContent = generateOctagonDomain();
    let isolationContent = generateIsolationDomain(originalGrammar);
    let pantelidesContent = generatePantelidesDomain(originalGrammar);
    code += "\n" + extractExports(layoutContent, "./ir_layout");
    code += extractExports(cfgContent, "./cfg");
    code += extractExports(ssaContent, "./ssa");
    code += extractExports(aliasContent, "./alias-domain");
    code += extractExports(octagonContent, "./octagon");
    code += extractExports(isolationContent, "./isolation-domain");
    code += extractExports(pantelidesContent, "./pantelides-domain");
    outFiles.push({ filename: "ir_layout.ts", content: layoutContent });
    outFiles.push({ filename: "cfg.ts", content: cfgContent });
    outFiles.push({ filename: "analysis/ssa.ts", content: ssaContent });
    outFiles.push({ filename: "analysis/alias_domain.ts", content: aliasContent });
    outFiles.push({ filename: "typesys/octagon.ts", content: octagonContent });
    outFiles.push({ filename: "analysis/isolation_domain.ts", content: isolationContent });
    outFiles.push({ filename: "analysis/pantelides_domain.ts", content: pantelidesContent });
  }
  if (originalGrammar.analysis) {
    let dfContent = generateDataflow(originalGrammar);
    code += "\n" + extractExports(dfContent, "./dataflow");
    outFiles.push({ filename: "dataflow.ts", content: dfContent });
  }

  if (originalGrammar.classes || originalGrammar.functions) {
    let customRuntimeCode = `import { ChunkedUint32Array, ChunkedInt32Array, createChunkedUint32Array, createChunkedInt32Array } from "./array";
import { DaeBuilder, VarType, Variability, Causality, EqKind, ExprKind, BinOp, UnaryOp, FLAG_VAR_FLOW, FLAG_VAR_STREAM, FLAG_EQ_STREAM_CONNECT } from "./dae";
import { getNodeFirstChild, getNodeNextSibling, getNodeType, atomicChunkAlloc } from "./arena";
import { CorrespondenceIndex } from "./correspondence";
import { UnmanagedMap64, createMap64, UnmanagedSet64, createSet64 } from "./hashmap";
import { ArenaStringPool } from "./string_pool";
import { GenericScopeStack } from "./scope_stack";
import { BltEngine } from "./blt";
import { AdTape } from "./tape";

`;

    const sourceText = grammarExt.sourceText || grammarExt[SOURCE_TEXT_SYMBOL];
    const ast = sourceText ? extractLanguageAST(sourceText) : sourcePath ? extractLanguageAST(sourcePath) : null;

    if (originalGrammar.classes) {
      const classList = Array.isArray(originalGrammar.classes)
        ? originalGrammar.classes
        : Object.entries(originalGrammar.classes);
      for (const cls of classList) {
        let clsTarget: unknown = cls;
        if (ast && ast.classes) {
          const clsName =
            typeof cls === "function" ? cls.name : typeof cls === "string" ? cls : Array.isArray(cls) ? cls[0] : "";
          if (clsName && ast.classes.has(clsName)) {
            clsTarget = ast.classes.get(clsName)!;
          }
        }
        if (Array.isArray(cls) && clsTarget === cls) {
          clsTarget = cls[1];
        }
        customRuntimeCode += transpileClass(clsTarget as Parameters<typeof transpileClass>[0]) + "\n\n";
      }
    }

    if (originalGrammar.functions) {
      const fnList = Array.isArray(originalGrammar.functions)
        ? originalGrammar.functions
        : Object.entries(originalGrammar.functions);
      for (const fn of fnList) {
        let fnTarget: unknown = fn;
        if (ast && ast.functions) {
          const fnName =
            typeof fn === "function" ? fn.name : typeof fn === "string" ? fn : Array.isArray(fn) ? fn[0] : "";
          if (fnName && ast.functions.has(fnName)) {
            fnTarget = ast.functions.get(fnName)!;
          }
        }
        if (Array.isArray(fn) && fnTarget === fn) {
          fnTarget = fn[1];
        }
        customRuntimeCode +=
          transpileHelperFunction(fnTarget as Parameters<typeof transpileHelperFunction>[0]) + "\n\n";
      }
    }

    code += "\n" + extractExports(customRuntimeCode, "./custom_runtime");
    outFiles.push({ filename: "custom_runtime.ts", content: customRuntimeCode });
  }

  outFiles.find((f) => f.filename === "parser.ts")!.content = code;

  return outFiles;
}
