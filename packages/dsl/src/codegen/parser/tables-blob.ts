// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CompiledTGGBytecode } from "../rewriting/compile_tgg.js";
import type { LexerTableData } from "./lexer.js";

/**
 * Magic bytes `"MSTB"` (`0x4254534D` little-endian) identifying ModelScript table blobs (`.tables.bin`).
 */
export const MSTB_MAGIC = 0x4254534d;
export const MSTB_VERSION = 1;
export const MSTB_HEADER_BYTES = 48;
export const MSTB_DIR_ENTRY_BYTES = 16;

/**
 * Canonical section IDs shared identically with `engine.ts`, `lexer-engine.ts`, and `parser.ts` (core shim).
 */
export const TABLE_SECTION_IDS: Readonly<Record<string, number>> = {
  // Parser tables (1..49)
  action_offsets: 1,
  action_data: 2,
  action_entry_offsets: 3,
  action_entry_data: 4,
  action_disp_base: 5,
  action_disp_check: 6,
  action_disp_val: 7,
  action_multi_offsets: 8,
  pure_reduce_la_row: 9,
  pure_reduce_la_bits: 10,
  token_bracket_deltas: 11,
  open_bracket_chars: 12,
  close_bracket_chars: 13,
  goto_offsets: 14,
  goto_data: 15,
  goto_disp_base: 16,
  goto_disp_check: 17,
  goto_disp_val: 18,
  mrd_data: 19,
  token_insert_costs: 20,
  type_is_structural: 21,
  token_delete_costs: 22,
  token_is_word: 23,
  reachability_matrix: 24,
  precomputed_repairs_row: 25,
  precomputed_repairs: 26,
  precomputed_nt_repairs_row: 27,
  precomputed_nt_repairs: 28,
  token_string_offsets: 29,
  token_string_bytes: 30,
  prod_lengths: 31,
  prod_right_offsets: 32,
  prod_right_symbols: 33,
  prod_lhs: 34,
  prod_is_invisible: 35,
  prod_is_list: 36,
  prod_dynamic_prec: 37,
  prod_aliases: 38,
  alias_data: 39,
  type_fields: 40,
  type_field_data: 41,
  type_is_list: 42,
  // LSP / Symbol tables (50..59)
  type_semantics: 50,
  type_semantic_data: 51,
  type_is_folding: 52,
  type_is_outline: 53,
  type_is_symbol: 54,
  symbol_name_field: 55,
  symbol_is_scope: 56,
  // Lexer tables (100..133)
  lex_scalars: 100,
  lex_str_lit_escapes: 101,
  lex_extra_token_ids: 102,
  lex_word_extra_cps: 103,
  lex_lit_ascii_start: 104,
  lex_lit_ascii_count: 105,
  lex_lit_first_cp: 106,
  lex_lit_cp_offset: 107,
  lex_lit_cp_len: 108,
  lex_lit_token_id: 109,
  lex_lit_flags: 110,
  lex_lit_code_points: 111,
  lex_dfa_ascii_class: 112,
  lex_dfa_class_ranges_s: 113,
  lex_dfa_class_ranges_e: 114,
  lex_dfa_class_ranges_c: 115,
  lex_dfa_table: 116,
  lex_dfa_accept_offsets: 117,
  lex_dfa_accept_data: 118,
  lex_kw_len_start: 119,
  lex_kw_len_end: 120,
  lex_kw_token_id: 121,
  lex_kw_cp_offset: 122,
  lex_kw_cp_len: 123,
  lex_kw_code_points: 124,
  lex_rk_len_start: 125,
  lex_rk_len_end: 126,
  lex_rk_token_id: 127,
  lex_rk_is_global: 128,
  lex_rk_cp_offset: 129,
  lex_rk_cp_len: 130,
  lex_rk_code_points: 131,
  lex_mwk_data: 132,
  lex_mwk_code_points: 133,
  // TGG bytecode (200)
  tgg_bytecode: 200,
};

export interface CollectedParserTable {
  width: 1 | 2 | 4;
  data: ArrayLike<number>;
}

export interface ParserTableScalars {
  maxTerminalId: number;
  maxSymbolId: number;
  startSymbolId: number;
  maxFieldCursorDepth: number;
  numStates: number;
  numProductions: number;
  eofTokenId: number;
  bracketMask: number;
  languageHookId?: number;
}

export interface CollectedParserTables {
  scalars: ParserTableScalars;
  tables: Map<string, CollectedParserTable>;
}

interface BlobSection {
  id: number;
  width: 1 | 2 | 4;
  elemCount: number;
  payloadBytes: Uint8Array;
}

