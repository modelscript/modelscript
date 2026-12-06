// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  ParseHead,
  allocParseHead,
  pushActiveHead,
  pushNextHead,
  t_activeHeads,
  activeHeadsCount,
  GssEdge,
  t_nextSummary,
  g_expectedVersion,
} from "./gss";
import { logInt } from "../parser";
import {
  pushDiagnostic,
  MAX_CHILD_NODES,
  t_globalChildNodes,
  MAX_TERMINAL_ID,
  action_offsets,
  action_data,
  goto_offsets,
  goto_data,
  mrd_data,
  ACTION_SHIFT,
  ACTION_REDUCE,
  ACTION_ACCEPT,
  NODE_TYPE_ERROR,
  lookupGoto,
  isReachableZeroDist,
  prod_lengths,
  prod_lhs,
  inputLength,
  token_insert_costs,
  type_is_structural,
  token_delete_costs,
  token_bracket_deltas,
  updateBalanceHash,
  isExtraCloser,
  isMismatchedCloser,
  matchesTopBracketKind,
  token_is_word,
  precomputed_repairs,
  precomputed_nt_repairs,
  token_string_offsets,
  token_string_bytes,
  prod_is_list,
  getExpectedTokensForState,
  debugLog,
} from "./engine";
import { stateCanAccept, cloneNodeShallow, peekNextTokenInState, lastPeekedTokenLen, lastPeekedTokenEnd, fixNodeLength, lookupActions, lookupActionTagged, getRightmostLeafSpan } from "./parser-loop";
import { isDeferredNode } from "./loop/loop-deferred";
import { materializeDeferred } from "./loop/loop-glr-actions";
import {
  getNodePadding,
  setNodePadding,
  getNodeLeadingPad,
  getNodeByteLength,
  setFirstChild,
  setNextSibling,
  getNodeFirstChild,
  getNodeNextSibling,
  ast_appendChild,
  getNodeType,
  allocNode,
  setNodeByteLength,
  FLAG_IS_INSERTED,
  FLAG_HAS_ERROR,
  FLAG_IS_LIST,
  FLAG_INVISIBLE,
  getNodeFlags,
  setNodeFlags,
  allocGen0,
} from "../arena";
import {
  MAX_SUMMARY_DEPTH,
  MAX_COST_DIFFERENCE,
  MAX_LOCAL_EDITS,
  MAX_LOCAL_EXPANSIONS,
  MAX_LOCAL_NODES,
  LOCAL_CONFIRM_SHIFTS,
  MAX_EOF_COMPLETIONS,
} from "./recovery-config";
import {
  lexPos,
  lexLen,
  srcLexPos,
  currentScannerState,
  invokeLexer,
  is_extra_token,
  TOKEN_EOF,
  TOKEN_UNKNOWN,
  peekChar,
  peekCharLen,
  inputEncoding,
} from "../parser";

// Recovery fix: swapped costs so insertion (less destructive) is cheaper than deletion
export const ERROR_COST_PER_SKIPPED_TREE: i32 = 110;
export const ERROR_COST_PER_MISSING_TREE: i32 = 100;
export const ERROR_COST_PER_SKIPPED_CHAR: i32 = 1;
export const PENALTY_DELETE_NEWLINE_CROSS: i32 = 5000;
export const PENALTY_DELETE_LINE_END_DANGLING: i32 = 100;
export const PENALTY_STRUCTURAL_UNWIND: i32 = 800;
export const PENALTY_DELETE_CLOSE_BRACKET: i32 = 400;

// ----------------------------------------------------------------------------
// 4-Slot Unmanaged Recovery Lookahead Cache (cleared on frontier advance)
// ----------------------------------------------------------------------------
const REC_CACHE_SIZE: i32 = 4;
const recCachePos = new StaticArray<u32>(REC_CACHE_SIZE);
const recCacheState = new StaticArray<i32>(REC_CACHE_SIZE);
const recCacheVer = new StaticArray<u32>(REC_CACHE_SIZE);
const recCacheTok = new StaticArray<i32>(REC_CACHE_SIZE);
const recCacheLen = new StaticArray<u32>(REC_CACHE_SIZE);
const recCacheEnd = new StaticArray<u32>(REC_CACHE_SIZE);
let recCacheValidMask: u32 = 0;
let recCacheNextSlot: i32 = 0;
let recLastPeekLen: u32 = 0;
export let recLastPeekEnd: u32 = 0;

