// SPDX-License-Identifier: AGPL-3.0-or-later

/* eslint-disable */
import {
  ensureInputBuffer as _ensureInputBuffer,
  getInputBuffer as _getInputBuffer,
  allocNode,
  atomicChunkAlloc,
  atomicChunkFree,
  allocGen0,
  FLAG_GC_MARK,
  FLAG_INVISIBLE,
  FLAG_IS_LIST,
  FLAG_LIST_BOUNDARY,
  FLAG_HAS_ERROR,
  FLAG_IS_INSERTED,
  FLAG_LSP_VISITED,
  getNodeByteLength,
  getNodeEnvHash,
  getNodeFirstChild,
  getNodeFlags,
  getNodeNextSibling,
  getNodePadding,
  getNodeLeadingPad,
  getNodeType,
  initArena,
  resetGeneration,
  S,
  setFirstChild,
  setNextSibling,
  setNodeByteLength,
  setNodeFlags,
  setNodePadding,
} from "../arena";
import { ChunkedUint32Array, UnmanagedInt32Array, UnmanagedUint32Array, UnmanagedUint16Array, UnmanagedUint8Array, createChunkedUint32Array } from "../core/array";
import { initQueryArena, resetQueryArena, clearDiagnostics } from "../graph";
import {
  action_data as _action_data,
  action_offsets as _action_offsets,
  action_entry_offsets as _action_entry_offsets,
  action_entry_data as _action_entry_data,
  action_disp_base as _action_disp_base,
  action_disp_check as _action_disp_check,
  action_disp_val as _action_disp_val,
  action_multi_offsets as _action_multi_offsets,
  pure_reduce_la_row as _pure_reduce_la_row,
  pure_reduce_la_bits as _pure_reduce_la_bits,
  token_bracket_deltas as _token_bracket_deltas,
  open_bracket_chars as _open_bracket_chars,
  close_bracket_chars as _close_bracket_chars,
  alias_data as _alias_data,
  goto_data as _goto_data,
  goto_offsets as _goto_offsets,
  goto_disp_base as _goto_disp_base,
  goto_disp_check as _goto_disp_check,
  goto_disp_val as _goto_disp_val,
  mrd_data as _mrd_data,
  prod_aliases as _prod_aliases,
  prod_dynamic_prec as _prod_dynamic_prec,
  prod_is_invisible as _prod_is_invisible,
  prod_is_list as _prod_is_list,
  prod_lengths as _prod_lengths,
  prod_lhs as _prod_lhs,
  prod_right_offsets as _prod_right_offsets,
  prod_right_symbols as _prod_right_symbols,
  token_insert_costs as _token_insert_costs,
  type_is_structural as _type_is_structural,
  token_delete_costs as _token_delete_costs,
  token_is_word as _token_is_word,
  reachability_matrix as _reachability_matrix,
  precomputed_repairs_row as _precomputed_repairs_row,
  precomputed_repairs as _precomputed_repairs,
  precomputed_nt_repairs_row as _precomputed_nt_repairs_row,
  precomputed_nt_repairs as _precomputed_nt_repairs,
  token_string_offsets as _token_string_offsets,
  token_string_bytes as _token_string_bytes,
  type_fields as _type_fields,
  type_field_data as _type_field_data,
  type_is_list as _type_is_list,
  type_semantics as _type_semantics,
  expected_tokens,
  currentScannerState,
  initExtras,
  inputLength,
  is_extra_token,
  invokeLexer,
  MAX_SYMBOL_ID,
  MAX_TERMINAL_ID,
  START_SYMBOL_ID,
  MAX_FIELD_CURSOR_DEPTH,
  lexLen,
  lexPos,
  setCurrentScannerState,
  setLexLen,
  setLexPos,
  setSrcLexPos,
  srcLexPos,
} from "../parser";
import { ParseHead, activeHeadsCount, t_activeHeads, resetFrontierSummary, t_activeSummary, t_nextSummary, globalCursorDepth, cursorNodeStack } from "./gss";
export function getInputBuffer(): usize {
  return _getInputBuffer();
}

export function ensureInputBuffer(size: u32): usize {
  return _ensureInputBuffer(size);
}

export let globalSearchIterations: u32 = 0;
export function getSearchIterations(): u32 {
  return globalSearchIterations;
}


/**
 * Zero-allocation static wrapper for baked WASM memory tables.
 * Used to directly read arrays exported by the `wabt` C-backend without instantiating Array objects.
 */
@unmanaged
class StaticTable {
  /** Reads a 32-bit integer at the given logical index. */
  @inline @operator("[]") get(index: i32): i32 {
    let ptr = changetype<usize>(this);
    if (ptr < 4) return 0;
    let len = load<i32>(ptr - 4);
    if (index < 0 || index >= len) {
      return 0;
    }
    return load<i32>(ptr + ((index as usize) << 2));
  }
  /** Retrieves the encoded array length from the preceding 4-byte header. */
  @inline get length(): i32 {
    let ptr = changetype<usize>(this);
    if (ptr < 4) return 0;
    return load<i32>(ptr - 4);
  }
}

/**
 * Zero-allocation static wrapper for baked 16-bit unsigned integer WASM memory tables.
 * Preceded by a 4-byte `i32` element-count header at `ptr - 4`.
 */
@unmanaged
class StaticU16Table {
  /** Reads a 16-bit unsigned integer at the given logical index. */
  @inline @operator("[]") get(index: i32): i32 {
    let ptr = changetype<usize>(this);
    if (ptr < 4) return 0;
    let len = load<i32>(ptr - 4);
    if (index < 0 || index >= len) {
      return 0;
    }
    return load<u16>(ptr + ((index as usize) << 1)) as i32;
  }
  /** Retrieves the encoded array length from the preceding 4-byte header. */
  @inline get length(): i32 {
    let ptr = changetype<usize>(this);
    if (ptr < 4) return 0;
    return load<i32>(ptr - 4);
  }
}

/**
 * Zero-allocation static wrapper for baked 8-bit unsigned byte WASM memory tables.
 * Preceded by a 4-byte `i32` element-count header at `ptr - 4`.
 */
@unmanaged
class StaticByteTable {
  /** Reads an 8-bit unsigned integer at the given logical index. */
  @inline @operator("[]") get(index: i32): i32 {
    let ptr = changetype<usize>(this);
    if (ptr < 4) return 0;
    let len = load<i32>(ptr - 4);
    if (index < 0 || index >= len) {
      return 0;
    }
    return load<u8>(ptr + (index as usize)) as i32;
  }
  /** Retrieves the encoded array length from the preceding 4-byte header. */
  @inline get length(): i32 {
    let ptr = changetype<usize>(this);
    if (ptr < 4) return 0;
    return load<i32>(ptr - 4);
  }
}

