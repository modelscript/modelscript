// SPDX-License-Identifier: AGPL-3.0-or-later

import { ParseHead, allocParseHead, pushNextHead } from "./gss";
import {
  pushDiagnostic,
  t_globalChildNodes,
  MAX_TERMINAL_ID,
  action_offsets,
  action_data,
  mrd_data,
  ACTION_SHIFT,
  ACTION_REDUCE,
  NODE_TYPE_ERROR,
  lookupGoto,
  isReachableZeroDist,
  prod_lengths,
  prod_lhs,
  inputLength,
  token_insert_costs,
  token_delete_costs,
  token_bracket_deltas,
  isExtraCloser,
  isMismatchedCloser,
  matchesTopBracketKind,
  token_is_word,
  precomputed_repairs_row,
  precomputed_repairs,
  precomputed_nt_repairs_row,
  precomputed_nt_repairs,
  token_string_offsets,
  token_string_bytes,
} from "./engine";
import {
  stateCanAccept,
  cloneNodeShallow,
  fixNodeLength,
  lookupActions,
  lookupActionTagged,
  getRightmostLeafSpan,
} from "./parser-loop";
import {
  getNodePadding,
  setNodePadding,
  setFirstChild,
  setNextSibling,
  allocNode,
  FLAG_IS_INSERTED,
  FLAG_HAS_ERROR,
  setNodeFlags,
} from "../arena";
import {
  MAX_LOCAL_EDITS,
  MAX_LOCAL_EXPANSIONS,
  MAX_LOCAL_NODES,
  LOCAL_CONFIRM_SHIFTS,
  MAX_EOF_COMPLETIONS,
} from "./recovery-config";
import { lexLen, srcLexPos, TOKEN_EOF, peekChar, peekCharLen } from "../parser";
import {
  ERROR_COST_PER_MISSING_TREE,
  ERROR_COST_PER_SKIPPED_CHAR,
  ERROR_COST_PER_SKIPPED_TREE,
  PENALTY_DELETE_NEWLINE_CROSS,
  cachedPeekNextTokenInState,
  computeKeywordSimilarityPenalty,
  computeNextBalanceHash,
  confirmTwoTokenLookahead,
  findShiftTarget,
  findShiftTargetThroughEpsilons,
  g_missingConfirmedTwoTokens,
  lastKeywordMatchChars,
  lastKeywordMatchSpan,
  recLastPeekEnd,
} from "./recovery";