/** Invalidates the 4-slot recovery lookahead cache in O(1) when the frontier moves. */
export function resetRecoveryLookaheadCache(): void {
  recCacheValidMask = 0;
  recCacheNextSlot = 0;
}

/**
 * Memoized wrapper around `peekNextTokenInState` keyed by `(pos, state, g_expectedVersion)`.
 * Stores matched token length and end offset in `recLastPeekLen` / `recLastPeekEnd`.
 */
export function cachedPeekNextTokenInState(pos: u32, state: i32): i32 {
  let ver = g_expectedVersion;
  for (let i: i32 = 0; i < REC_CACHE_SIZE; i++) {
    if ((recCacheValidMask & (1 << i)) != 0) {
      if (unchecked(recCachePos[i]) == pos && unchecked(recCacheState[i]) == state && unchecked(recCacheVer[i]) == ver) {
        recLastPeekLen = unchecked(recCacheLen[i]);
        recLastPeekEnd = unchecked(recCacheEnd[i]);
        return unchecked(recCacheTok[i]);
      }
    }
  }
  let tok = peekNextTokenInState(pos, state);
  let slot = recCacheNextSlot;
  recCacheNextSlot = (recCacheNextSlot + 1) & 3;
  unchecked(recCachePos[slot] = pos);
  unchecked(recCacheState[slot] = state);
  unchecked(recCacheVer[slot] = ver);
  unchecked(recCacheTok[slot] = tok);
  unchecked(recCacheLen[slot] = lastPeekedTokenLen);
  unchecked(recCacheEnd[slot] = lastPeekedTokenEnd);
  recCacheValidMask |= (1 << slot);
  recLastPeekLen = lastPeekedTokenLen;
  recLastPeekEnd = lastPeekedTokenEnd;
  return tok;
}

/**
 * Searches the action table for a SHIFT transition for the given state and terminal token.
 */
export function findShiftTarget(state: i32, tok: u16): i32 {
  let tag = lookupActionTagged(state, tok as i32);
  if (tag == -1) return -1;
  if (tag >= 0) {
    return (tag >> 14) == ACTION_SHIFT ? (tag & 0x3fff) : -1;
  }
  let matchIdx = -(tag + 2);
  let actCount = action_data[matchIdx + 1];
  let actPtr = matchIdx + 2;
  for (let a = 0; a < actCount; a++) {
    if (action_data[actPtr + a * 2] == ACTION_SHIFT) {
      return action_data[actPtr + a * 2 + 1];
    }
  }
  return -1;
}

/**
 * Wraps popped AST subtrees between startHead and endHead into a new ERROR AST node.
 * Operates in zero-alloc linear memory (Generation 0).
 */
/**
 * Wraps popped AST subtrees between startHead and endHead into a new ERROR AST node,
 * while retaining already-completed valid non-terminal subtrees (Completed Subtree Retention).
 * Operates in zero-alloc linear memory (Generation 0).
 */
export function wrapPoppedNodesInError(startHead: ParseHead, endHead: ParseHead, currentPos: u32): u32 {
  let count: u32 = 0;
  let curr: ParseHead | null = startHead;
  let totalBytes: u32 = 0;
  let maxHops: u32 = MAX_CHILD_NODES as u32;

  while (curr != null && curr != endHead && maxHops-- > 0) {
    let node = curr.astNode;
    let nextHead: ParseHead | null = curr.prev;
    if (nextHead != endHead && curr.firstEdge != 0) {
      let edgePtr = curr.firstEdge;
      while (edgePtr != 0) {
        let edge = changetype<GssEdge>(edgePtr);
        if (edge.targetHead == endHead) {
          node = edge.astNode;
          nextHead = edge.targetHead;
          break;
        }
        edgePtr = edge.nextEdge;
      }
    }
    if (node != 0) {
      if (isDeferredNode(node)) node = materializeDeferred(node);
      if (count < (MAX_CHILD_NODES as u32)) {
        t_globalChildNodes[count] = node;
        count++;
      }
      totalBytes += getNodePadding(node) + getNodeByteLength(node);
    }
    curr = nextHead;
  }

  let pad: u32 = 0;
  if (count > 0) {
    pad = getNodePadding(t_globalChildNodes[count - 1]);
  }
  let basePos = endHead != null ? endHead.pos : 0;
  if (currentPos > 0 && currentPos > basePos) {
    let span = currentPos - basePos;
    if (span > totalBytes) totalBytes = span;
  }

  let errNode = allocNode(NODE_TYPE_ERROR, pad, totalBytes >= pad ? totalBytes - pad : totalBytes, 0, false);
  setNodeFlags(errNode, getNodeFlags(errNode) | FLAG_HAS_ERROR);

  let lastChild: u32 = 0;
  for (let i: i32 = (count as i32) - 1; i >= 0; i--) {
    let child = t_globalChildNodes[i];
    if (child == 0) continue;
    let clone = cloneNodeShallow(child);
    if (lastChild == 0) {
      setNodePadding(clone, 0); // Avoid double padding!
      setFirstChild(errNode, clone);
    } else {
      setNextSibling(lastChild, clone);
    }
    lastChild = clone;
  }

  if (lastChild != 0) {
    fixNodeLength(errNode);
  }

  return errNode;
}