function packNumericArray(width: 1 | 2 | 4, data: ArrayLike<number>): Uint8Array {
  const len = data.length;
  const buf = new Uint8Array(len * width);
  if (width === 1) {
    for (let i = 0; i < len; i++) buf[i] = data[i]! & 0xff;
  } else if (width === 2) {
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < len; i++) dv.setUint16(i * 2, data[i]! & 0xffff, true);
  } else {
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < len; i++) dv.setInt32(i * 4, data[i]! | 0, true);
  }
  return buf;
}

/**
 * Serializes GLR parser tables, DFA lexer tables, and optional TGG bytecode into a
 * self-contained `"MSTB"` binary blob (`.tables.bin`) for `modelscript-core.wasm`.
 */
export function serializeLanguageTablesBlob(
  parserTables: CollectedParserTables,
  lexerData?: LexerTableData | undefined,
  tggBytecode?: CompiledTGGBytecode | undefined,
): Uint8Array {
  const sections: BlobSection[] = [];
  const pushSection = (id: number, width: 1 | 2 | 4, data: ArrayLike<number>) => {
    sections.push({
      id,
      width,
      elemCount: data.length,
      payloadBytes: packNumericArray(width, data),
    });
  };

  for (const [name, tbl] of parserTables.tables.entries()) {
    const secId = TABLE_SECTION_IDS[name];
    if (secId !== undefined) {
      pushSection(secId, tbl.width, tbl.data);
    }
  }

  let flags = (parserTables.scalars.bracketMask & 0x3f) << 2;
  if (lexerData) {
    flags |= 1;
    const lexScalars = new Int32Array([
      lexerData.eofTokenId,
      lexerData.errorTokenId,
      lexerData.wsSkipMask,
      lexerData.immediateCount,
      lexerData.hasDfa ? 1 : 0,
      lexerData.hasWordKeywords ? 1 : 0,
      lexerData.hasReservedKeywords ? 1 : 0,
      lexerData.dfaNumClasses,
      lexerData.dfaNumStates,
      lexerData.lineCommentCp0,
      lexerData.lineCommentCp1,
      lexerData.nestedCommentOpen0,
      lexerData.nestedCommentOpen1,
      lexerData.nestedCommentClose0,
      lexerData.nestedCommentClose1,
      lexerData.hasLayout ? 1 : 0,
      lexerData.layoutIndentId,
      lexerData.layoutDedentId,
      lexerData.escapedIdentQuote,
      lexerData.escapedIdentEscape,
      lexerData.escapedIdentTokenId,
      lexerData.strLitDelim,
      lexerData.strLitTokenId,
      lexerData.litNonAsciiStart,
    ]);
    pushSection(TABLE_SECTION_IDS["lex_scalars"]!, 4, lexScalars);
    pushSection(TABLE_SECTION_IDS["lex_str_lit_escapes"]!, 4, lexerData.strLitEscapes);
    pushSection(TABLE_SECTION_IDS["lex_extra_token_ids"]!, 2, lexerData.extraTokenIds);
    pushSection(TABLE_SECTION_IDS["lex_word_extra_cps"]!, 4, lexerData.wordExtraCps);
    pushSection(TABLE_SECTION_IDS["lex_lit_ascii_start"]!, 4, lexerData.litAsciiStart);
    pushSection(TABLE_SECTION_IDS["lex_lit_ascii_count"]!, 2, lexerData.litAsciiCount);
    pushSection(TABLE_SECTION_IDS["lex_lit_first_cp"]!, 4, lexerData.litFirstCp);
    pushSection(TABLE_SECTION_IDS["lex_lit_cp_offset"]!, 4, lexerData.litCpOffset);
    pushSection(TABLE_SECTION_IDS["lex_lit_cp_len"]!, 2, lexerData.litCpLen);
    pushSection(TABLE_SECTION_IDS["lex_lit_token_id"]!, 2, lexerData.litTokenId);
    pushSection(TABLE_SECTION_IDS["lex_lit_flags"]!, 1, lexerData.litFlags);
    pushSection(TABLE_SECTION_IDS["lex_lit_code_points"]!, 4, lexerData.litCodePoints);
    pushSection(TABLE_SECTION_IDS["lex_dfa_ascii_class"]!, 2, lexerData.dfaAsciiClass);
    pushSection(TABLE_SECTION_IDS["lex_dfa_class_ranges_s"]!, 4, lexerData.dfaClassRangesS);
    pushSection(TABLE_SECTION_IDS["lex_dfa_class_ranges_e"]!, 4, lexerData.dfaClassRangesE);
    pushSection(TABLE_SECTION_IDS["lex_dfa_class_ranges_c"]!, 4, lexerData.dfaClassRangesC);
    pushSection(TABLE_SECTION_IDS["lex_dfa_table"]!, 4, lexerData.dfaTable);
    pushSection(TABLE_SECTION_IDS["lex_dfa_accept_offsets"]!, 4, lexerData.dfaAcceptOffsets);
    pushSection(TABLE_SECTION_IDS["lex_dfa_accept_data"]!, 2, lexerData.dfaAcceptData);
    pushSection(TABLE_SECTION_IDS["lex_kw_len_start"]!, 4, lexerData.kwLenStart);
    pushSection(TABLE_SECTION_IDS["lex_kw_len_end"]!, 4, lexerData.kwLenEnd);
    pushSection(TABLE_SECTION_IDS["lex_kw_token_id"]!, 2, lexerData.kwTokenId);
    pushSection(TABLE_SECTION_IDS["lex_kw_cp_offset"]!, 4, lexerData.kwCpOffset);
    pushSection(TABLE_SECTION_IDS["lex_kw_cp_len"]!, 2, lexerData.kwCpLen);
    pushSection(TABLE_SECTION_IDS["lex_kw_code_points"]!, 4, lexerData.kwCodePoints);
    pushSection(TABLE_SECTION_IDS["lex_rk_len_start"]!, 4, lexerData.rkLenStart);
    pushSection(TABLE_SECTION_IDS["lex_rk_len_end"]!, 4, lexerData.rkLenEnd);
    pushSection(TABLE_SECTION_IDS["lex_rk_token_id"]!, 2, lexerData.rkTokenId);
    pushSection(TABLE_SECTION_IDS["lex_rk_is_global"]!, 1, lexerData.rkIsGlobal);
    pushSection(TABLE_SECTION_IDS["lex_rk_cp_offset"]!, 4, lexerData.rkCpOffset);
    pushSection(TABLE_SECTION_IDS["lex_rk_cp_len"]!, 2, lexerData.rkCpLen);
    pushSection(TABLE_SECTION_IDS["lex_rk_code_points"]!, 4, lexerData.rkCodePoints);
    pushSection(TABLE_SECTION_IDS["lex_mwk_data"]!, 4, lexerData.mwkData);
    pushSection(TABLE_SECTION_IDS["lex_mwk_code_points"]!, 4, lexerData.mwkCodePoints);
  }

  if (tggBytecode && tggBytecode.bytes.length > 0) {
    flags |= 2;
    sections.push({
      id: TABLE_SECTION_IDS["tgg_bytecode"]!,
      width: 1,
      elemCount: tggBytecode.bytes.length,
      payloadBytes: tggBytecode.bytes,
    });
  }

  const dirBytes = sections.length * MSTB_DIR_ENTRY_BYTES;
  let cursor = (MSTB_HEADER_BYTES + dirBytes + 7) & ~7;
  const placements: Array<{ sec: BlobSection; dataOffset: number }> = [];
  for (const sec of sections) {
    // Store 4-byte i32 elemCount at cursor + 4 so dataOffset = cursor + 8 is 8-byte aligned.
    const dataOffset = cursor + 8;
    placements.push({ sec, dataOffset });
    cursor = (dataOffset + sec.payloadBytes.length + 7) & ~7;
  }

  const out = new Uint8Array(cursor);
  const dv = new DataView(out.buffer);
  const s = parserTables.scalars;
  dv.setUint32(0, MSTB_MAGIC, true);
  dv.setUint32(4, MSTB_VERSION, true);
  dv.setUint32(8, flags >>> 0, true);
  dv.setUint32(12, sections.length, true);
  dv.setUint32(16, s.maxTerminalId >>> 0, true);
  dv.setUint32(20, s.maxSymbolId >>> 0, true);
  dv.setUint32(24, s.startSymbolId >>> 0, true);
  dv.setUint32(28, s.maxFieldCursorDepth >>> 0, true);
  dv.setUint32(32, s.numStates >>> 0, true);
  dv.setUint32(36, s.numProductions >>> 0, true);
  dv.setUint32(40, s.eofTokenId >>> 0, true);
  dv.setUint32(44, (s.languageHookId ?? 0) >>> 0, true);

  for (let i = 0; i < placements.length; i++) {
    const { sec, dataOffset } = placements[i]!;
    const dirOff = MSTB_HEADER_BYTES + i * MSTB_DIR_ENTRY_BYTES;
    dv.setUint32(dirOff + 0, sec.id >>> 0, true);
    dv.setUint32(dirOff + 4, dataOffset >>> 0, true);
    dv.setUint32(dirOff + 8, sec.elemCount >>> 0, true);
    dv.setUint32(dirOff + 12, sec.width >>> 0, true);

    dv.setInt32(dataOffset - 4, sec.elemCount | 0, true);
    out.set(sec.payloadBytes, dataOffset);
  }

  return out;
}