/** Per-state start index into `action_data` (`stateId -> offset`, or `-1` if empty). */
export let action_offsets: StaticTable = changetype<StaticTable>(0);
/** Flattened per-state action lookup entries (`u16`): `[entryCount, symId_0, actCount_0, type, target, ...]`. */
export let action_data: StaticU16Table = changetype<StaticU16Table>(0);
/** Legacy/auxiliary index table mapping action cells into `action_entry_data`. */
export let action_entry_offsets: StaticTable = changetype<StaticTable>(0);
/** Packed GLR action lists: `[actCount, actType_0, actTarget_0, ...]`. */
export let action_entry_data: StaticTable = changetype<StaticTable>(0);
/** Tarjan-Yao O(1) row-displacement ACTION table base offsets (`stateId -> offset`, or `-1`). */
export let action_disp_base: StaticTable = changetype<StaticTable>(0);
/** Tarjan-Yao O(1) row-displacement ACTION table state verification array (`u16`, sentinel `0xFFFF`). */
export let action_disp_check: StaticU16Table = changetype<StaticU16Table>(0);
/** Tarjan-Yao O(1) row-displacement ACTION table tagged values (`u16`: `<0xc000` inline `(type<<14)|target`, `>=0xc000` index into `action_multi_offsets`, `0xffff` empty). */
export let action_disp_val: StaticU16Table = changetype<StaticU16Table>(0);
/** Offsets into `action_data` for multi-action GLR cells (`0xc000 | idx` in `action_disp_val`). */
export let action_multi_offsets: StaticTable = changetype<StaticTable>(0);
/** State-to-unique-row mapping (`0xffff` if not folded) for lossless pure-reduce lookahead bitsets. */
export let pure_reduce_la_row: StaticU16Table = changetype<StaticU16Table>(0);
/** Deduplicated exact lookahead bitsets for lossless pure-reduce states. */
export let pure_reduce_la_bits: StaticByteTable = changetype<StaticByteTable>(0);
/** Net bracket nesting depth delta (`+1` open, `-1` close, `0` neutral) per terminal token ID. */
export let token_bracket_deltas: StaticTable = changetype<StaticTable>(0);
/** ASCII/Unicode code points of opening delimiter tokens (e.g., `(`, `[`, `{`). */
export let open_bracket_chars: StaticTable = changetype<StaticTable>(0);
/** Matching closing delimiter code points parallel to `open_bracket_chars` (e.g., `)`, `]`, `}`). */
export let close_bracket_chars: StaticTable = changetype<StaticTable>(0);
/** Per-state start index into `goto_data` (`stateId -> offset`, or `-1` if no GOTO transitions). */
export let goto_offsets: StaticTable = changetype<StaticTable>(0);
/** Sorted per-state non-terminal GOTO transitions: `[gCount, nonTermId_0, targetState_0, ...]`. */
export let goto_data: StaticTable = changetype<StaticTable>(0);
/** Tarjan-Yao O(1) row-displacement GOTO table base offsets (`stateId -> offset`, or `-1`). */
export let goto_disp_base: StaticTable = changetype<StaticTable>(0);
/** Tarjan-Yao O(1) row-displacement GOTO table state verification array (`u16`, sentinel `0xFFFF`). */
export let goto_disp_check: StaticU16Table = changetype<StaticU16Table>(0);
/** Tarjan-Yao O(1) row-displacement GOTO table target state values (`u16`, sentinel `0xFFFF`). */
export let goto_disp_val: StaticU16Table = changetype<StaticU16Table>(0);
/** Minimum Reduction Distance (MRD) byte matrix used by minimum-distance error recovery. */
export let mrd_data: StaticByteTable = changetype<StaticByteTable>(0);
/** Per-terminal insertion penalty cost used during single/multi-token error repair. */
export let token_insert_costs: StaticByteTable = changetype<StaticByteTable>(0);
/** Boolean byte table (`1` = declared structural scope rule penalized on stack unwind). */
export let type_is_structural: StaticByteTable = changetype<StaticByteTable>(0);
/** Per-terminal deletion penalty cost (`u16`) used during panic/error recovery. */
export let token_delete_costs: StaticU16Table = changetype<StaticU16Table>(0);
/** Boolean byte table (`1` = identifier/keyword word token, `0` = punctuation/operator). */
export let token_is_word: StaticByteTable = changetype<StaticByteTable>(0);
/** Bit-packed 0-distance terminal reachability matrix (`state * (MAX_TERMINAL_ID + 1) + tok`). */
export let reachability_matrix: StaticByteTable = changetype<StaticByteTable>(0);
/** State-to-unique-row mapping for `precomputed_repairs`. */
export let precomputed_repairs_row: StaticU16Table = changetype<StaticU16Table>(0);
/** Precomputed minimum-cost terminal repair per `(uniqueRow, lookahead)` pair. */
export let precomputed_repairs: StaticU16Table = changetype<StaticU16Table>(0);
/** State-to-unique-row mapping for `precomputed_nt_repairs`. */
export let precomputed_nt_repairs_row: StaticU16Table = changetype<StaticU16Table>(0);
/** Precomputed distance-0 non-terminal placeholder (`GOTO`) repair per `(uniqueRow, lookahead)` pair. */
export let precomputed_nt_repairs: StaticU16Table = changetype<StaticU16Table>(0);
/** Per-token start offset into `token_string_bytes` for human-readable token names. */
export let token_string_offsets: StaticTable = changetype<StaticTable>(0);
/** UTF-8 byte pool of human-readable terminal/non-terminal symbol names for diagnostics. */
export let token_string_bytes: StaticTable = changetype<StaticTable>(0);

/** Number of RHS symbols for each grammar production ID (`prodId -> length`). */
export let prod_lengths: StaticByteTable = changetype<StaticByteTable>(0);
/** Per-production start index into `prod_right_symbols`. */
export let prod_right_offsets: StaticTable = changetype<StaticTable>(0);
/** Flattened array of RHS symbol IDs across all grammar productions. */
export let prod_right_symbols: StaticU16Table = changetype<StaticU16Table>(0);
/** LHS non-terminal symbol/node-type ID produced by each production (`prodId -> lhsSymId`). */
export let prod_lhs: StaticU16Table = changetype<StaticU16Table>(0);
/** Flag byte (`1` if synthetic `_`-prefixed rule whose node is elided/inlined on reduce). */
export let prod_is_invisible: StaticByteTable = changetype<StaticByteTable>(0);
/** Flag byte (`1` if left-recursive list spine production flattened into $O(1)$ list children). */
export let prod_is_list: StaticByteTable = changetype<StaticByteTable>(0);
/** Dynamic precedence score (`prec.dynamic`) associated with each production ID. */
export let prod_dynamic_prec: StaticTable = changetype<StaticTable>(0);
/** Per-production start offset into `alias_data` (`-1` if no child aliases). */
export let prod_aliases: StaticTable = changetype<StaticTable>(0);
/** Flattened child-index to alias-type-ID mappings (`[aliasCount, childIdx_0, aliasType_0, ...]`). */
export let alias_data: StaticTable = changetype<StaticTable>(0);
/** Per-node-type start offset into `type_field_data` (`nodeType -> offset`, or `-1` if no named fields). */
export let type_fields: StaticTable = changetype<StaticTable>(0);
/**
 * Flattened named-field descriptor table decoded by `FieldCursor`:
 * `[fieldCount, fieldId, entryCount, childIndex | (isSynthetic ? 0x8000 : 0), expectedType, ...]`.
 */