/**
 * Entry in a recorded StackSummary.
 */
@unmanaged
export class StackSummaryEntry {
  ancHead: ParseHead | null;
  state: i32;
  depth: u32;
  pos: u32;
}

export const SIZEOF_STACK_SUMMARY_ENTRY: u32 = 16;

@inline
function hasSummaryAncestor(summaryMem: u32, count: u32, anc: ParseHead): boolean {
  for (let i: u32 = 0; i < count; i++) {
    let existing = changetype<StackSummaryEntry>(summaryMem + i * SIZEOF_STACK_SUMMARY_ENTRY);
    if (existing.ancHead == anc) return true;
  }
  return false;
}

/**
 * Records a single-pass summary of ancestor stack states up to MAX_SUMMARY_DEPTH (16).
 * Follows Tree-sitter's ts_stack_record_summary.
 */
export function recordStackSummary(head: ParseHead): void {
  if (head.summaryCount > 0) return;
  let summaryMem = allocGen0(MAX_SUMMARY_DEPTH * SIZEOF_STACK_SUMMARY_ENTRY);
  let count: u32 = 0;
  let curr = head.prev;
  let d: u32 = 1;
  while (curr != null && d <= MAX_SUMMARY_DEPTH && count < MAX_SUMMARY_DEPTH) {
    if (!(curr.pos == 0 && head.pos > 20 && d >= 2)) {
      if (!hasSummaryAncestor(summaryMem, count, curr)) {
        let entryPtr = summaryMem + count * SIZEOF_STACK_SUMMARY_ENTRY;
        let entry = changetype<StackSummaryEntry>(entryPtr);
        entry.ancHead = curr;
        entry.state = curr.state;
        entry.depth = d;
        entry.pos = curr.pos;
        count++;
      }

      // Also record alternative predecessors along firstEdge at this depth
      let edgePtr = curr.firstEdge;
      while (edgePtr != 0 && count < MAX_SUMMARY_DEPTH) {
        let edge = changetype<GssEdge>(edgePtr);
        let altCurr = edge.targetHead;
        if (altCurr != null && !hasSummaryAncestor(summaryMem, count, altCurr)) {
          let altEntryPtr = summaryMem + count * SIZEOF_STACK_SUMMARY_ENTRY;
          let altEntry = changetype<StackSummaryEntry>(altEntryPtr);
          altEntry.ancHead = altCurr;
          altEntry.state = altCurr.state;
          altEntry.depth = d;
          altEntry.pos = altCurr.pos;
          count++;
        }
        edgePtr = edge.nextEdge;
      }
    }
    curr = curr.prev;
    d++;
  }
  head.summaryPtr = summaryMem;
  head.summaryCount = count;
}

/**
 * Stack Summary Error Recovery (Tree-sitter Strategy 1: Recover to State).
 * Evaluates the recorded StackSummary to find an ancestor state that can
 * legally shift or reduce with the lookahead token.
 * Pops and groups the damaged subtrees into an ERROR node, and resumes normal parsing.
 */