function tryRecoverMissingInState(head: ParseHead, state: i32, token: i32, pos: u32, depth: i32): boolean {
  if (head.errorCost > 0 && head.successfulShifts == 0) return false;
  if (depth > 2 || state < 0 || state >= action_offsets.length) return false;

  let foundAny = false;
  let precomputedInsertedSym: i32 = -1;

  let insDiagStart = srcLexPos;
  let insDiagEnd = srcLexPos + (lexLen > 0 ? lexLen : 1);
  if (pos > 0) {
    let prevSpan = getRightmostLeafSpan(head, pos);
    let pStart = (prevSpan >>> 32) as u32;
    let pEnd = (prevSpan & 0xffffffff) as u32;
    if (pEnd > pStart && pEnd == pos) {
      insDiagStart = pStart;
      insDiagEnd = pEnd;
    }
  }

  // 1. O(1) Precomputed Fast Path for missing token insertions
  let fastCheapInsertionConfirmed = false;
  if (depth == 0 && changetype<usize>(precomputed_repairs) != 0 && token >= 0 && token <= MAX_TERMINAL_ID) {
    let repRow = precomputed_repairs_row.length > state ? precomputed_repairs_row[state] : state;
    let bestRep = precomputed_repairs[repRow * (MAX_TERMINAL_ID + 1) + token];
    if (bestRep > 0 && bestRep <= MAX_TERMINAL_ID) {
      let insCost = token_insert_costs.length > bestRep ? (token_insert_costs[bestRep] as i32) : 1;
      let isDelimLookahead = token >= 0 && token < token_insert_costs.length && token_insert_costs[token] <= 3;
      if (insCost < 50 || (isDelimLookahead && insCost <= 50) || bestRep == 1) {
        let aTarget = findShiftTarget(state, bestRep as u16);
        if (aTarget != -1 && stateCanAccept(head, aTarget, token, 0, 1) > 0) {
          let insNode = allocNode(bestRep as u16, 0, 0, 0, false);
          setNodeFlags(insNode, FLAG_IS_INSERTED | FLAG_HAS_ERROR);

          let nextTail = pushDiagnostic(head.errorTail, insDiagStart, insDiagEnd, bestRep as u32, 1, bestRep as u32, 0);

          let repairCost: i32 = isDelimLookahead ? ERROR_COST_PER_MISSING_TREE : (insCost * ERROR_COST_PER_MISSING_TREE);
          let insHead = allocParseHead(
            aTarget,
            insNode,
            head,
            pos,
            head.scannerState,
            head.errorCost + repairCost,
            0,
            computeNextBalanceHash(head.balanceHash, bestRep),
            head.consecutiveInsertions + 1,
            head.dynamicPrec,
            head.pendingPadding,
            nextTail
          );
          pushNextHead(changetype<u32>(insHead));
          precomputedInsertedSym = bestRep;
          foundAny = true;
          if (insCost == 1) {
            fastCheapInsertionConfirmed = true;
          }
        }
      }
    }
  }

  // 1b. O(1) Precomputed Non-Terminal Placeholder Insertion (GOTO-based recovery for e.g. `Real x = ;`)
  if (depth == 0 && !fastCheapInsertionConfirmed && changetype<usize>(precomputed_nt_repairs) != 0 && token > 0 && token <= MAX_TERMINAL_ID) {
    let ntRow = precomputed_nt_repairs_row.length > state ? precomputed_nt_repairs_row[state] : state;
    let bestNt = precomputed_nt_repairs[ntRow * (MAX_TERMINAL_ID + 1) + token];
    if (bestNt > 0) {
      let ntTarget = lookupGoto(state, bestNt);
      if (ntTarget != -1 && stateCanAccept(head, ntTarget, token, 0, 1) > 0) {
        let ntNode = allocNode(bestNt as u16, 0, 0, 0, false);
        setNodeFlags(ntNode, FLAG_IS_INSERTED | FLAG_HAS_ERROR);

        let nextTail = pushDiagnostic(head.errorTail, insDiagStart, insDiagEnd, bestNt as u32, 1, bestNt as u32, 0);
        let ntHead = allocParseHead(
          ntTarget,
          ntNode,
          head,
          pos,
          head.scannerState,
          head.errorCost + ERROR_COST_PER_MISSING_TREE + 20,
          0,
          head.balanceHash,
          head.consecutiveInsertions + 1,
          head.dynamicPrec,
          head.pendingPadding,
          nextTail
        );
        pushNextHead(changetype<u32>(ntHead));
        foundAny = true;
      }
    }
  }

  // 1c. Mismatched Closing Delimiter Substitution through pending reductions (e.g. `foo(a, b};` -> `)`)
  if (depth == 0 && isMismatchedCloser(head.balanceHash, token)) {
    let curSrcLexPosM = srcLexPos;
    let curTLenM = lexLen > 0 ? lexLen : peekCharLen(curSrcLexPosM);
    if (curTLenM == 0) curTLenM = 1;
    let expCloseSym: i32 = -1;
    let maxTerm = token_bracket_deltas.length < (MAX_TERMINAL_ID + 1) ? token_bracket_deltas.length : (MAX_TERMINAL_ID + 1);
    for (let s: i32 = 1; s < maxTerm; s++) {
      if (matchesTopBracketKind(head.balanceHash, s)) {
        expCloseSym = s;
        break;
      }
    }
    if (expCloseSym > 0) {
      let curHeadM: ParseHead = head;
      let shiftTargetM: i32 = -1;
      for (let step: i32 = 0; step < 8; step++) {
        let tag = lookupActionTagged(curHeadM.state, expCloseSym);
        if (tag == -1) break;
        let redProdM: i32 = -1;
        if (tag >= 0) {
          let aTypeM = tag >> 14;
          let aTargetM = tag & 0x3fff;
          if (aTypeM == ACTION_SHIFT) {
            shiftTargetM = aTargetM;
          } else if (aTypeM == ACTION_REDUCE) {
            redProdM = aTargetM;
          }
        } else {
          let entryIdx = -(tag + 2);
          let actCountM = action_data[entryIdx + 1];
          let actPtrM = entryIdx + 2;
          for (let a: i32 = 0; a < actCountM; a++) {
            let aTypeM = action_data[actPtrM + a * 2];
            let aTargetM = action_data[actPtrM + a * 2 + 1];
            if (aTypeM == ACTION_SHIFT) {
              shiftTargetM = aTargetM;
              break;
            } else if (aTypeM == ACTION_REDUCE && redProdM == -1) {
              redProdM = aTargetM;
            }
          }
        }
        if (shiftTargetM != -1 || redProdM == -1) break;
        let popLen = redProdM >= 0 && redProdM < prod_lengths.length ? (prod_lengths[redProdM] as i32) : -1;
        let lhsM = redProdM >= 0 && redProdM < prod_lhs.length ? (prod_lhs[redProdM] as i32) : -1;
        if (popLen < 0 || lhsM < 0) break;
        let bottom: ParseHead | null = curHeadM;
        let okPop = true;
        for (let k: i32 = popLen - 1; k >= 0; k--) {
          if (bottom == null) {
            okPop = false;
            break;
          }
          t_globalChildNodes[k] = bottom.astNode;
          bottom = bottom.prev;
        }
        if (!okPop || bottom == null) break;
        let gotoSt = lookupGoto(bottom.state, lhsM);
        if (gotoSt == -1) break;
        let redNode = allocNode(lhsM as u16, 0, 0, curHeadM.balanceHash & 0xff, false, bottom.state as u32);
        let firstPad: u32 = 0;
        let lastChildM: u32 = 0;
        for (let k: i32 = 0; k < popLen; k++) {
          let ch = t_globalChildNodes[k];
          if (ch == 0) continue;
          let cloned = cloneNodeShallow(ch);
          if (lastChildM == 0) {
            firstPad = getNodePadding(cloned);
            setNodePadding(cloned, 0);
            setFirstChild(redNode, cloned);
          } else {
            setNextSibling(lastChildM, cloned);
          }
          lastChildM = cloned;
        }
        setNodePadding(redNode, firstPad);
        if (lastChildM != 0) fixNodeLength(redNode);
        curHeadM = allocParseHead(
          gotoSt,
          redNode,
          bottom,
          curHeadM.pos,
          curHeadM.scannerState,
          curHeadM.errorCost,
          curHeadM.successfulShifts,
          curHeadM.balanceHash,
          curHeadM.consecutiveInsertions,
          curHeadM.dynamicPrec,
          curHeadM.pendingPadding,
          curHeadM.errorTail
        );
      }
      if (shiftTargetM != -1) {
        let nextPosAfterM = curSrcLexPosM + curTLenM;
        let nextTokM = cachedPeekNextTokenInState(nextPosAfterM, shiftTargetM);
        if (stateCanAccept(curHeadM, shiftTargetM, nextTokM, 0, 1) > 0) {
          let padM = (curSrcLexPosM > pos ? curSrcLexPosM - pos : 0) + curHeadM.pendingPadding;
          let mutatedNodeM = allocNode(expCloseSym as u16, padM, curTLenM, 0, false);
          setNodeFlags(mutatedNodeM, FLAG_HAS_ERROR);
          let nextTailM = pushDiagnostic(curHeadM.errorTail, curSrcLexPosM, nextPosAfterM, expCloseSym as u32, 5, expCloseSym as u32, 0);
          let substCostM: i32 = ERROR_COST_PER_MISSING_TREE > 50 ? ERROR_COST_PER_MISSING_TREE - 50 : 10;
          let substHeadM = allocParseHead(
            shiftTargetM,
            mutatedNodeM,
            curHeadM,
            nextPosAfterM,
            curHeadM.scannerState,
            curHeadM.errorCost + substCostM,
            0,
            computeNextBalanceHash(curHeadM.balanceHash, expCloseSym),
            0,
            curHeadM.dynamicPrec,
            0,
            nextTailM
          );
          pushNextHead(changetype<u32>(substHeadM));
          foundAny = true;
        }
      }
    }
  }

  let actionOffset = action_offsets[state];
  if (actionOffset < 0 || actionOffset >= action_data.length) return foundAny;

  let rCount = action_data[actionOffset];
  let rIdx = actionOffset + 1;
  let tLen = lexLen > 0 ? lexLen : peekCharLen(srcLexPos);
  if (tLen == 0) tLen = 1;
  let curSrcLexPos = srcLexPos;
  let curTLen = tLen;

  let bestSubstPenalty: i32 = 999999;
  let bestSubstSym: i32 = -1;
  let bestSubstResolvedHead: ParseHead | null = null;
  let bestSubstSpan: u32 = curTLen;

  let isInputWord = token > 0 && token <= MAX_TERMINAL_ID && token_is_word.length > token ? (token_is_word[token] == 1) : false;
  let seenEps0: i32 = -1;
  let seenEps1: i32 = -1;
  let seenEps2: i32 = -1;
  let seenEps3: i32 = -1;

  for (let j = 0; j < rCount; j++) {
    let sym = action_data[rIdx++];
    let actCount = action_data[rIdx++];
    let isWordSym = sym > 0 && sym <= MAX_TERMINAL_ID && token_is_word.length > sym ? (token_is_word[sym] == 1) : false;

    // Strategy A: Keyword / Token Substitution & Merged-Token Prefix Split
    if (isInputWord && isWordSym && !fastCheapInsertionConfirmed) {
      // Strategy A2: Merged-token prefix split (e.g. "endM;" -> "end" + "M;", "Realx;" -> "Real" + "x;")
      // Read-only on input buffer: emits a leaf of length kwLen and advances pos to curSrcLexPos + kwLen.
      if (
        depth == 0 &&
        sym != token &&
        curTLen >= 3 &&
        changetype<usize>(token_string_offsets) != 0 &&
        sym < token_string_offsets.length
      ) {
        let kwOff = token_string_offsets[sym];
        if (kwOff >= 0 && kwOff < token_string_bytes.length) {
          let kwLen = token_string_bytes[kwOff] as u32;
          if (kwLen >= 2 && kwLen < curTLen && curSrcLexPos + kwLen < inputLength) {
            let prefixOk = true;
            let scanP = curSrcLexPos;
            for (let ki: u32 = 0; ki < kwLen; ki++) {
              let ch = peekChar(scanP);
              let chLen = peekCharLen(scanP);
              if (chLen == 0) chLen = 1;
              if (ch != token_string_bytes[kwOff + 1 + ki]) {
                prefixOk = false;
                break;
              }
              scanP += chLen;
            }
            if (prefixOk && scanP == curSrcLexPos + kwLen) {
              let splitTarget = findShiftTarget(state, sym as u16);
              if (splitTarget != -1) {
                let remTok = cachedPeekNextTokenInState(scanP, splitTarget);
                if (stateCanAccept(head, splitTarget, remTok, 0, 1) > 0) {
                  let splitPad = (curSrcLexPos > pos ? curSrcLexPos - pos : 0) + head.pendingPadding;
                  let splitNode = allocNode(sym as u16, splitPad, kwLen, 0, false);
                  setNodeFlags(splitNode, FLAG_HAS_ERROR);
                  let nextTail = pushDiagnostic(head.errorTail, curSrcLexPos, curSrcLexPos + curTLen, sym as u32, 3, sym as u32, 0);
                  let splitHead = allocParseHead(
                    splitTarget,
                    splitNode,
                    head,
                    scanP,
                    head.scannerState,
                    head.errorCost + ERROR_COST_PER_MISSING_TREE + 10,
                    0,
                    computeNextBalanceHash(head.balanceHash, sym),
                    0,
                    head.dynamicPrec,
                    0,
                    nextTail
                  );
                  pushNextHead(changetype<u32>(splitHead));
                  foundAny = true;
                }
              }
            }
          }
        }
      }

      let simPenalty = computeKeywordSimilarityPenalty(curSrcLexPos, curTLen, sym, state);
      if (simPenalty < bestSubstPenalty) {
        let span = lastKeywordMatchSpan;
        let matchCount = lastKeywordMatchChars;
        let resolvedHead = findShiftTargetThroughEpsilons(head, state, sym);
        if (resolvedHead != null) {
          let nextPosAfterTok = curSrcLexPos + span;
          let nextTok = cachedPeekNextTokenInState(nextPosAfterTok, resolvedHead.state);
          let canAcceptAfterSubst = stateCanAccept(resolvedHead, resolvedHead.state, nextTok, 0, 0);
          if (canAcceptAfterSubst > 0) {
            let confirmed = true;
            if (matchCount == 0 || curTLen <= 2) {
              // If the input word shares zero characters with the keyword (e.g. "some" vs "let"),
              // or is a short incomplete prefix (e.g. "le"), require lookahead confirmation on the second token.
              confirmed = false;
              if (canAcceptAfterSubst >= 1) {
                let shiftedState = canAcceptAfterSubst - 1;
                let nextPos2 = recLastPeekEnd;
                if (nextPos2 < inputLength) {
                  let nextTok2 = cachedPeekNextTokenInState(nextPos2, shiftedState);
                  if (stateCanAccept(null, shiftedState, nextTok2, 0, 0) > 0 || lookupActions(shiftedState, nextTok2) > 0) {
                    confirmed = true;
                  }
                } else {
                  confirmed = true;
                }
              }
            }

            // Guard: If the very next token at nextPosAfterTok in `state` is ALREADY the target keyword `sym`,
            // this is a stray token before the actual keyword, NOT a keyword substitution!
            if (confirmed && cachedPeekNextTokenInState(nextPosAfterTok, state) == sym) {
              confirmed = false;
            }

            if (confirmed) {
              bestSubstPenalty = simPenalty;
              bestSubstSym = sym;
              bestSubstResolvedHead = resolvedHead;
              bestSubstSpan = span;
            }
          }
        }
      }
    }

    for (let a = 0; a < actCount; a++) {
      let aType = action_data[rIdx++];
      let aTarget = action_data[rIdx++];

      if (aType == ACTION_SHIFT && sym > 0 && sym <= MAX_TERMINAL_ID) {
        let isDelimLookahead = token >= 0 && token < token_insert_costs.length && token_insert_costs[token] <= 3;
        let isDelimSym = token_insert_costs.length > sym && token_insert_costs[sym] <= 3;
        if (!isInputWord && isDelimLookahead && isDelimSym) {
          let nextPosAfterTok = curSrcLexPos + curTLen;
          let nextTok = cachedPeekNextTokenInState(nextPosAfterTok, aTarget);
          let canAcceptAfterSubst = stateCanAccept(head, aTarget, nextTok, 0, 1);
          if (canAcceptAfterSubst > 0) {
            let pad = (curSrcLexPos > pos ? curSrcLexPos - pos : 0) + head.pendingPadding;
            let mutatedNode = allocNode(sym as u16, pad, curTLen, 0, false);
            setNodeFlags(mutatedNode, FLAG_HAS_ERROR);

            let diagStart = curSrcLexPos;
            let diagEnd = curSrcLexPos + curTLen;
            let isMismatchSubst = isMismatchedCloser(head.balanceHash, token) && matchesTopBracketKind(head.balanceHash, sym);
            let nextTail = pushDiagnostic(head.errorTail, diagStart, diagEnd, sym as u32, isMismatchSubst ? 5 : 2, sym as u32, 0);

            let substCost: i32 = ERROR_COST_PER_MISSING_TREE;
            if (isMismatchSubst) {
              substCost = ERROR_COST_PER_MISSING_TREE > 50 ? ERROR_COST_PER_MISSING_TREE - 50 : 10;
            }
            let substHead = allocParseHead(
              aTarget,
              mutatedNode,
              head,
              nextPosAfterTok,
              head.scannerState,
              head.errorCost + substCost,
              0,
              computeNextBalanceHash(head.balanceHash, sym),
              0,
              head.dynamicPrec,
              0,
              nextTail
            );
            pushNextHead(changetype<u32>(substHead));
            foundAny = true;
          }
        }

        // Strategy B: Missing Token Insertion (0-width sym, keeping current token in stream)
        // Fast-path bitset gate: skip stateCanAccept when token is not reachable at distance 0 from aTarget.
        if (sym != precomputedInsertedSym && isReachableZeroDist(aTarget, token)) {
          let insCost: i32 = token_insert_costs.length > sym ? (token_insert_costs[sym] as i32) : 1;
          if (insCost < 50 || (isDelimLookahead && insCost <= 50) || sym == 1 || pos == 0) {
            let canAcceptNext = stateCanAccept(head, aTarget, token, 0, 1);
            if (canAcceptNext > 0) {
              let insNode = allocNode(sym as u16, 0, 0, 0, false);
              setNodeFlags(insNode, FLAG_IS_INSERTED | FLAG_HAS_ERROR);

              let nextTail = pushDiagnostic(head.errorTail, insDiagStart, insDiagEnd, sym as u32, 1, sym as u32, 0);

              let repairCost: i32 = isDelimLookahead ? ERROR_COST_PER_MISSING_TREE : (insCost * ERROR_COST_PER_MISSING_TREE);
              let insHead = allocParseHead(
                aTarget,
                insNode,
                head,
                pos,
                head.scannerState,
                head.errorCost + repairCost,
                0,
                computeNextBalanceHash(head.balanceHash, sym),
                head.consecutiveInsertions + 1,
                head.dynamicPrec,
                head.pendingPadding,
                nextTail
              );

              pushNextHead(changetype<u32>(insHead));
              if (!g_missingConfirmedTwoTokens && confirmTwoTokenLookahead(head, aTarget, token, curSrcLexPos + curTLen)) {
                g_missingConfirmedTwoTokens = true;
              }
              foundAny = true;
            }
          }
        }
      } else if (aType == ACTION_REDUCE && aTarget >= 0 && aTarget < prod_lengths.length && prod_lengths[aTarget] == 0) {
        if (aTarget == seenEps0 || aTarget == seenEps1 || aTarget == seenEps2 || aTarget == seenEps3) {
          continue;
        }
        if (seenEps0 == -1) seenEps0 = aTarget;
        else if (seenEps1 == -1) seenEps1 = aTarget;
        else if (seenEps2 == -1) seenEps2 = aTarget;
        else if (seenEps3 == -1) seenEps3 = aTarget;

        let lhs = prod_lhs[aTarget];
        let nextSt = lookupGoto(state, lhs);
        if (nextSt != -1) {
          let redNode = allocNode(lhs as u16, 0, 0, 0, false);
          let redHead = allocParseHead(
            nextSt,
            redNode,
            head,
            pos,
            head.scannerState,
            head.errorCost,
            head.successfulShifts,
            head.balanceHash,
            head.consecutiveInsertions,
            head.dynamicPrec,
            head.pendingPadding,
            head.errorTail
          );
          if (tryRecoverMissingInState(redHead, nextSt, token, pos, depth + 1)) {
            foundAny = true;
          }
        }
      }
    }
  }

  // Push the best scored keyword substitution candidate
  if (bestSubstResolvedHead != null) {
    let nextPosAfterTok = curSrcLexPos + bestSubstSpan;
    let pad = (curSrcLexPos > pos ? curSrcLexPos - pos : 0) + head.pendingPadding;
    let mutatedNode = allocNode(bestSubstSym as u16, pad, bestSubstSpan, 0, false);
    setNodeFlags(mutatedNode, FLAG_HAS_ERROR);

    let diagStart = curSrcLexPos;
    let diagEnd = curSrcLexPos + bestSubstSpan;
    let substDiagKind: u32 = bestSubstPenalty == 10 ? 4 : 2;
    let nextTail = pushDiagnostic(head.errorTail, diagStart, diagEnd, bestSubstSym as u32, substDiagKind, bestSubstSym as u32, 0);

    let substHead = allocParseHead(
      bestSubstResolvedHead.state,
      mutatedNode,
      bestSubstResolvedHead.prev,
      nextPosAfterTok,
      head.scannerState,
      head.errorCost + ERROR_COST_PER_MISSING_TREE + bestSubstPenalty,
      0,
      computeNextBalanceHash(head.balanceHash, bestSubstSym),
      0,
      head.dynamicPrec,
      0,
      nextTail
    );
    pushNextHead(changetype<u32>(substHead));
    foundAny = true;
  }

  return foundAny;
}