export let type_field_data: StaticTable = changetype<StaticTable>(0);
/** Flag byte per node type (`1` if the node type represents a repeatable list). */
export let type_is_list: StaticByteTable = changetype<StaticByteTable>(0);

export let tablesLoadedFromBlob: bool = false;
export function markTablesLoadedFromBlob(): void {
  tablesLoadedFromBlob = true;
}

/** Binds all module-level `StaticTable` / `StaticU16Table` / `StaticByteTable` views to the grammar's baked memory pointers. */
export function initStaticTables(): void {
  if (tablesLoadedFromBlob) return;
  action_offsets = changetype<StaticTable>(_action_offsets);
  action_data = changetype<StaticU16Table>(_action_data);
  action_entry_offsets = changetype<StaticTable>(_action_entry_offsets);
  action_entry_data = changetype<StaticTable>(_action_entry_data);
  action_disp_base = changetype<StaticTable>(_action_disp_base);
  action_disp_check = changetype<StaticU16Table>(_action_disp_check);
  action_disp_val = changetype<StaticU16Table>(_action_disp_val);
  action_multi_offsets = changetype<StaticTable>(_action_multi_offsets);
  pure_reduce_la_row = changetype<StaticU16Table>(_pure_reduce_la_row);
  pure_reduce_la_bits = changetype<StaticByteTable>(_pure_reduce_la_bits);
  token_bracket_deltas = changetype<StaticTable>(_token_bracket_deltas);
  open_bracket_chars = changetype<StaticTable>(_open_bracket_chars);
  close_bracket_chars = changetype<StaticTable>(_close_bracket_chars);
  goto_offsets = changetype<StaticTable>(_goto_offsets);
  goto_data = changetype<StaticTable>(_goto_data);
  goto_disp_base = changetype<StaticTable>(_goto_disp_base);
  goto_disp_check = changetype<StaticU16Table>(_goto_disp_check);
  goto_disp_val = changetype<StaticU16Table>(_goto_disp_val);
  mrd_data = changetype<StaticByteTable>(_mrd_data);
  token_insert_costs = changetype<StaticByteTable>(_token_insert_costs);
  type_is_structural = changetype<StaticByteTable>(_type_is_structural);
  token_delete_costs = changetype<StaticU16Table>(_token_delete_costs);
  token_is_word = changetype<StaticByteTable>(_token_is_word);
  reachability_matrix = changetype<StaticByteTable>(_reachability_matrix);
  precomputed_repairs_row = changetype<StaticU16Table>(_precomputed_repairs_row);
  precomputed_repairs = changetype<StaticU16Table>(_precomputed_repairs);
  precomputed_nt_repairs_row = changetype<StaticU16Table>(_precomputed_nt_repairs_row);
  precomputed_nt_repairs = changetype<StaticU16Table>(_precomputed_nt_repairs);
  token_string_offsets = changetype<StaticTable>(_token_string_offsets);
  token_string_bytes = changetype<StaticTable>(_token_string_bytes);
  prod_lengths = changetype<StaticByteTable>(_prod_lengths);
  prod_right_offsets = changetype<StaticTable>(_prod_right_offsets);
  prod_right_symbols = changetype<StaticU16Table>(_prod_right_symbols);
  prod_lhs = changetype<StaticU16Table>(_prod_lhs);
  prod_is_invisible = changetype<StaticByteTable>(_prod_is_invisible);
  prod_is_list = changetype<StaticByteTable>(_prod_is_list);
  prod_dynamic_prec = changetype<StaticTable>(_prod_dynamic_prec);
  prod_aliases = changetype<StaticTable>(_prod_aliases);
  alias_data = changetype<StaticTable>(_alias_data);
  type_fields = changetype<StaticTable>(_type_fields);
  type_field_data = changetype<StaticTable>(_type_field_data);
  type_is_list = changetype<StaticByteTable>(_type_is_list);
}

/** Binds an individual parser table section pointer decoded from an `"MSTB"` blob. */
export function bindParserTable(sectionId: u32, ptr: usize): void {
  t_stateExpectedCacheCap = 0;
  switch (sectionId) {
    case 1: action_offsets = changetype<StaticTable>(ptr); break;
    case 2: action_data = changetype<StaticU16Table>(ptr); break;
    case 3: action_entry_offsets = changetype<StaticTable>(ptr); break;
    case 4: action_entry_data = changetype<StaticTable>(ptr); break;
    case 5: action_disp_base = changetype<StaticTable>(ptr); break;
    case 6: action_disp_check = changetype<StaticU16Table>(ptr); break;
    case 7: action_disp_val = changetype<StaticU16Table>(ptr); break;
    case 8: action_multi_offsets = changetype<StaticTable>(ptr); break;
    case 9: pure_reduce_la_row = changetype<StaticU16Table>(ptr); break;
    case 10: pure_reduce_la_bits = changetype<StaticByteTable>(ptr); break;
    case 11: token_bracket_deltas = changetype<StaticTable>(ptr); break;
    case 12: open_bracket_chars = changetype<StaticTable>(ptr); break;
    case 13: close_bracket_chars = changetype<StaticTable>(ptr); break;
    case 14: goto_offsets = changetype<StaticTable>(ptr); break;
    case 15: goto_data = changetype<StaticTable>(ptr); break;
    case 16: goto_disp_base = changetype<StaticTable>(ptr); break;
    case 17: goto_disp_check = changetype<StaticU16Table>(ptr); break;
    case 18: goto_disp_val = changetype<StaticU16Table>(ptr); break;
    case 19: mrd_data = changetype<StaticByteTable>(ptr); break;
    case 20: token_insert_costs = changetype<StaticByteTable>(ptr); break;
    case 21: type_is_structural = changetype<StaticByteTable>(ptr); break;
    case 22: token_delete_costs = changetype<StaticU16Table>(ptr); break;
    case 23: token_is_word = changetype<StaticByteTable>(ptr); break;
    case 24: reachability_matrix = changetype<StaticByteTable>(ptr); break;
    case 25: precomputed_repairs_row = changetype<StaticU16Table>(ptr); break;
    case 26: precomputed_repairs = changetype<StaticU16Table>(ptr); break;
    case 27: precomputed_nt_repairs_row = changetype<StaticU16Table>(ptr); break;
    case 28: precomputed_nt_repairs = changetype<StaticU16Table>(ptr); break;
    case 29: token_string_offsets = changetype<StaticTable>(ptr); break;
    case 30: token_string_bytes = changetype<StaticTable>(ptr); break;
    case 31: prod_lengths = changetype<StaticByteTable>(ptr); break;
    case 32: prod_right_offsets = changetype<StaticTable>(ptr); break;
    case 33: prod_right_symbols = changetype<StaticU16Table>(ptr); break;
    case 34: prod_lhs = changetype<StaticU16Table>(ptr); break;
    case 35: prod_is_invisible = changetype<StaticByteTable>(ptr); break;
    case 36: prod_is_list = changetype<StaticByteTable>(ptr); break;
    case 37: prod_dynamic_prec = changetype<StaticTable>(ptr); break;
    case 38: prod_aliases = changetype<StaticTable>(ptr); break;
    case 39: alias_data = changetype<StaticTable>(ptr); break;
    case 40: type_fields = changetype<StaticTable>(ptr); break;
    case 41: type_field_data = changetype<StaticTable>(ptr); break;
    case 42: type_is_list = changetype<StaticByteTable>(ptr); break;
    default: break;
  }
}