export function recoverStackSummary(head: ParseHead, token: i32, pos: u32): boolean {
  if (token == TOKEN_EOF) return false;
  if (head.summaryCount == 0) {
    recordStackSummary(head);
  }
  if (head.summaryCount == 0) return false;

  let currentCost = head.errorCost;
  let tLen = lexLen > 0 ? lexLen : peekCharLen(srcLexPos);
  if (tLen == 0) tLen = 1;

  // Recovery fix: fork up to 3 recovery candidates instead of returning on the first match
  let forkCount: u32 = 0;
  const MAX_FORKS: u32 = 3;

  for (let i: u32 = 0; i < head.summaryCount; i++) {
    let entry = changetype<StackSummaryEntry>(head.summaryPtr + i * SIZEOF_STACK_SUMMARY_ENTRY);
    let anc = entry.ancHead;
    if (anc == null) continue;
    let ancState = entry.state;
    let depth = entry.depth;

    if (ancState >= 0 && ancState < action_offsets.length) {
      let canAccept = stateCanAccept(anc, ancState, token, 0, 0);
      if (canAccept > 0) {
        // Compute structural/bracket unwind penalty and check dominance BEFORE allocating AST clones
        let structuralPenalty: i32 = 0;
        let scanH: ParseHead | null = head;
        let scanHops: u32 = depth + 2;
        while (scanH != null && scanH != anc && scanHops-- > 0) {
          let sNode = scanH.astNode;
          if (sNode != 0) {
            let sType = getNodeType(sNode) as i32;
            if (sType > 0 && sType < type_is_structural.length && type_is_structural[sType] == 1) {
              structuralPenalty += PENALTY_STRUCTURAL_UNWIND;
            }
            if ((getNodeFlags(sNode) & FLAG_IS_LIST) != 0) {
              structuralPenalty += PENALTY_STRUCTURAL_UNWIND;
            }
            if (sType > 0 && sType < token_bracket_deltas.length && token_bracket_deltas[sType] > 0) {
              structuralPenalty += PENALTY_DELETE_CLOSE_BRACKET;
            }
          }
          scanH = scanH.prev;
        }
        let approxCost: i32 = currentCost + ((depth as i32) * ERROR_COST_PER_SKIPPED_TREE) + structuralPenalty;
        if (
          changetype<usize>(t_nextSummary) != 0 &&
          !t_nextSummary.hasOverflow &&
          t_nextSummary.healthyCount > 0 &&
          t_nextSummary.unconfirmedRepairs == 0 &&
          t_nextSummary.minHealthyCost < approxCost &&
          t_nextSummary.minHealthyCostPos >= pos
        ) {
          let costDiff = approxCost - t_nextSummary.minHealthyCost;
          if ((costDiff as i64) * (1 + (t_nextSummary.maxHealthyNodeCount as i64)) > (MAX_COST_DIFFERENCE as i64)) {
            continue;
          }
        }

        let errNode = wrapPoppedNodesInError(head, anc, pos);
        let firstPad: u32 = getNodePadding(errNode);

        let diagStart: u32 = anc.pos + firstPad;
        let diagEnd: u32 = diagStart + getNodeByteLength(errNode);
        if (pos > diagEnd) diagEnd = pos;

        // Narrow diagStart past valid (non-error) children of the error node.
        // When depth > 0, the error node wraps popped stack nodes that were
        // successfully parsed. The diagnostic should only cover the disruption
        // point (after the valid nodes), not the valid content itself.
        if (depth > 0) {
          let firstChild = getNodeFirstChild(errNode);
          if (firstChild != 0) {
            let child = firstChild;
            let childOff: u32 = diagStart;
            let idx = 0;
            while (child != 0) {
              if (idx > 0) childOff += getNodeLeadingPad(child);
              let cFlags = getNodeFlags(child);
              let cType = getNodeType(child);
              if (cType != 0 && (cFlags & (FLAG_HAS_ERROR | FLAG_IS_INSERTED)) == 0) {
                childOff += getNodeByteLength(child);
              } else {
                break;
              }
              idx++;
              child = getNodeNextSibling(child);
            }
            if (child != 0) {
              diagStart = childOff;
            } else {
              // All popped children were non-error nodes: narrow past the first valid
              // child onto the second child (if present), matching lsp.ts CST extraction.
              let secondChild = getNodeNextSibling(firstChild);
              if (secondChild != 0) {
                let nextStart = diagStart + getNodeByteLength(firstChild) + getNodeLeadingPad(secondChild);
                if (nextStart < diagEnd) {
                  diagStart = nextStart;
                }
              }
            }
          }
        }
        if (diagEnd <= diagStart) {
          diagStart = srcLexPos;
          diagEnd = srcLexPos + tLen;
        }

        let errLen = diagEnd > diagStart ? diagEnd - diagStart : 1;
        let penalty: i32 = ((depth as i32) * ERROR_COST_PER_SKIPPED_TREE) + ((errLen as i32) * ERROR_COST_PER_SKIPPED_CHAR) + structuralPenalty;
        let exp = getExpectedTokensForState(ancState);
        let nextTail = pushDiagnostic(anc.errorTail, diagStart, diagEnd, token as u32, 2, (exp & 0xffffffff) as u32, ((exp >>> 32) & 0xffffffff) as u32);

        let targetNode = errNode;
        let parentHead: ParseHead | null = anc;

        let errHead = allocParseHead(
          ancState,
          targetNode,
          parentHead,
          pos,
          anc.scannerState,
          currentCost + penalty,
          0,
          anc.balanceHash,
          0,
          anc.dynamicPrec,
          0,
          nextTail,
          0,
          false,
          0,
          0,
          0,
          0
        );
        pushNextHead(changetype<u32>(errHead));
        forkCount++;
        if (forkCount >= MAX_FORKS) return true;
      }
    }
  }
  return forkCount > 0;
}