/**
 * MRD-Guided EOF Completion: inserts up to `MAX_EOF_COMPLETIONS` minimal closing delimiters
 * (e.g. `)`, `]`, `}`, `;`, `end`) when hitting `TOKEN_EOF` inside an incomplete construct.
 * Read-only on existing heads; allocates new `ParseHead`s in Gen0 only along the completing chain.
 */
function recoverAtEof(head: ParseHead, pos: u32): boolean {
  if (head.consecutiveInsertions >= 6) return false;
  let currHead = head;
  let currState = head.state;
  let inserted = 0;

  let diagStart = pos;
  let diagEnd = pos;
  if (pos > 0) {
    let prevSpan = getRightmostLeafSpan(head, pos);
    let pStart = (prevSpan >>> 32) as u32;
    let pEnd = (prevSpan & 0xffffffff) as u32;
    if (pEnd > pStart && pEnd == pos) {
      diagStart = pStart;
      diagEnd = pEnd;
    }
  }

  for (let step = 0; step < MAX_EOF_COMPLETIONS; step++) {
    if (currState < 0 || currState >= action_offsets.length) break;
    // Stop as soon as EOF can already be accepted/reduced
    if (stateCanAccept(currHead, currState, TOKEN_EOF, 0, 0) > 0) break;

    let actionOffset = action_offsets[currState];
    if (actionOffset < 0 || actionOffset >= action_data.length) break;
    let curMrd: i32 = currState < mrd_data.length ? (mrd_data[currState] as i32) : 255;

    let bestSym: i32 = -1;
    let bestTarget: i32 = -1;
    let bestScore: i32 = 999999;

    let rCount = action_data[actionOffset];
    let rIdx = actionOffset + 1;
    for (let j = 0; j < rCount; j++) {
      let sym = action_data[rIdx++];
      let actCount = action_data[rIdx++];
      for (let a = 0; a < actCount; a++) {
        let aType = action_data[rIdx++];
        let aTarget = action_data[rIdx++];
        if (aType == ACTION_SHIFT && sym > 0 && sym <= MAX_TERMINAL_ID) {
          let insCost: i32 = sym < token_insert_costs.length ? (token_insert_costs[sym] as i32) : 50;
          if (insCost <= 5) {
            let targetMrd: i32 = aTarget >= 0 && aTarget < mrd_data.length ? (mrd_data[aTarget] as i32) : 255;
            let closesBracket = currHead.balanceHash > 0 && sym < token_bracket_deltas.length && token_bracket_deltas[sym] < 0;
            if (targetMrd < curMrd || targetMrd == 0 || closesBracket) {
              let score = targetMrd * 10 + insCost - (closesBracket ? 5 : 0);
              if (score < bestScore || (score == bestScore && (bestSym == -1 || sym < bestSym))) {
                bestScore = score;
                bestSym = sym;
                bestTarget = aTarget;
              }
            }
          }
        }
      }
    }

    if (bestSym == -1 || bestTarget == -1) break;
    let insCost: i32 = bestSym < token_insert_costs.length ? (token_insert_costs[bestSym] as i32) : 1;
    let trailingPad: u32 = inserted == 0 && inputLength > pos ? inputLength - pos : 0;
    let insPad: u32 = inserted == 0 ? currHead.pendingPadding + trailingPad : 0;
    let insNode = allocNode(bestSym as u16, insPad, 0, 0, false);
    setNodeFlags(insNode, FLAG_IS_INSERTED | FLAG_HAS_ERROR);
    let nextTail = pushDiagnostic(currHead.errorTail, diagStart, diagEnd, bestSym as u32, 1, bestSym as u32, 0);
    currHead = allocParseHead(
      bestTarget,
      insNode,
      currHead,
      inputLength,
      currHead.scannerState,
      currHead.errorCost + insCost * ERROR_COST_PER_MISSING_TREE,
      0,
      computeNextBalanceHash(currHead.balanceHash, bestSym),
      currHead.consecutiveInsertions + 1,
      currHead.dynamicPrec,
      0,
      nextTail
    );
    currState = bestTarget;
    inserted++;
  }

  if (inserted > 0) {
    pushNextHead(changetype<u32>(currHead));
    return true;
  }
  return false;
}