/**
 * Checks whether `tok` is reachable at distance 0 from `state` in the bit-packed `reachability_matrix`.
 * Each bit `idx = state * (MAX_TERMINAL_ID + 1) + tok` is 1 iff `tok` is reachable at distance 0.
 */
@inline
export function isReachableZeroDist(state: i32, tok: i32): boolean {
  if (state < 0 || tok <= 0 || tok > MAX_TERMINAL_ID) return false;
  let idx = state * (MAX_TERMINAL_ID + 1) + tok;
  let byteIdx = idx >> 3;
  if (byteIdx < 0 || byteIdx >= reachability_matrix.length) return false;
  return (reachability_matrix[byteIdx] & (1 << (idx & 7))) != 0;
}

/**
 * Looks up the GOTO target state for `(state, lhs)` in `goto_data`.
 * Since `goto_data` entries per state are sorted by `symId`, uses binary search
 * when `gCount > 8` and an early-exiting linear scan for small tables.
 * Returns -1 if no transition exists.
 */
export function lookupGoto(state: i32, lhs: i32): i32 {
  if (changetype<usize>(goto_disp_base) != 0 && state >= 0 && state < goto_disp_base.length && lhs >= 0) {
    let base = goto_disp_base[state];
    if (base < 0) return -1;
    let slot = base + lhs;
    if (slot >= 0 && slot < goto_disp_check.length && goto_disp_check[slot] == state) {
      return goto_disp_val[slot];
    }
    return -1;
  }
  if (goto_offsets.length == 0 || goto_data.length == 0 || state < 0 || state >= goto_offsets.length) return -1;
  let gOffset = goto_offsets[state];
  if (gOffset < 0 || gOffset >= goto_data.length) return -1;
  let gCount = goto_data[gOffset];
  if (gCount <= 0) return -1;
  let base = gOffset + 1;
  if (gCount <= 8) {
    for (let k = 0; k < gCount; k++) {
      let sym = goto_data[base];
      if (sym == lhs) return goto_data[base + 1];
      if (sym > lhs) return -1;
      base += 2;
    }
    return -1;
  }
  let low = 0;
  let high = gCount - 1;
  while (low <= high) {
    let mid = (low + high) >> 1;
    let idx = base + (mid << 1);
    let sym = goto_data[idx];
    if (sym == lhs) {
      return goto_data[idx + 1];
    } else if (sym < lhs) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return -1;
}

/**
 * Updates the 32-bit packed bracket balance hash:
 * - Bits 0..7: nesting depth (0..255, stored in `ASTNode.envHash`).
 * - Bits 8..31: 12-level packed 2-bit bracket-kind stack (`1`, `2`, `3`).
 */
@inline
export function updateBalanceHash(balanceHash: u32, sym: i32): u32 {
  if (sym < 0 || sym >= token_bracket_deltas.length) return balanceHash;
  let d = token_bracket_deltas[sym];
  if (d == 0) return balanceHash;
  let depth: u32 = balanceHash & 0xff;
  let stack: u32 = balanceHash >>> 8;
  if (d > 0) {
    let kind: u32 = (d as u32) & 3;
    if (kind == 0) kind = 1;
    if (depth < 255) depth++;
    stack = ((stack << 2) | kind) & 0x00ffffff;
  } else if (depth > 0) {
    depth--;
    stack = stack >>> 2;
  }
  return (stack << 8) | depth;
}

/** True when `sym` is a closing bracket and there are no open brackets on the stack (extra closer). */
@inline
export function isExtraCloser(balanceHash: u32, sym: i32): bool {
  if (sym < 0 || sym >= token_bracket_deltas.length) return false;
  return token_bracket_deltas[sym] < 0 && (balanceHash & 0xff) == 0;
}

/** True when `sym` is a closing bracket whose kind disagrees with the top open bracket kind. */
@inline
export function isMismatchedCloser(balanceHash: u32, sym: i32): bool {
  if (sym < 0 || sym >= token_bracket_deltas.length) return false;
  let d = token_bracket_deltas[sym];
  if (d >= 0) return false;
  let depth: u32 = balanceHash & 0xff;
  if (depth == 0) return false;
  let closeKind: u32 = ((-d) as u32) & 3;
  if (closeKind == 0) closeKind = 1;
  let topKind: u32 = (balanceHash >>> 8) & 3;
  return topKind != 0 && topKind != closeKind;
}

/** True when `sym` is a closing bracket that matches the top open bracket kind. */
@inline
export function matchesTopBracketKind(balanceHash: u32, sym: i32): bool {
  if (sym < 0 || sym >= token_bracket_deltas.length) return false;
  let d = token_bracket_deltas[sym];
  if (d >= 0) return false;
  let depth: u32 = balanceHash & 0xff;
  if (depth == 0) return false;
  let closeKind: u32 = ((-d) as u32) & 3;
  if (closeKind == 0) closeKind = 1;
  let topKind: u32 = (balanceHash >>> 8) & 3;
  return topKind == closeKind;
}



// GSS Head Structure (Simplified LR stack for this skeleton)


// ----------------------------------------------------------------------------
// Diagnostics & Error Reporting
// ----------------------------------------------------------------------------
/** Number of syntax/semantic errors recorded during the current parse or lint pass. */
export let errorCount: i32 = 0;
/** Start byte offsets for each recorded diagnostic (`0..errorCount - 1`). */
export let t_errorStarts: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
/** End byte offsets for each recorded diagnostic (`0..errorCount - 1`). */
export let t_errorEnds: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
/** Primary diagnostic payload word (e.g., error code or token type) per diagnostic. */
export let t_errorArg0: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
/** Secondary diagnostic argument word per diagnostic. */
export let t_errorArg1: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
/** Tertiary diagnostic argument word per diagnostic. */
export let t_errorArg2: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
/** Quaternary diagnostic argument word per diagnostic. */
export let t_errorArg3: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);