/**
 * Tree-sitter Strategy 2: Single-Token Error Shift.
 * Consumes the current invalid lookahead token, appends it into an active ERROR node container,
 * advances byte position past the token, and pushes the head to t_nextHeads remaining in inErrorState.
 */
export function recoverSkipToken(head: ParseHead, token: i32, pos: u32): void {
  if (token >= 0 && token < token_delete_costs.length && token_delete_costs[token] >= 1000) return;

  if (head.summaryCount == 0) {
    recordStackSummary(head);
  }

  let tLen = lexLen > 0 ? lexLen : peekCharLen(srcLexPos);
  if (tLen == 0) tLen = 1;
  let pad = (srcLexPos > pos ? srcLexPos - pos : 0) + head.pendingPadding;
  
  let childTokType = (token == TOKEN_UNKNOWN || token == -1 ? NODE_TYPE_ERROR : token) as u16;
  let tNode = head.errorNode;
  let lastChild = head.errorLastChild;
  if (tNode == 0) {
    tNode = allocNode(NODE_TYPE_ERROR, pad, tLen, 0, false);
    setNodeFlags(tNode, getNodeFlags(tNode) | FLAG_HAS_ERROR);
    let childLeaf = allocNode(childTokType, 0, tLen, 0, false);
    setNodeFlags(childLeaf, getNodeFlags(childLeaf) | FLAG_HAS_ERROR);
    setFirstChild(tNode, childLeaf);
    lastChild = childLeaf;
  } else {
    // O(1) Pure Copy-on-Write: wrap a shallow clone of `oldNode` as an invisible spine child
    // alongside the new `childLeaf`, avoiding O(K^2) cloning across K consecutive skipped tokens
    // while never mutating `oldNode` or any shared sibling pointers.
    let oldNode = tNode;
    let prevByteLen = getNodeByteLength(oldNode);
    tNode = allocNode(NODE_TYPE_ERROR, getNodePadding(oldNode), prevByteLen + pad + tLen, 0, false);
    setNodeFlags(tNode, getNodeFlags(tNode) | FLAG_HAS_ERROR);
    let oldSpine = cloneNodeShallow(oldNode);
    setNodePadding(oldSpine, 0);
    setNodeFlags(oldSpine, getNodeFlags(oldSpine) | FLAG_INVISIBLE | FLAG_IS_LIST);
    let childLeaf = allocNode(childTokType, pad, tLen, 0, false);
    setNodeFlags(childLeaf, getNodeFlags(childLeaf) | FLAG_HAS_ERROR);
    setFirstChild(tNode, oldSpine);
    setNextSibling(oldSpine, childLeaf);
    lastChild = childLeaf;
  }

  let nextPos = srcLexPos + tLen;
  let newPos = nextPos > pos ? nextPos : pos + 1;
  let diagStart = srcLexPos;
  let diagEnd = srcLexPos + tLen;
  let exp = getExpectedTokensForState(head.state);
  let skipDiagKind: u32 = isExtraCloser(head.balanceHash, token) ? 6 : 2;
  let nextTail = pushDiagnostic(head.errorTail, diagStart, diagEnd, childTokType as u32, skipDiagKind, (exp & 0xffffffff) as u32, ((exp >>> 32) & 0xffffffff) as u32);

  let crossedNl = false;
  let p = pos;
  while (p < srcLexPos) {
    let ch = peekChar(p);
    if (ch == 10 || ch == 13) {
      crossedNl = true;
      break;
    }
    let cl = peekCharLen(p);
    p += cl > 0 ? cl : 1;
  }

  let hasNl = false;
  let pNl = nextPos;
  while (pNl < inputLength) {
    let ch = peekChar(pNl);
    if (ch == 10 || ch == 13) {
      hasNl = true;
      break;
    }
    if (ch != 32 && ch != 9) break;
    let cl = peekCharLen(pNl);
    pNl += cl > 0 ? cl : 1;
  }
  let nlPenalty: i32 = crossedNl ? PENALTY_DELETE_NEWLINE_CROSS : (hasNl ? PENALTY_DELETE_LINE_END_DANGLING : 0);
  if (crossedNl) {
    let prevIndent = lineIndentAt(pos);
    let nextIndent = lineIndentAt(srcLexPos);
    if (nextIndent <= prevIndent) {
      nlPenalty += 200; // Outer/same-indentation newline barrier
    }
  }

  let unconfirmedPenalty: i32 = head.successfulShifts < 2 ? 60 : 0;
  let closeBracketPenalty: i32 = 0;
  if (isExtraCloser(head.balanceHash, token)) {
    unconfirmedPenalty = 0;
    closeBracketPenalty = -60; // Strongly prefer deleting an unmatched extra closer over unwinding valid frames
  } else if (
    (head.balanceHash & 0xff) > 0 &&
    token >= 0 &&
    token < token_bracket_deltas.length &&
    token_bracket_deltas[token] < 0 &&
    !isMismatchedCloser(head.balanceHash, token)
  ) {
    closeBracketPenalty = PENALTY_DELETE_CLOSE_BRACKET;
  }
  let parentHead: ParseHead | null = head.errorNode != 0 ? head.prev : head;
  let skippedHead = allocParseHead(
    head.state,
    tNode,
    parentHead,
    newPos,
    head.scannerState,
    head.errorCost + ERROR_COST_PER_SKIPPED_TREE + unconfirmedPenalty + nlPenalty + closeBracketPenalty + (tLen as i32) * ERROR_COST_PER_SKIPPED_CHAR,
    0,
    head.balanceHash,
    0,
    head.dynamicPrec,
    0,
    nextTail,
    0,
    true,
    head.summaryPtr,
    head.summaryCount,
    0,
    tNode,
    lastChild
  );
  pushNextHead(changetype<u32>(skippedHead));
}