// ----------------------------------------------------------------------------
// Bounded Local A* / CPCT+ Multi-Edit Repair Search (Dedicated Scratch Pool)
// Completely isolated from GSS buffers and existing ParseHead/ASTNode memory.
// ----------------------------------------------------------------------------
const LOP_ROOT: u8 = 0;
const LOP_SHIFT: u8 = 1;
const LOP_INSERT_TERM: u8 = 2;
const LOP_INSERT_NT: u8 = 3;
const LOP_DELETE: u8 = 4;

const localParent = new StaticArray<i32>(MAX_LOCAL_NODES);
const localState = new StaticArray<i32>(MAX_LOCAL_NODES);
const localPos = new StaticArray<u32>(MAX_LOCAL_NODES);
const localOp = new StaticArray<u8>(MAX_LOCAL_NODES);
const localSym = new StaticArray<i32>(MAX_LOCAL_NODES);
const localCost = new StaticArray<i32>(MAX_LOCAL_NODES);
const localFScore = new StaticArray<i32>(MAX_LOCAL_NODES);
const localEdits = new StaticArray<u8>(MAX_LOCAL_NODES);
const localShifts = new StaticArray<u8>(MAX_LOCAL_NODES);
const localExpanded = new StaticArray<u8>(MAX_LOCAL_NODES);
const localPathBuf = new StaticArray<i32>(MAX_LOCAL_NODES);
const localHeap = new StaticArray<i32>(MAX_LOCAL_NODES);
let localHeapLen: i32 = 0;