/** Maximum number of diagnostics stored in `t_error*` buffers per pass. */
export const MAX_ERRORS: i32 = 10000;
/** Maximum number of concurrent GLR parse heads maintained in the GSS frontier. */
export const MAX_PARALLEL_HEADS: u32 = 32;
/** Upper bound on tree-cursor stack depth. */
const MAX_CURSOR_DEPTH: i32 = 999999;
/** Sentinel cost representing an unreachable or invalid error-recovery path. */
export const INFINITE_COST: i32 = 999999;
/** Safety limit on upward parent steps during cursor traversal. */
const MAX_UPWARD_STEPS: i32 = 100000;
/** Maximum number of child nodes visited in a single flat list/node scan. */
export const MAX_CHILD_NODES: i32 = 100000;
/** Minimum iteration cap for parser/recovery worklist loops. */
export const MIN_LOOP_LIMIT: u32 = 10000;
/** Default capacity (in elements) of GSS head and scratch buffers. */
export const ARENA_BUFFER_SIZE: i32 = 4096;
/** Maximum lookahead token window inspected during GLR error recovery. */
export const MAX_LOOKAHEAD_DEPTH: i32 = 6;
/** Maximum recursion/stack depth for AST structural helper walks. */
export const MAX_AST_TRAVERSAL_DEPTH: u32 = 100;
/** Multiplier applied to input length to bound total parser loop iterations. */
export const LOOP_MULTIPLIER_LIMIT: u32 = 50;
/** Maximum number of tokens skipped during panic-mode recovery. */
export const MAX_PANIC_SCAN_TOKENS: u32 = 500;

/** Error-recovery cost penalty incurred per unwound GSS stack node. */
export const PENALTY_UNWIND_NODE: i32 = 500;
/** Error-recovery cost penalty incurred per skipped synchronizing token. */
export const PENALTY_SYNC_TOKEN: i32 = 50;

/**
 * Retrieves the start byte offset of a reported syntax error by index.
 */
export function getErrorStart(index: i32): u32 {
  if (index < 0 || index >= errorCount) return 0;
  return t_errorStarts[index];
}

/**
 * Retrieves the end byte offset of a reported syntax error by index.
 */
export function getErrorEnd(index: i32): u32 {
  if (index < 0 || index >= errorCount) return 0;
  return t_errorEnds[index];
}

/**
 * Registers an error span during the parse phase.
 * @param start The absolute byte offset of the syntax error start.
 * @param end The absolute byte offset of the syntax error end.
 */
export function reportGlobalError(start: u32, end: u32, arg0: u32 = 0, arg1: u32 = 0, arg2: u32 = 0, arg3: u32 = 0): void {
  if (changetype<u32>(t_errorStarts) == 0) {
    t_errorStarts = changetype<UnmanagedUint32Array>(atomicChunkAlloc(MAX_ERRORS * 4));
    t_errorEnds = changetype<UnmanagedUint32Array>(atomicChunkAlloc(MAX_ERRORS * 4));
    t_errorArg0 = changetype<UnmanagedUint32Array>(atomicChunkAlloc(MAX_ERRORS * 4));
    t_errorArg1 = changetype<UnmanagedUint32Array>(atomicChunkAlloc(MAX_ERRORS * 4));
    t_errorArg2 = changetype<UnmanagedUint32Array>(atomicChunkAlloc(MAX_ERRORS * 4));
    t_errorArg3 = changetype<UnmanagedUint32Array>(atomicChunkAlloc(MAX_ERRORS * 4));
  }
  if (errorCount < MAX_ERRORS) {
    t_errorStarts[errorCount] = start;
    t_errorEnds[errorCount] = end;
    t_errorArg0[errorCount] = arg0;
    t_errorArg1[errorCount] = arg1;
    t_errorArg2[errorCount] = arg2;
    t_errorArg3[errorCount] = arg3;
    errorCount++;
  }
}

/**
 * Persistent singly-linked list node allocated in Gen 0 arena memory to track
 * speculative syntax diagnostics along individual GSS parse head branches.
 */
@unmanaged
export class DiagnosticNode {
  /** Pointer to the preceding `DiagnosticNode` on this GSS branch (`0` if root). */
  next: u32;
  /** Start byte offset of the diagnostic span. */
  start: u32;
  /** End byte offset of the diagnostic span. */
  end: u32;
  /** Token or syntax kind ID associated with the diagnostic. */
  tokenType: u32;
  /** Primary diagnostic argument word. */
  arg0: u32;
  /** Secondary diagnostic argument word. */
  arg1: u32;
  /** Tertiary diagnostic argument word. */
  arg2: u32;
}

/** Prepends a new `DiagnosticNode` onto a GSS head's persistent diagnostic chain and returns its pointer. */
export function pushDiagnostic(
  tailPtr: u32,
  start: u32,
  end: u32,
  tokenType: u32 = 0,
  arg0: u32 = 0,
  arg1: u32 = 0,
  arg2: u32 = 0
): u32 {
  let node = changetype<DiagnosticNode>(allocGen0(offsetof<DiagnosticNode>()));
  node.next = tailPtr;
  node.start = start;
  node.end = end;
  node.tokenType = tokenType;
  node.arg0 = arg0;
  node.arg1 = arg1;
  node.arg2 = arg2;
  return changetype<u32>(node);
}

/** Materializes the winning GSS head's reversed `DiagnosticNode` chain into the global `t_error*` buffers in source order. */
export function commitDiagnostics(tailPtr: u32): void {
  let count = 0;
  let curr = tailPtr;
  while (curr != 0 && count < MAX_ERRORS) {
    count++;
    curr = changetype<DiagnosticNode>(curr).next;
  }
  
  if (count == 0) return;

  let arr = changetype<UnmanagedUint32Array>(allocGen0(count * 4));
  curr = tailPtr;
  for (let i = count - 1; i >= 0; i--) {
    arr[i] = curr;
    curr = changetype<DiagnosticNode>(curr).next;
  }

  for (let i = 0; i < count; i++) {
    let n = changetype<DiagnosticNode>(arr[i]);
    reportGlobalError(n.start, n.end, n.arg0, n.tokenType, n.arg1, n.arg2);
  }
}

export let t_diagExpectedPool: UnmanagedUint16Array = changetype<UnmanagedUint16Array>(0);
export let t_diagExpectedPoolCapacity: u32 = 0;
export let t_diagExpectedPoolLen: u32 = 0;