export let lastKeywordMatchSpan: u32 = 0;

export let lastKeywordMatchChars: u32 = 0;

/**
 * Calculates a penalty for substituting the text at `pos` with grammar keyword terminal `sym`.
 * Compares characters branchlessly with lowercase ASCII normalization.
 * Handles split-word typos like "mo del" -> "model" by inspecting downstream characters.
 */
@inline
function lineIndentAt(p: u32): u32 {
  let start = p;
  let steps: u32 = 0;
  while (start > 0 && steps++ < 128) {
    let ch = peekChar(start - 1);
    if (ch == 10 || ch == 13) break;
    start--;
  }
  let indent: u32 = 0;
  while (start < inputLength && indent < 128) {
    let ch = peekChar(start);
    if (ch == 32) indent++;
    else if (ch == 9) indent += 2;
    else break;
    start++;
  }
  return indent;
}

/**
 * True if ASCII/lowercase input slice `[pos, pos + inLen)` is within Damerau-Levenshtein
 * distance 1 of the keyword at `token_string_bytes[kwOffset + 1 .. kwOffset + kwLen]`.
 * Zero allocations; handles 1-transposition ("fucntion"), 1-deletion ("paramter"),
 * 1-insertion ("letr"), or 1-substitution ("modol").
 */
@inline
function isDamerauDist1(pos: u32, inLen: u32, kwOffset: i32, kwLen: u32): bool {
  if (inLen == 0 || kwLen < 3 || pos + inLen > inputLength) return false;
  let diff: i32 = (inLen as i32) - (kwLen as i32);
  if (diff < -1 || diff > 1) return false;
  // For 3-char keywords (e.g. "end", "let"), only allow same-length adjacent transposition
  // ("edn", "lte") to avoid false-positive matches on short 2-3 char identifiers.
  if (kwLen == 3 && diff != 0) return false;
  let i: u32 = 0;
  let j: u32 = 0;
  let edits: i32 = 0;
  let usedTransposition = false;
  while (i < inLen && j < kwLen) {
    let c1 = peekChar(pos + i);
    if (c1 >= 65 && c1 <= 90) c1 += 32;
    let c2 = token_string_bytes[kwOffset + 1 + j] as u32;
    if (c2 >= 65 && c2 <= 90) c2 += 32;
    if (c1 == c2) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (diff == 0) {
      if (i + 1 < inLen && j + 1 < kwLen) {
        let n1 = peekChar(pos + i + 1);
        if (n1 >= 65 && n1 <= 90) n1 += 32;
        let n2 = token_string_bytes[kwOffset + 1 + j + 1] as u32;
        if (n2 >= 65 && n2 <= 90) n2 += 32;
        if (c1 == n2 && n1 == c2) {
          usedTransposition = true;
          i += 2;
          j += 2;
          continue;
        }
      }
      if (kwLen == 3) return false;
      i++;
      j++;
    } else if (diff > 0) {
      i++;
    } else {
      j++;
    }
  }
  if (i < inLen || j < kwLen) edits++;
  if (kwLen == 3 && !usedTransposition) return false;
  return edits <= 1;
}