@inline
function localNodeLess(a: i32, b: i32): bool {
  let fa = unchecked(localFScore[a]);
  let fb = unchecked(localFScore[b]);
  if (fa != fb) return fa < fb;
  let ea = unchecked(localEdits[a]);
  let eb = unchecked(localEdits[b]);
  if (ea != eb) return ea < eb;
  return a < b;
}

@inline
function localHeapPush(nodeIdx: i32): void {
  let i = localHeapLen++;
  unchecked(localHeap[i] = nodeIdx);
  while (i > 0) {
    let p = (i - 1) >> 1;
    let pNode = unchecked(localHeap[p]);
    if (localNodeLess(nodeIdx, pNode)) {
      unchecked(localHeap[i] = pNode);
      unchecked(localHeap[p] = nodeIdx);
      i = p;
    } else {
      break;
    }
  }
}

@inline
function localHeapPop(): i32 {
  if (localHeapLen <= 0) return -1;
  let top = unchecked(localHeap[0]);
  let last = unchecked(localHeap[--localHeapLen]);
  if (localHeapLen > 0) {
    unchecked(localHeap[0] = last);
    let i: i32 = 0;
    while (true) {
      let left = (i << 1) + 1;
      let right = left + 1;
      let smallest = i;
      if (left < localHeapLen && localNodeLess(unchecked(localHeap[left]), unchecked(localHeap[smallest]))) {
        smallest = left;
      }
      if (right < localHeapLen && localNodeLess(unchecked(localHeap[right]), unchecked(localHeap[smallest]))) {
        smallest = right;
      }
      if (smallest == i) break;
      let tmp = unchecked(localHeap[i]);
      unchecked(localHeap[i] = unchecked(localHeap[smallest]));
      unchecked(localHeap[smallest] = tmp);
      i = smallest;
    }
  }
  return top;
}