let t_diagExpectedBitset: UnmanagedUint8Array = changetype<UnmanagedUint8Array>(0);
let t_diagExpectedBitsetCap: u32 = 0;
let t_diagVisitedStates: UnmanagedUint8Array = changetype<UnmanagedUint8Array>(0);
let t_diagVisitedStatesCap: u32 = 0;
let t_stateExpectedCache: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
let t_stateExpectedCacheCap: u32 = 0;
let g_crawlSawEof: bool = false;

export function getExpectedTokensPoolPtr(): u32 {
  if (changetype<usize>(t_diagExpectedPool) == 0) {
    t_diagExpectedPoolCapacity = 8192;
    let ptr = atomicChunkAlloc(t_diagExpectedPoolCapacity * 2);
    t_diagExpectedPool = changetype<UnmanagedUint16Array>(ptr);
  }
  return changetype<u32>(t_diagExpectedPool);
}

export function getExpectedTokensPoolLen(): u32 {
  return t_diagExpectedPoolLen;
}

export function resetExpectedTokensPool(): void {
  // Static grammar expected-token sets are invariant across parses; keep cache warm.
}

function ensureExpectedPoolCapacity(required: u32): void {
  if (required <= t_diagExpectedPoolCapacity) return;
  let newCap: u32 = t_diagExpectedPoolCapacity == 0 ? 8192 : t_diagExpectedPoolCapacity * 2;
  while (newCap < required) newCap *= 2;
  let oldPtr = changetype<usize>(t_diagExpectedPool);
  let newPtr = atomicChunkAlloc(newCap * 2);
  if (oldPtr != 0) {
    if (t_diagExpectedPoolLen > 0) {
      memory.copy(newPtr, oldPtr, t_diagExpectedPoolLen * 2);
    }
    atomicChunkFree(oldPtr);
  }
  t_diagExpectedPool = changetype<UnmanagedUint16Array>(newPtr);
  t_diagExpectedPoolCapacity = newCap;
}

function crawlStateExpectedTokens(state: i32, depth: i32): void {
  if (depth > 4 || state < 0 || state >= action_offsets.length) return;
  if ((state as u32) < t_diagVisitedStatesCap) {
    let depthCode: u8 = (depth + 1) as u8;
    let prev = t_diagVisitedStates[state];
    if (prev != 0 && prev <= depthCode) return;
    t_diagVisitedStates[state] = depthCode;
  }
  let gOffset = action_offsets[state];
  if (gOffset < 0 || gOffset >= action_data.length) return;
  let actionCount = action_data[gOffset];
  let idx = gOffset + 1;

  for (let j = 0; j < actionCount; j++) {
    let sym = action_data[idx++];
    let actCount = action_data[idx++];
    if (sym == 0) {
      let maxT = (MAX_TERMINAL_ID as i32);
      if (changetype<usize>(pure_reduce_la_row) != 0 && state < pure_reduce_la_row.length && pure_reduce_la_row[state] != 0xffff) {
        let laRow = pure_reduce_la_row[state];
        let eofSlot = maxT + 1;
        let stride = (eofSlot + 8) >> 3;
        let rowBase = laRow * stride;
        if ((pure_reduce_la_bits[rowBase + (eofSlot >> 3)] & (1 << (eofSlot & 7))) != 0) {
          g_crawlSawEof = true;
        }
        for (let s: i32 = 1; s < eofSlot; s++) {
          if ((s as u32) < t_diagExpectedBitsetCap && (pure_reduce_la_bits[rowBase + (s >> 3)] & (1 << (s & 7))) != 0) {
            t_diagExpectedBitset[s] = 1;
          }
        }
      } else {
        g_crawlSawEof = true;
        for (let s: i32 = 1; s <= maxT; s++) {
          if ((s as u32) < t_diagExpectedBitsetCap && isReachableZeroDist(state, s)) {
            t_diagExpectedBitset[s] = 1;
          }
        }
      }
    } else if (sym == TOKEN_EOF) {
      g_crawlSawEof = true;
    } else if (sym > 0 && sym <= (MAX_TERMINAL_ID as i32)) {
      if ((sym as u32) < t_diagExpectedBitsetCap) {
        t_diagExpectedBitset[sym] = 1;
      }
    }
    for (let na = 0; na < actCount; na++) {
      let aType = action_data[idx + na * 2];
      let aTarget = action_data[idx + na * 2 + 1];
      if (aType == ACTION_REDUCE && aTarget >= 0 && aTarget < prod_lhs.length && prod_lengths[aTarget] == 0) {
        let lhs = prod_lhs[aTarget];
        let nextSt = lookupGoto(state, lhs);
        if (nextSt != -1) {
          crawlStateExpectedTokens(nextSt, depth + 1);
        }
      }
    }
    idx += actCount * 2;
  }
}

export function getExpectedTokensForState(state: i32, depth: i32 = 0): u64 {
  if (state < 0 || state >= action_offsets.length) return 0;

  let numStates = action_offsets.length as u32;
  if (changetype<usize>(t_stateExpectedCache) == 0 || t_stateExpectedCacheCap < numStates) {
    t_stateExpectedCacheCap = numStates;
    t_stateExpectedCache = changetype<UnmanagedUint32Array>(atomicChunkAlloc(numStates * 8));
    memory.fill(changetype<usize>(t_stateExpectedCache), 0xff, numStates * 8);
  }
  let cacheIdx = (state as u32) * 2;
  let cachedStart = t_stateExpectedCache[cacheIdx];
  if (cachedStart != 0xffffffff) {
    let cachedCount = t_stateExpectedCache[cacheIdx + 1] & 0x7fffffff;
    return (cachedStart as u64) | ((cachedCount as u64) << 32);
  }

  if (changetype<usize>(t_diagExpectedPool) == 0) {
    t_diagExpectedPoolCapacity = 8192;
    t_diagExpectedPool = changetype<UnmanagedUint16Array>(atomicChunkAlloc(t_diagExpectedPoolCapacity * 2));
  }
  let maxSym = (MAX_TERMINAL_ID as u32) + 1;
  if (changetype<usize>(t_diagExpectedBitset) == 0 || t_diagExpectedBitsetCap < maxSym) {
    t_diagExpectedBitsetCap = maxSym < 2048 ? 2048 : maxSym;
    t_diagExpectedBitset = changetype<UnmanagedUint8Array>(atomicChunkAlloc(t_diagExpectedBitsetCap));
  }
  if (changetype<usize>(t_diagVisitedStates) == 0 || t_diagVisitedStatesCap < numStates) {
    t_diagVisitedStatesCap = numStates < 2048 ? 2048 : numStates;
    t_diagVisitedStates = changetype<UnmanagedUint8Array>(atomicChunkAlloc(t_diagVisitedStatesCap));
  }

  memory.fill(changetype<usize>(t_diagExpectedBitset), 0, maxSym);
  memory.fill(changetype<usize>(t_diagVisitedStates), 0, numStates);
  g_crawlSawEof = false;

  crawlStateExpectedTokens(state, 0);

  ensureExpectedPoolCapacity(t_diagExpectedPoolLen + maxSym);
  let poolStart = t_diagExpectedPoolLen;

  // Pass 1: Words & identifiers first
  for (let s: i32 = 1; s < (maxSym as i32); s++) {
    if (t_diagExpectedBitset[s] == 1) {
      let isWord = token_is_word.length > s && token_is_word[s] == 1;
      if (isWord) {
        t_diagExpectedPool[t_diagExpectedPoolLen++] = s as u16;
      }
    }
  }

  // Pass 2: Delimiters, operators, and symbols
  for (let s: i32 = 1; s < (maxSym as i32); s++) {
    if (t_diagExpectedBitset[s] == 1) {
      let isWord = token_is_word.length > s && token_is_word[s] == 1;
      if (!isWord) {
        t_diagExpectedPool[t_diagExpectedPoolLen++] = s as u16;
      }
    }
  }

  let poolCount = t_diagExpectedPoolLen - poolStart;
  t_stateExpectedCache[cacheIdx] = poolStart;
  t_stateExpectedCache[cacheIdx + 1] = poolCount | (g_crawlSawEof ? 0x80000000 : 0);
  return (poolStart as u64) | ((poolCount as u64) << 32);
}