export function computeKeywordSimilarityPenalty(pos: u32, len: u32, sym: i32, state: i32): i32 {
  lastKeywordMatchSpan = len;
  lastKeywordMatchChars = 0;
  if (changetype<usize>(token_string_offsets) == 0 || sym < 0 || sym >= token_string_offsets.length) return 50;
  let offset = token_string_offsets[sym];
  if (offset < 0 || offset >= token_string_bytes.length) return 50;

  let kwLen = token_string_bytes[offset] as u32;
  if (kwLen == 0) return 50;

  if (kwLen >= 3 && isDamerauDist1(pos, len, offset, kwLen)) {
    lastKeywordMatchChars = kwLen;
    return 10;
  }

  let matchChars: u32 = 0;
  let alignedChars: u32 = 0;
  let kwCursor: u32 = 0;
  let inputCharCount: u32 = 0;
  let currP = pos;
  while (currP < pos + len && currP < inputLength) {
    let inputCh = peekChar(currP);
    let chLen = peekCharLen(currP);
    if (chLen == 0) chLen = 1;
    let inNorm = (inputCh >= 65 && inputCh <= 90) ? inputCh + 32 : inputCh;
    if (matchChars < kwLen) {
      let kwCh = token_string_bytes[offset + 1 + matchChars];
      let kwNorm = (kwCh >= 65 && kwCh <= 90) ? kwCh + 32 : kwCh;
      if (inNorm == kwNorm && matchChars == inputCharCount) {
        matchChars++;
      }
    }
    if (kwCursor < kwLen) {
      let kwCh = token_string_bytes[offset + 1 + kwCursor];
      let kwNorm = (kwCh >= 65 && kwCh <= 90) ? kwCh + 32 : kwCh;
      if (inNorm == kwNorm) {
        alignedChars++;
        kwCursor++;
      } else if (kwCursor + 1 < kwLen) {
        let nextKwCh = token_string_bytes[offset + 1 + kwCursor + 1];
        let nextKwNorm = (nextKwCh >= 65 && nextKwCh <= 90) ? nextKwCh + 32 : nextKwCh;
        if (inNorm == nextKwNorm) {
          alignedChars++;
          kwCursor += 2;
        } else if (currP + chLen < pos + len && currP + chLen < inputLength) {
          let nextInCh = peekChar(currP + chLen);
          let nextInNorm = (nextInCh >= 65 && nextInCh <= 90) ? nextInCh + 32 : nextInCh;
          if (nextInNorm != kwNorm) {
            kwCursor++;
          }
        }
      }
    }
    inputCharCount++;
    currP += chLen;
  }

  // Also check if combined with next lexer token ("mo" + "del" = "model")
  let combinedMatch = false;
  if (matchChars == inputCharCount && matchChars < kwLen) {
    let remainingKw = kwLen - matchChars;
    let nextTok = cachedPeekNextTokenInState(currP, state);
    let isNextWord = nextTok > 0 && nextTok <= MAX_TERMINAL_ID && token_is_word.length > nextTok && token_is_word[nextTok] == 1;
    if (isNextWord && recLastPeekLen == remainingKw && recLastPeekEnd >= remainingKw) {
      let scanP = recLastPeekEnd - remainingKw;
      let nextMatch: u32 = 0;
      while (nextMatch < remainingKw && scanP < recLastPeekEnd) {
        let ch = peekChar(scanP);
        let chLen = peekCharLen(scanP);
        if (chLen == 0) chLen = 1;
        let kwCh = token_string_bytes[offset + 1 + matchChars + nextMatch];
        let inNorm = (ch >= 65 && ch <= 90) ? ch + 32 : ch;
        let kwNorm = (kwCh >= 65 && kwCh <= 90) ? kwCh + 32 : kwCh;
        if (inNorm == kwNorm) {
          nextMatch++;
          scanP += chLen;
        } else {
          break;
        }
      }
      if (nextMatch == remainingKw) {
        combinedMatch = true;
        lastKeywordMatchSpan = recLastPeekEnd - pos;
      }
    }
  }

  if (combinedMatch) {
    lastKeywordMatchChars = kwLen;
    return 0; // Perfect combined split-word typo match!
  }

  // Credit edit-distance character alignment for typos (e.g. "flse" -> "else", "whle" -> "while")
  // when at least 2 characters and at least half the keyword align in order.
  if (alignedChars > matchChars && alignedChars >= 2 && alignedChars * 2 >= kwLen) {
    matchChars = alignedChars;
  }

  lastKeywordMatchChars = matchChars;
  let delta = kwLen > matchChars ? (kwLen - matchChars) : kwLen;
  if (inputCharCount > kwLen) {
    delta += (inputCharCount - kwLen);
  }
  let penalty: i32 = (delta as i32) * 15 + (matchChars == 0 ? 10 : 0);
  return penalty;
}