/**
 * Bounded deterministic A* local repair search (up to `MAX_LOCAL_EDITS` edits,
 * `MAX_LOCAL_EXPANSIONS` expansions, confirmed by `LOCAL_CONFIRM_SHIFTS` real token shifts).
 * Materializes only the confirmed edit prefix onto `head` so real tokens are shifted normally
 * by the main GLR loop. Never mutates existing heads; always falls through cleanly if exhausted.
 */
export function tryLocalAStarRepair(head: ParseHead, token: i32, pos: u32): boolean {
  if (head.consecutiveInsertions >= 5 || token == TOKEN_EOF) return false;
  if (head.state < 0 || head.state >= action_offsets.length) return false;

  let nodeCount: i32 = 1;
  unchecked(localParent[0] = -1);
  unchecked(localState[0] = head.state);
  unchecked(localPos[0] = pos);
  unchecked(localOp[0] = LOP_ROOT);
  unchecked(localSym[0] = 0);
  unchecked(localCost[0] = 0);
  let rootMrd: i32 = head.state < mrd_data.length ? (mrd_data[head.state] as i32) : 0;
  unchecked(localFScore[0] = rootMrd * 10);
  unchecked(localEdits[0] = 0);
  unchecked(localShifts[0] = 0);
  unchecked(localExpanded[0] = 0);
  localHeapLen = 0;
  localHeapPush(0);

  let expansions: i32 = 0;
  let emittedCount: i32 = 0;

  while (expansions < MAX_LOCAL_EXPANSIONS) {
    // O(log K) deterministic binary min-heap pop: (fScore, edits, nodeIdx)
    let bestIdx: i32 = localHeapPop();
    if (bestIdx == -1) break;
    unchecked(localExpanded[bestIdx] = 1);
    expansions++;

    let curSt = unchecked(localState[bestIdx]);
    let curP = unchecked(localPos[bestIdx]);
    let curCost = unchecked(localCost[bestIdx]);
    let curEdits = unchecked(localEdits[bestIdx]);
    let curShifts = unchecked(localShifts[bestIdx]);

    // Determine lookahead token at (curP, curSt)
    let curTok: i32;
    let curTokEnd: u32;
    if (curP == pos && curEdits == 0) {
      curTok = token;
      let tL = lexLen > 0 ? lexLen : 1;
      curTokEnd = srcLexPos + tL;
    } else if (curP >= inputLength) {
      curTok = TOKEN_EOF;
      curTokEnd = inputLength;
    } else {
      curTok = cachedPeekNextTokenInState(curP, curSt);
      curTokEnd = recLastPeekEnd > curP ? recLastPeekEnd : curP + 1;
    }

    // Check confirmation: >= LOCAL_CONFIRM_SHIFTS real shifts after >= 1 edit,
    // OR reached EOF with a state that can accept/reduce on EOF after >= 1 edit.
    let confirmedByShifts = curEdits > 0 && (curShifts as i32) >= LOCAL_CONFIRM_SHIFTS;
    let confirmedByEof = curEdits > 0 && curTok == TOKEN_EOF && stateCanAccept(null, curSt, TOKEN_EOF, 0, 0) > 0;
    if (confirmedByShifts || confirmedByEof) {
      // Reconstruct path from root to bestIdx into localPathBuf
      let pathLen: i32 = 0;
      let walk: i32 = bestIdx;
      while (walk > 0 && pathLen < MAX_LOCAL_NODES) {
        unchecked(localPathBuf[pathLen++] = walk);
        walk = unchecked(localParent[walk]);
      }
      // Materialize ONLY the leading edit operations (stop at first LOP_SHIFT)
      let matHead = head;
      let matBalance = head.balanceHash;
      let matPos = pos;
      let matEdits = 0;
      let diagStart = srcLexPos;
      let diagEnd = srcLexPos + (lexLen > 0 ? lexLen : 1);

      for (let pi: i32 = pathLen - 1; pi >= 0; pi--) {
        let ni = unchecked(localPathBuf[pi]);
        let op = unchecked(localOp[ni]);
        if (op == LOP_SHIFT) break;
        let sym = unchecked(localSym[ni]);
        let nextSt = unchecked(localState[ni]);
        let nextP = unchecked(localPos[ni]);
        if (op == LOP_INSERT_TERM || op == LOP_INSERT_NT) {
          let insNode = allocNode(sym as u16, 0, 0, 0, false);
          setNodeFlags(insNode, FLAG_IS_INSERTED | FLAG_HAS_ERROR);
          let stepCost: i32 =
            op == LOP_INSERT_NT
              ? ERROR_COST_PER_MISSING_TREE + 20
              : (sym < token_insert_costs.length ? (token_insert_costs[sym] as i32) : 1) * ERROR_COST_PER_MISSING_TREE;
          let nextTail = pushDiagnostic(matHead.errorTail, diagStart, diagEnd, sym as u32, 1, sym as u32, 0);
          matBalance = op == LOP_INSERT_TERM ? computeNextBalanceHash(matBalance, sym) : matBalance;
          matHead = allocParseHead(
            nextSt,
            insNode,
            matHead,
            matPos,
            matHead.scannerState,
            matHead.errorCost + stepCost,
            0,
            matBalance,
            matHead.consecutiveInsertions + 1,
            matHead.dynamicPrec,
            matHead.pendingPadding,
            nextTail
          );
          matEdits++;
        } else if (op == LOP_DELETE) {
          let delLen = nextP > matPos ? nextP - matPos : 1;
          let errLeaf = allocNode(NODE_TYPE_ERROR, 0, delLen, 0, false);
          setNodeFlags(errLeaf, FLAG_HAS_ERROR);
          let isExtra = isExtraCloser(matBalance, sym);
          let nextTail = pushDiagnostic(matHead.errorTail, matPos, nextP, sym as u32, isExtra ? 6 : 2, 0, 0);
          matPos = nextP;
          let delCostMat: i32 = ERROR_COST_PER_SKIPPED_TREE + (isExtra ? -50 : (delLen as i32) * ERROR_COST_PER_SKIPPED_CHAR + 80);
          matHead = allocParseHead(
            nextSt,
            errLeaf,
            matHead,
            matPos,
            matHead.scannerState,
            matHead.errorCost + delCostMat,
            0,
            matBalance,
            0,
            matHead.dynamicPrec,
            0,
            nextTail
          );
          matEdits++;
        }
      }

      if (matEdits > 0) {
        pushNextHead(changetype<u32>(matHead));
        emittedCount++;
        if (emittedCount >= 2) return true;
      }
      continue;
    }

    // Transition 1: Real shift (cost 0, increments shiftsConfirmed)
    if (curTok != TOKEN_EOF && nodeCount < MAX_LOCAL_NODES) {
      let shiftTarget = findShiftTarget(curSt, curTok as u16);
      if (shiftTarget != -1) {
        let idx = nodeCount++;
        unchecked(localParent[idx] = bestIdx);
        unchecked(localState[idx] = shiftTarget);
        unchecked(localPos[idx] = curTokEnd);
        unchecked(localOp[idx] = LOP_SHIFT);
        unchecked(localSym[idx] = curTok);
        unchecked(localCost[idx] = curCost);
        let hMrd: i32 = shiftTarget < mrd_data.length ? (mrd_data[shiftTarget] as i32) : 0;
        unchecked(localFScore[idx] = curCost + hMrd * 10);
        unchecked(localEdits[idx] = curEdits);
        unchecked(localShifts[idx] = curShifts + 1);
        unchecked(localExpanded[idx] = 0);
        localHeapPush(idx);
      }
    }

    // Only allow edits before real shifts begin (prefix repair model) and within MAX_LOCAL_EDITS
    if (curShifts == 0 && (curEdits as i32) < MAX_LOCAL_EDITS && curSt >= 0 && curSt < action_offsets.length) {
      // Transition 2: Cheap terminal insertion (up to 4 lowest-MRD candidates)
      let actOff = action_offsets[curSt];
      if (actOff >= 0 && actOff < action_data.length) {
        let rCount = action_data[actOff];
        let rIdx = actOff + 1;
        let insertedCands = 0;
        for (let j = 0; j < rCount && insertedCands < 4 && nodeCount < MAX_LOCAL_NODES; j++) {
          let sym = action_data[rIdx++];
          let actCount = action_data[rIdx++];
          for (let a = 0; a < actCount; a++) {
            let aType = action_data[rIdx++];
            let aTarget = action_data[rIdx++];
            if (aType == ACTION_SHIFT && sym > 0 && sym <= MAX_TERMINAL_ID) {
              let insCost: i32 = sym < token_insert_costs.length ? (token_insert_costs[sym] as i32) : 50;
              if (insCost <= 5 && insertedCands < 4 && nodeCount < MAX_LOCAL_NODES) {
                let nCost = curCost + insCost * ERROR_COST_PER_MISSING_TREE;
                let hMrd: i32 = aTarget >= 0 && aTarget < mrd_data.length ? (mrd_data[aTarget] as i32) : 0;
                let idx = nodeCount++;
                unchecked(localParent[idx] = bestIdx);
                unchecked(localState[idx] = aTarget);
                unchecked(localPos[idx] = curP);
                unchecked(localOp[idx] = LOP_INSERT_TERM);
                unchecked(localSym[idx] = sym);
                unchecked(localCost[idx] = nCost);
                unchecked(localFScore[idx] = nCost + hMrd * 10);
                unchecked(localEdits[idx] = curEdits + 1);
                unchecked(localShifts[idx] = 0);
                unchecked(localExpanded[idx] = 0);
                localHeapPush(idx);
                insertedCands++;
              }
            }
          }
        }
      }

      // Transition 3: Non-terminal placeholder insertion via precomputed_nt_repairs
      if (
        changetype<usize>(precomputed_nt_repairs) != 0 &&
        curTok > 0 &&
        curTok <= MAX_TERMINAL_ID &&
        nodeCount < MAX_LOCAL_NODES
      ) {
        let ntRow = precomputed_nt_repairs_row.length > curSt ? precomputed_nt_repairs_row[curSt] : curSt;
        let bestNt = precomputed_nt_repairs[ntRow * (MAX_TERMINAL_ID + 1) + curTok];
        if (bestNt > 0) {
          let ntTarget = lookupGoto(curSt, bestNt);
          if (ntTarget != -1) {
            let nCost = curCost + ERROR_COST_PER_MISSING_TREE + 20;
            let hMrd: i32 = ntTarget < mrd_data.length ? (mrd_data[ntTarget] as i32) : 0;
            let idx = nodeCount++;
            unchecked(localParent[idx] = bestIdx);
            unchecked(localState[idx] = ntTarget);
            unchecked(localPos[idx] = curP);
            unchecked(localOp[idx] = LOP_INSERT_NT);
            unchecked(localSym[idx] = bestNt);
            unchecked(localCost[idx] = nCost);
            unchecked(localFScore[idx] = nCost + hMrd * 10);
            unchecked(localEdits[idx] = curEdits + 1);
            unchecked(localShifts[idx] = 0);
            unchecked(localExpanded[idx] = 0);
            localHeapPush(idx);
          }
        }
      }

      // Transition 4: Delete current token (blocked on sync tokens & matching closing brackets when balanced;
      // mismatched or extra closers remain deletable)
      if (
        curTok != TOKEN_EOF &&
        nodeCount < MAX_LOCAL_NODES &&
        !(curTok >= 0 && curTok < token_delete_costs.length && token_delete_costs[curTok] >= 1000) &&
        !(
          (head.balanceHash & 0xff) > 0 &&
          curTok >= 0 &&
          curTok < token_bracket_deltas.length &&
          token_bracket_deltas[curTok] < 0 &&
          !isMismatchedCloser(head.balanceHash, curTok)
        )
      ) {
        let delCrossesNl = false;
        let pScan = curP;
        while (pScan < curTokEnd && pScan < inputLength) {
          let ch = peekChar(pScan);
          if (ch == 10 || ch == 13) {
            delCrossesNl = true;
            break;
          }
          if (ch != 32 && ch != 9) break;
          pScan++;
        }
        let delLenEst: i32 = curTokEnd > curP ? ((curTokEnd - curP) as i32) : 1;
        let extraDelPen: i32 = isExtraCloser(head.balanceHash, curTok)
          ? -50
          : (delCrossesNl ? PENALTY_DELETE_NEWLINE_CROSS : 0) + delLenEst * ERROR_COST_PER_SKIPPED_CHAR + 80;
        let nCost = curCost + ERROR_COST_PER_SKIPPED_TREE + extraDelPen;
        let hMrd: i32 = curSt < mrd_data.length ? (mrd_data[curSt] as i32) : 0;
        let idx = nodeCount++;
        unchecked(localParent[idx] = bestIdx);
        unchecked(localState[idx] = curSt);
        unchecked(localPos[idx] = curTokEnd);
        unchecked(localOp[idx] = LOP_DELETE);
        unchecked(localSym[idx] = curTok);
        unchecked(localCost[idx] = nCost);
        unchecked(localFScore[idx] = nCost + hMrd * 10);
        unchecked(localEdits[idx] = curEdits + 1);
        unchecked(localShifts[idx] = 0);
        unchecked(localExpanded[idx] = 0);
        localHeapPush(idx);
      }
    }
  }

  return emittedCount > 0;
}

/**
 * Tree-sitter 1-Token Missing Insertion + MRD EOF Completion.
 * Checks if inserting a single expected delimiter or non-terminal placeholder allows shifting
 * the upcoming lookahead token. At EOF, performs MRD-guided completion.
 */
export function recoverMissingToken(head: ParseHead, token: i32, pos: u32): boolean {
  g_missingConfirmedTwoTokens = false;
  if (head.consecutiveInsertions >= 6) return false;
  if (token == TOKEN_EOF) {
    g_missingConfirmedTwoTokens = true;
    return recoverAtEof(head, pos);
  }
  return tryRecoverMissingInState(head, head.state, token, pos, 0);
}