export function populateStateExpectedTokens(state: i32, expectedTokensPtr: usize): void {
  if (state < 0 || state >= action_offsets.length || expectedTokensPtr == 0) return;
  let packed = getExpectedTokensForState(state, 0);
  let poolStart = (packed & 0xffffffff) as u32;
  let poolCount = (packed >> 32) as u32;
  let rawCount = t_stateExpectedCache[(state as u32) * 2 + 1];
  if ((rawCount & 0x80000000) != 0) {
    store<u8>(expectedTokensPtr + (TOKEN_EOF as usize), 1);
  }
  let poolPtr = changetype<usize>(t_diagExpectedPool);
  for (let i: u32 = 0; i < poolCount; i++) {
    let sym = load<u16>(poolPtr + ((poolStart + i) << 1)) as usize;
    store<u8>(expectedTokensPtr + sym, 1);
  }
}


export const TOKEN_EOF: i32 = 1023;
export const TOKEN_UNKNOWN: i32 = 2047;

export const ACTION_SHIFT: i32 = 0;
export const ACTION_REDUCE: i32 = 1;
export const ACTION_ACCEPT: i32 = 2;

export const NODE_TYPE_ERROR: u16 = 0;

export const CHAR_LBRACE: u8 = 123; // '{'
export const CHAR_RBRACE: u8 = 125; // '}'
export const CHAR_LBRACKET: u8 = 91; // '['
export const CHAR_RBRACKET: u8 = 93; // ']'
export const CHAR_LPAREN: u8 = 40; // '('
export const CHAR_RPAREN: u8 = 41; // ')'

@inline
export function isOpenBracketChar(c: i32): bool {
  if (changetype<usize>(open_bracket_chars) != 0) {
    let len = open_bracket_chars.length;
    for (let i = 0; i < len; i++) {
      if (open_bracket_chars[i] == c) return true;
    }
    return false;
  }
  return c == CHAR_LBRACE || c == CHAR_LBRACKET || c == CHAR_LPAREN;
}

@inline
export function isCloseBracketChar(c: i32): bool {
  if (changetype<usize>(close_bracket_chars) != 0) {
    let len = close_bracket_chars.length;
    for (let i = 0; i < len; i++) {
      if (close_bracket_chars[i] == c) return true;
    }
    return false;
  }
  return c == CHAR_RBRACE || c == CHAR_RBRACKET || c == CHAR_RPAREN;
}

export const LIST_MAX_CHILDREN: i32 = 21;
export const LIST_SPLIT_POINT: i32 = 11;

// ----------------------------------------------------------------------------
// Async Preprocessor & Token Buffer
// ----------------------------------------------------------------------------

/** Token ID signaling the parser to suspend execution and yield to the host environment. */
export const TOKEN_SUSPEND: i32 = 0x7fffffff;
export let isSuspended: boolean = false;

export function abortSuspend(): void {
  isSuspended = false;
}

// ----------------------------------------------------------------------------
// GSS Logic Extracted to gss.ts
// ----------------------------------------------------------------------------
export {
  t_activeHeads,
  activeHeadsCount,
  pushActiveHead,
  ParseHead,
  allocParseHead,
  initGlobalCursor
} from "./gss";

@external("engine", "debugLog")
export declare function debugLog(cat: i32, val1: i32, val2: i32, val3: i32): void;
export let globalBestDyingHead: u32 = 0;
export let globalToken: i32 = -1;

// ----------------------------------------------------------------------------
// GLR Execution Context

export const MODE_LR: i32 = 0;
export const MODE_GLR: i32 = 1;
export let currentParserMode: i32 = 0;
export let configEnableBranchA1: boolean = true;
export let configEnableBranchB: boolean = true;
export let configEnableBranchC: boolean = true;
export let configEnableIslandMode: boolean = true;
export let configEnableMultiFile: boolean = false;

export function lsp_setConfigEnableMultiFile(val: boolean): void {
  configEnableMultiFile = val;
}

export let t_lrStateStack: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);
export let t_lrNodeStack: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);
export let t_lrScannerStack: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);
export let t_lrBalanceStack: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);
export let lrStackDepth: i32 = 0;
export const MAX_LR_STACK_DEPTH: i32 = 65536;
export let tempActions: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);




export let t_globalChildNodes: UnmanagedInt32Array = changetype<UnmanagedInt32Array>(0);
export let t_globalChildren: UnmanagedInt32Array = changetype<UnmanagedInt32Array>(0);

export let globalIsCatastrophic: boolean = false;
/** Returns true if the parser encountered an unrecoverable syntax error. */
export function lsp_isCatastrophicError(): boolean {
  return globalIsCatastrophic;
}



/**
 * A bitmap of tokens that are valid transitions from the current active GLR heads.
 * Used by the language server for auto-completion triggering.
 */
export { expected_tokens };

/**
 * Computes the union of all valid next tokens across all currently active GSS heads.
 * Scans the action table for each active head's state.
 */

// Pre-allocated buffer for REDUCE child collection (avoids per-reduction GC allocation)
export let t_globalReduceCollected: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);


export let globalLoopIterations = 0;

/** Retrieves the total number of LR state transitions evaluated in the last parse. */
export function getLoopIterations(): u32 {
  return globalLoopIterations;
}

export let p_elidableWrapperSym: usize = 0;
export let elidableWrapperSymCount: i32 = 0;

/**
 * Precomputes which symbol IDs are provably safe to elide when reduced by a single-child
 * invisible `_` wrapper rule (non-list, non-root, no field table entries, never expected by fields,
 * and no `type_semantics` token metadata).
 */