@inline
export function computeNextBalanceHash(balanceHash: u32, sym: i32): u32 {
  return updateBalanceHash(balanceHash, sym);
}

/** True if the most recent `recoverMissingToken` call confirmed 2 tokens of lookahead. */
export let g_missingConfirmedTwoTokens: bool = false;

@inline
export function confirmTwoTokenLookahead(head: ParseHead, nextState: i32, tok: i32, afterTokPos: u32): bool {
  let shiftTarget = findShiftTarget(nextState, tok as u16);
  if (shiftTarget == -1) return false;
  if (afterTokPos >= inputLength) return true;
  let secondTok = cachedPeekNextTokenInState(afterTokPos, shiftTarget);
  if (secondTok == TOKEN_EOF) return true;
  return stateCanAccept(head, shiftTarget, secondTok, 0, 1) > 0;
}

export function findShiftTargetThroughEpsilons(head: ParseHead, state: i32, sym: i32): ParseHead | null {
  let currHead = head;
  let currState = state;
  let maxHops = 10;

  while (maxHops-- > 0) {
    let tag = lookupActionTagged(currState, sym);
    if (tag == -1) return null;

    let actCount = 1;
    let rIdx = 0;
    if (tag <= -2) {
      let matchIdx = -(tag + 2);
      actCount = action_data[matchIdx + 1];
      rIdx = matchIdx + 2;
    }
    let found = false;

    for (let a = 0; a < actCount; a++) {
      let aType = tag >= 0 ? (tag >> 14) : action_data[rIdx++];
      let aTarget = tag >= 0 ? (tag & 0x3fff) : action_data[rIdx++];
      if (aType == ACTION_SHIFT) {
        return allocParseHead(
          aTarget,
          0,
          currHead,
          currHead.pos,
          currHead.scannerState,
          currHead.errorCost,
          currHead.successfulShifts,
          currHead.balanceHash,
          currHead.consecutiveInsertions,
          currHead.dynamicPrec,
          currHead.pendingPadding,
          currHead.errorTail
        );
      } else if (aType == ACTION_REDUCE && aTarget >= 0 && aTarget < prod_lengths.length && prod_lengths[aTarget] == 0) {
        let lhs = prod_lhs[aTarget];
        let nextSt = lookupGoto(currState, lhs);
        if (nextSt != -1) {
          let redNode = allocNode(lhs as u16, 0, 0, 0, false);
          currHead = allocParseHead(
            nextSt,
            redNode,
            currHead,
            currHead.pos,
            currHead.scannerState,
            currHead.errorCost,
            currHead.successfulShifts,
            currHead.balanceHash,
            currHead.consecutiveInsertions,
            currHead.dynamicPrec,
            currHead.pendingPadding,
            currHead.errorTail
          );
          currState = nextSt;
          found = true;
          break;
        }
      }
    }
    if (!found) break;
  }
  return null;
}

import { recoverMissingToken } from "./recovery-repair";
export { tryLocalAStarRepair, recoverMissingToken } from "./recovery-repair";