export function initElidableWrappers(): void {
  let symCount: i32 = MAX_SYMBOL_ID + 1;
  if (symCount <= 0) {
    elidableWrapperSymCount = 0;
    return;
  }
  if (p_elidableWrapperSym == 0 || symCount > elidableWrapperSymCount) {
    let cap: u32 = <u32>symCount < 256 ? 256 : <u32>symCount;
    p_elidableWrapperSym = atomicChunkAlloc(cap);
    elidableWrapperSymCount = <i32>cap;
  }
  memory.fill(p_elidableWrapperSym, 1, <usize>symCount);
  store<u8>(p_elidableWrapperSym, 0);
  if (START_SYMBOL_ID >= 0 && START_SYMBOL_ID < symCount) {
    store<u8>(p_elidableWrapperSym + <usize>START_SYMBOL_ID, 0);
  }
  if (changetype<usize>(type_is_list) >= 4) {
    let tilLen = type_is_list.length;
    let limit = symCount < tilLen ? symCount : tilLen;
    for (let s = 0; s < limit; s++) {
      if (type_is_list[s] != 0) store<u8>(p_elidableWrapperSym + <usize>s, 0);
    }
  }
  let tsPtr = changetype<usize>(_type_semantics);
  if (tsPtr >= 4) {
    let tsLen = load<i32>(tsPtr - 4);
    let limit = symCount < tsLen ? symCount : tsLen;
    for (let s = 0; s < limit; s++) {
      if (load<i32>(tsPtr + ((s as usize) << 2)) >= 0) {
        store<u8>(p_elidableWrapperSym + <usize>s, 0);
      }
    }
  }
  if (changetype<usize>(type_fields) >= 4 && changetype<usize>(type_field_data) >= 4) {
    let tfLen = type_fields.length;
    let tfdLen = type_field_data.length;
    let limit = symCount < tfLen ? symCount : tfLen;
    for (let s = 0; s < limit; s++) {
      let off = type_fields[s];
      if (off >= 0 && off < tfdLen) {
        store<u8>(p_elidableWrapperSym + <usize>s, 0);
        let fCount = type_field_data[off];
        let cur = off + 1;
        for (let f = 0; f < fCount && cur + 1 < tfdLen; f++) {
          let iCount = type_field_data[cur + 1];
          let idxPtr = cur + 2;
          for (let j = 0; j < iCount && idxPtr + 1 < tfdLen; j++) {
            let expType = type_field_data[idxPtr + 1];
            if (expType > 0 && expType < symCount) {
              store<u8>(p_elidableWrapperSym + <usize>expType, 0);
            }
            idxPtr += 2;
          }
          cur += 2 + iCount * 2;
        }
      }
    }
  }
}

/** Bootstraps the WASM memory arena with the requested byte capacity (default 96MB). */
export function initCompiler(): void {
  initStaticTables();
  const ARENA_SIZE = 96 * 1024 * 1024;
  initArena(ARENA_SIZE);
  initExtras();
  initElidableWrappers();
}

/**
 * Explores the LR state machine forward (depth-first) to determine if a specific token
 * can be legally shifted from a given state without encountering an error.
 * Used exclusively for lookahead during error recovery branch pruning.
 *
 * @param head The parse head from which to explore.
 * @param state The current LR state.
 * @param tok The token to test acceptance for.
 * @param depth Recursion limit (prevents infinite loop on cyclic epsilon reductions).
 * @returns True if the token is accepted (SHIFT or ACCEPT action found).
 */


export let lastIterCount = 0;
export let lastBestCost = 0;
export let lastMaxHeads = 0;

/**
 * Tree-sitter-style trailing error wrapping.
 * If the accepted node does not span the full input, the remaining unparsed
 * bytes are wrapped in a NODE_TYPE_ERROR node and appended as a child to the
 * accepted node, extending its length to cover the input.
 *
 * @param acceptedNode The accepted AST root.
 * @returns The original acceptedNode if it covers the whole input,
 *          or a new cloned root with the trailing ERROR appended.
 */

/**
 * The main entrypoint for the GLR/LR(1) parser.
 * Executes incrementally by attempting to reuse nodes from the `oldTree` outside of the edit bounds.
 *
 * @param oldTree Pointer to the root of the previous parse tree (0 if first parse).
 * @param editStart The absolute byte offset where the user's text edit began.
 * @param editOldEnd The absolute byte offset where the old text ended before replacement.
 * @param editNewEnd The absolute byte offset of the new total input length.
 * @returns A pointer to the newly allocated AST root node.
 */
export function testEntry(): void {
}


export function resetParser(): void {
  resetGeneration(1);
  resetGeneration(0);
  activeHeadsCount = 0;
  lexPos = 0;
  lexLen = 0;
  errorCount = 0;
  resetExpectedTokensPool();
  resetCursorPool();
  resetFrontierSummary(t_activeSummary);
  resetFrontierSummary(t_nextSummary);
}

export function getActiveHeadsCount(): u32 {
  return activeHeadsCount;
}

export function getBestErrorCost(): u32 {
  let activeHeadsTrimCount = activeHeadsCount;
  if (activeHeadsTrimCount > 0) {
    let bestCost = INFINITE_COST;
    for (let i: u32 = 0; i < activeHeadsTrimCount; i++) {
      let ah = changetype<ParseHead>(t_activeHeads[i]);
      if (ah.errorCost < bestCost) bestCost = ah.errorCost;
    }
    return bestCost;
  }
  return 0;
}

import { FieldCursor, resetCursorPool } from "./engine-cursors";
export {
  FieldCursor,
  resetCursorPool,
  getChildrenByFieldId,
  releaseFieldCursor,
  fieldCursorNext,
  getChildByFieldId,
  getFieldIdForChild,
  getDirectFieldIdForChild,
  lintRunGeneration,
  setAncestorCacheEnabled,
  AncestorCursor,
  getAncestors,
  releaseAncestorCursor,
  DescendantCursor,
  getDescendants,
  releaseDescendantCursor,
  SemanticCursor,
  getSemanticChildren,
  releaseSemanticCursor,
  getPathTokens,
} from "./engine-cursors";


import { inputLength, setInputLength, inputEncoding, setInputEncoding, MAX_TERMINAL_ID, START_SYMBOL_ID, logInt } from "../parser";
export { inputLength, setInputLength, inputEncoding, setInputEncoding, MAX_TERMINAL_ID, START_SYMBOL_ID, getNodeLeadingPad };



export function lsp_setInputLength(len: u32): void {
  setInputLength(len);
}
export function lsp_setInputEncoding(encoding: u8): void {
  setInputEncoding(encoding);
}
export function lsp_getInputEncoding(): u8 {
  return inputEncoding;
}
export function lsp_isCharOffsetKernel(): u32 {
  return 1;
}
export function lsp_getNodeLeadingPad(ptr: u32): u32 {
  return getNodeLeadingPad(ptr);
}





