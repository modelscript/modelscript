// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-time PikeVM Thompson NFA regular expression matcher (`@modelscript/std/regex/nfa`).
// Zero backtracking (guaranteed O(n * m) matching), supports capture groups, lazy quantifiers,
// multiline/dotAll flags, and Unicode property classes `\p{L}`, `\p{N}`, `\p{Z}`.
import { Error } from "@modelscript/std/core/error";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  decodeUtf8WithNext,
  isUnicodeAlphabetic,
  isUnicodeNumeric,
  isUnicodeWhitespace,
} from "@modelscript/std/text/unicode";
import {
  CharClass,
  NfaState,
  OP_ANY,
  OP_ANY_DOTALL,
  OP_BOL,
  OP_BOL_ML,
  OP_CLASS,
  OP_EOL,
  OP_EOL_ML,
  OP_LITERAL,
  OP_LITERAL_CI,
  OP_MATCH,
  OP_NWB,
  OP_SAVE,
  OP_SPLIT,
  OP_UNICODE_CLASS,
  OP_UTF8_CLASS,
  OP_WB,
  RegexFlags,
  UCLASS_LETTER,
  UCLASS_NEG,
  UCLASS_NUMBER,
  UCLASS_SEPARATOR,
  Utf8CharClass,
  asciiLower,
  classContains,
  compileNfaWithFlags,
  utf8ClassContains,
} from "./compiler";

const NUM_RING_SLOTS: isize = 5;

export struct RegexMatch {
  start: i32;
  end: i32;
  groupCount: i32;
  caps: i32*;

  groupStart(index: i32): i32 {
    if (index == 0) return this.start;
    if (index < 1 || index > this.groupCount || (this.caps as usize) == 0) return -1;
    unsafe {
      return this.caps[(index - 1) * 2];
    }
  }

  groupEnd(index: i32): i32 {
    if (index == 0) return this.end;
    if (index < 1 || index > this.groupCount || (this.caps as usize) == 0) return -1;
    unsafe {
      return this.caps[(index - 1) * 2 + 1];
    }
  }

  groupText(text: String, index: i32): String {
    let s = this.groupStart(index);
    let e = this.groupEnd(index);
    if (s < 0 || e < s || (e as isize) > text.len) return String.new(0, 0);
    return text.slice(s as isize, e as isize);
  }
}

function isWordByte(b: i32): bool {
  return (b >= 48 && b <= 57) ||
    (b >= 65 && b <= 90) ||
    (b >= 97 && b <= 122) ||
    b == 95;
}

function matchUnicodeClass(val: i32, cp: i32): bool {
  let negated = (val & UCLASS_NEG) != 0;
  let kind = val & 15;
  let hit = false;
  if (kind == UCLASS_LETTER) hit = isUnicodeAlphabetic(cp);
  else if (kind == UCLASS_NUMBER) hit = isUnicodeNumeric(cp);
  else if (kind == UCLASS_SEPARATOR) hit = isUnicodeWhitespace(cp);
  return !hit if negated else hit;
}

export class Regex {
  private states: Vector<NfaState>;
  private classes: Vector<CharClass>;
  private utf8Classes: Vector<Utf8CharClass>;
  private startState: i32;
  private groupCount: i32;

  constructor(
    states: Vector<NfaState>,
    classes: Vector<CharClass>,
    startState: i32,
    groupCount: i32 = 0,
    utf8Classes: Vector<Utf8CharClass> = new Vector<Utf8CharClass>(0)
  ) {
    this.states = states;
    this.classes = classes;
    this.utf8Classes = utf8Classes;
    this.startState = startState;
    this.groupCount = groupCount;
  }

  static compile(pattern: String): Regex throws Error {
    let nfa = compileNfaWithFlags(pattern, RegexFlags.none());
    return new Regex(nfa.states, nfa.classes, nfa.startState, nfa.groupCount, nfa.utf8Classes);
  }

  static compileIgnoreCase(pattern: String): Regex throws Error {
    let nfa = compileNfaWithFlags(pattern, RegexFlags.of(true, false, false));
    return new Regex(nfa.states, nfa.classes, nfa.startState, nfa.groupCount, nfa.utf8Classes);
  }

  static compileWithFlags(pattern: String, flags: RegexFlags): Regex throws Error {
    let nfa = compileNfaWithFlags(pattern, flags);
    return new Regex(nfa.states, nfa.classes, nfa.startState, nfa.groupCount, nfa.utf8Classes);
  }

  private addEpsilon(
    targetList: i32*,
    targetSlots: i32*,
    targetLen: i32,
    stateIdx: i32,
    textData: u8*,
    pos: isize,
    textLen: isize,
    seenRow: i32*,
    gen: i32,
    stack: i32*,
    slotCount: isize,
    workSlots: i32*,
    undoVals: i32*
  ): i32 {
    if (stateIdx < 0) return targetLen;
    let outLen = targetLen;
    let sp: isize = 0;
    let undoSp: isize = 0;
    unsafe {
      stack[sp] = stateIdx;
      sp += 1;
      while (sp > 0) {
        sp -= 1;
        let sIdx = stack[sp];
        if (sIdx < 0) {
          let undoSlot = -(sIdx + 1);
          undoSp -= 1;
          workSlots[undoSlot] = undoVals[undoSp];
          continue;
        }
        if (seenRow[sIdx] == gen) continue;
        seenRow[sIdx] = gen;
        let st = this.states.getUnchecked(sIdx as isize);
        if (st.op == OP_SPLIT) {
          if (st.out1 >= 0) {
            stack[sp] = st.out1;
            sp += 1;
          }
          if (st.out >= 0) {
            stack[sp] = st.out;
            sp += 1;
          }
        } else if (st.op == OP_SAVE) {
          if (slotCount > 0 && st.val >= 0 && (st.val as isize) < slotCount) {
            let svIdx = st.val as isize;
            undoVals[undoSp] = workSlots[svIdx];
            undoSp += 1;
            workSlots[svIdx] = pos as i32;
            stack[sp] = -(st.val + 1);
            sp += 1;
          }
          if (st.out >= 0) {
            stack[sp] = st.out;
            sp += 1;
          }
        } else if (st.op == OP_BOL) {
          if (pos == 0 && st.out >= 0) {
            stack[sp] = st.out;
            sp += 1;
          }
        } else if (st.op == OP_BOL_ML) {
          if ((pos == 0 || textData[pos - 1] == 10u8) && st.out >= 0) {
            stack[sp] = st.out;
            sp += 1;
          }
        } else if (st.op == OP_EOL) {
          if (pos == textLen && st.out >= 0) {
            stack[sp] = st.out;
            sp += 1;
          }
        } else if (st.op == OP_EOL_ML) {
          if ((pos == textLen || textData[pos] == 10u8) && st.out >= 0) {
            stack[sp] = st.out;
            sp += 1;
          }
        } else if (st.op == OP_WB) {
          let prevWord = pos > 0 && isWordByte(textData[pos - 1] as i32);
          let currWord = pos < textLen && isWordByte(textData[pos] as i32);
          if (prevWord != currWord && st.out >= 0) {
            stack[sp] = st.out;
            sp += 1;
          }
        } else if (st.op == OP_NWB) {
          let prevWord = pos > 0 && isWordByte(textData[pos - 1] as i32);
          let currWord = pos < textLen && isWordByte(textData[pos] as i32);
          if (prevWord == currWord && st.out >= 0) {
            stack[sp] = st.out;
            sp += 1;
          }
        } else {
          targetList[outLen] = sIdx;
          if (slotCount > 0) {
            let dstOff = (outLen as isize) * slotCount;
            for (let k: isize = 0; k < slotCount; k += 1) {
              targetSlots[dstOff + k] = workSlots[k];
            }
          }
          outLen += 1;
        }
      }
    }
    return outLen;
  }

  // PikeVM execution starting at `startPos`.
  // Returns match end byte index (respecting greedy/lazy priority), or -1.
  // When `outCaps != null` and `this.groupCount > 0`, writes `groupCount * 2` capture indices.
  @alloc(ManualScratch)
  private execAt(text: String, startPos: isize, outCaps: i32*): i32 {
    let textLen = text.len;
    if (startPos < 0 || startPos > textLen) return -1;
    let textData = text.data;
    let n = this.states.len;
    let cnt = n if n > 0 else 1;
    let slotCount: isize = (this.groupCount * 2) as isize;
    let trackCaps = slotCount > 0;
    let ringStates = cnt * NUM_RING_SLOTS;

    let mark = scratchMark();
    let bestMatch: i32 = -1;
    unsafe {
      let lists = scratchAlloc((ringStates as usize) * 4) as i32*;
      let seen = scratchAlloc((ringStates as usize) * 4) as i32*;
      let stackCap = cnt * 4 + 64;
      let stack = scratchAlloc((stackCap as usize) * 4) as i32*;
      let listLens = scratchAlloc((NUM_RING_SLOTS as usize) * 4) as i32*;
      let gens = scratchAlloc((NUM_RING_SLOTS as usize) * 4) as i32*;
      let nextPosBuf = scratchAlloc(8) as isize*;

      let slotPool: i32* = 0 as i32*;
      let workSlots: i32* = 0 as i32*;
      let undoVals: i32* = 0 as i32*;
      let bestSlots: i32* = 0 as i32*;
      if (trackCaps) {
        slotPool = scratchAlloc(((ringStates * slotCount) as usize) * 4) as i32*;
        workSlots = scratchAlloc((slotCount as usize) * 4) as i32*;
        undoVals = scratchAlloc(((cnt * 2 + 64) as usize) * 4) as i32*;
        bestSlots = scratchAlloc((slotCount as usize) * 4) as i32*;
        for (let k: isize = 0; k < slotCount; k += 1) {
          workSlots[k] = -1;
          bestSlots[k] = -1;
        }
      }

      for (let zi: isize = 0; zi < ringStates; zi += 1) seen[zi] = 0;
      for (let r: isize = 0; r < NUM_RING_SLOTS; r += 1) {
        listLens[r] = 0;
        gens[r] = 1;
      }

      let curRing: isize = 0;
      listLens[curRing] = this.addEpsilon(
        lists,
        slotPool,
        0,
        this.startState,
        textData,
        startPos,
        textLen,
        seen,
        gens[curRing],
        stack,
        slotCount,
        workSlots,
        undoVals
      );

      let maxPendingPos = startPos;
      let pos = startPos;

      while (pos <= textLen && pos <= maxPendingPos) {
        let curLen = listLens[curRing];
        if (curLen > 0) {
          let curList = (lists as usize + ((curRing * cnt) as usize) * 4) as i32*;
          let curSlots = (slotPool as usize + ((curRing * cnt * slotCount) as usize) * 4) as i32*;
          let canAdvance = pos < textLen;
          let byte = (textData[pos] as i32) if canAdvance else -1;
          let decodedCp: i32 = -1;
          let decodedStep: isize = 0;
          let didDecode = false;

          for (let i = 0; i < curLen; i += 1) {
            let sIdx = curList[i];
            let st = this.states.getUnchecked(sIdx as isize);
            if (st.op == OP_MATCH) {
              bestMatch = pos as i32;
              if (trackCaps) {
                let srcOff = (i as isize) * slotCount;
                for (let k: isize = 0; k < slotCount; k += 1) {
                  bestSlots[k] = curSlots[srcOff + k];
                }
              }
              // Highest-priority thread matched at `pos`; cut off lower-priority threads.
              break;
            }
            if (!canAdvance) continue;

            let step: isize = 0;
            if (st.op == OP_LITERAL) {
              if (byte == st.val) step = 1;
            } else if (st.op == OP_LITERAL_CI) {
              if (asciiLower(byte) == st.val) step = 1;
            } else if (st.op == OP_ANY || st.op == OP_ANY_DOTALL) {
              if (st.op == OP_ANY_DOTALL || byte != 10) {
                if (!didDecode) {
                  didDecode = true;
                  decodedCp = decodeUtf8WithNext(textData, textLen, pos, nextPosBuf);
                  if (decodedCp >= 0) {
                    decodedStep = nextPosBuf[0] - pos;
                    if (decodedStep < 1 || decodedStep > 4) decodedCp = -1;
                  }
                }
                step = decodedStep if decodedCp >= 0 else 1;
              }
            } else if (st.op == OP_CLASS) {
              if (classContains(this.classes.getUnchecked(st.val as isize), byte)) step = 1;
            } else if (st.op == OP_UNICODE_CLASS) {
              if (!didDecode) {
                didDecode = true;
                decodedCp = decodeUtf8WithNext(textData, textLen, pos, nextPosBuf);
                if (decodedCp >= 0) {
                  decodedStep = nextPosBuf[0] - pos;
                  if (decodedStep < 1 || decodedStep > 4) decodedCp = -1;
                }
              }
              if (decodedCp >= 0 && matchUnicodeClass(st.val, decodedCp)) {
                step = decodedStep;
              }
            } else if (st.op == OP_UTF8_CLASS) {
              if (!didDecode) {
                didDecode = true;
                decodedCp = decodeUtf8WithNext(textData, textLen, pos, nextPosBuf);
                if (decodedCp >= 0) {
                  decodedStep = nextPosBuf[0] - pos;
                  if (decodedStep < 1 || decodedStep > 4) decodedCp = -1;
                }
              }
              if (decodedCp >= 0 && utf8ClassContains(this.utf8Classes.getUnchecked(st.val as isize), decodedCp)) {
                step = decodedStep;
              }
            }

            if (step > 0 && st.out >= 0) {
              let nextRing = curRing + step;
              if (nextRing >= NUM_RING_SLOTS) nextRing -= NUM_RING_SLOTS;
              let dstList = (lists as usize + ((nextRing * cnt) as usize) * 4) as i32*;
              let dstSlots = (slotPool as usize + ((nextRing * cnt * slotCount) as usize) * 4) as i32*;
              let dstSeen = (seen as usize + ((nextRing * cnt) as usize) * 4) as i32*;
              if (trackCaps) {
                let srcOff = (i as isize) * slotCount;
                for (let k: isize = 0; k < slotCount; k += 1) {
                  workSlots[k] = curSlots[srcOff + k];
                }
              }
              let targetPos = pos + step;
              listLens[nextRing] = this.addEpsilon(
                dstList,
                dstSlots,
                listLens[nextRing],
                st.out,
                textData,
                targetPos,
                textLen,
                dstSeen,
                gens[nextRing],
                stack,
                slotCount,
                workSlots,
                undoVals
              );
              if (targetPos > maxPendingPos) maxPendingPos = targetPos;
            }
          }
        }

        // Reset current ring slot for reuse.
        listLens[curRing] = 0;
        gens[curRing] += 1;
        curRing += 1;
        if (curRing >= NUM_RING_SLOTS) curRing = 0;
        pos += 1;
      }

      if (bestMatch >= 0 && trackCaps && (outCaps as usize) != 0) {
        for (let k: isize = 0; k < slotCount; k += 1) {
          outCaps[k] = bestSlots[k];
        }
      }
    }

    scratchReset(mark);
    return bestMatch;
  }

  private buildMatch(start: i32, end: i32, scratchCaps: i32*): RegexMatch {
    if (this.groupCount <= 0) {
      return RegexMatch { start: start, end: end, groupCount: 0, caps: 0 as i32* };
    }
    let slotCount: isize = (this.groupCount * 2) as isize;
    unsafe {
      let buf = alloc((slotCount as usize) * 4) as i32*;
      for (let k: isize = 0; k < slotCount; k += 1) {
        buf[k] = scratchCaps[k];
      }
      return RegexMatch { start: start, end: end, groupCount: this.groupCount, caps: buf };
    }
  }

  // Attempts to match starting at `startPos`. Thread-safe & zero persistent allocation.
  // Returns the end byte index of the match (respecting greedy/lazy priority), or -1.
  findEnd(text: String, startPos: isize): i32 {
    return this.execAt(text, startPos, 0 as i32*);
  }

  // Single-pass O(n * m) unanchored PikeVM returning the leftmost match start byte index, or -1.
  @alloc(ManualScratch)
  private execUnanchored(text: String): i32 {
    let textLen = text.len;
    let textData = text.data;
    let n = this.states.len;
    let cnt = n if n > 0 else 1;
    let ringStates = cnt * NUM_RING_SLOTS;

    let mark = scratchMark();
    let bestStart: i32 = -1;
    unsafe {
      let lists = scratchAlloc((ringStates as usize) * 4) as i32*;
      let starts = scratchAlloc((ringStates as usize) * 4) as i32*;
      let seen = scratchAlloc((ringStates as usize) * 4) as i32*;
      let stackCap = cnt * 4 + 64;
      let stack = scratchAlloc((stackCap as usize) * 4) as i32*;
      let listLens = scratchAlloc((NUM_RING_SLOTS as usize) * 4) as i32*;
      let gens = scratchAlloc((NUM_RING_SLOTS as usize) * 4) as i32*;
      let nextPosBuf = scratchAlloc(8) as isize*;
      let dummySlots = 0 as i32*;

      for (let zi: isize = 0; zi < ringStates; zi += 1) seen[zi] = 0;
      for (let r: isize = 0; r < NUM_RING_SLOTS; r += 1) {
        listLens[r] = 0;
        gens[r] = 1;
      }

      let curRing: isize = 0;
      let pos: isize = 0;

      while (pos <= textLen) {
        let curLen = listLens[curRing];
        let curList = (lists as usize + ((curRing * cnt) as usize) * 4) as i32*;
        let curStarts = (starts as usize + ((curRing * cnt) as usize) * 4) as i32*;
        let curSeen = (seen as usize + ((curRing * cnt) as usize) * 4) as i32*;

        // Inject a fresh start thread at UTF-8 char boundaries while no match is found yet.
        let isBoundary = pos == 0 || pos == textLen || ((textData[pos] as i32) & 0xC0) != 0x80;
        if (bestStart < 0 && isBoundary) {
          let addedEnd = this.addEpsilon(
            curList,
            dummySlots,
            curLen,
            this.startState,
            textData,
            pos,
            textLen,
            curSeen,
            gens[curRing],
            stack,
            0,
            dummySlots,
            dummySlots
          );
          for (let ai = curLen; ai < addedEnd; ai += 1) {
            curStarts[ai] = pos as i32;
          }
          curLen = addedEnd;
          listLens[curRing] = curLen;
        }

        let anyLiveBeforeBest = false;
        let canAdvance = pos < textLen;
        let byte = (textData[pos] as i32) if canAdvance else -1;
        let decodedCp: i32 = -1;
        let decodedStep: isize = 0;
        let didDecode = false;

        for (let i = 0; i < curLen; i += 1) {
          let thStart = curStarts[i];
          if (bestStart >= 0 && thStart > bestStart) continue;
          let sIdx = curList[i];
          let st = this.states.getUnchecked(sIdx as isize);
          if (st.op == OP_MATCH) {
            if (bestStart < 0 || thStart < bestStart) {
              bestStart = thStart;
            }
            continue;
          }
          if (bestStart >= 0 && thStart == bestStart) {
            // Already matched at `bestStart`; no need to keep advancing this start.
            continue;
          }
          if (!canAdvance) continue;
          anyLiveBeforeBest = true;

          let step: isize = 0;
          if (st.op == OP_LITERAL) {
            if (byte == st.val) step = 1;
          } else if (st.op == OP_LITERAL_CI) {
            if (asciiLower(byte) == st.val) step = 1;
          } else if (st.op == OP_ANY || st.op == OP_ANY_DOTALL) {
            if (st.op == OP_ANY_DOTALL || byte != 10) {
              if (!didDecode) {
                didDecode = true;
                decodedCp = decodeUtf8WithNext(textData, textLen, pos, nextPosBuf);
                if (decodedCp >= 0) {
                  decodedStep = nextPosBuf[0] - pos;
                  if (decodedStep < 1 || decodedStep > 4) decodedCp = -1;
                }
              }
              step = decodedStep if decodedCp >= 0 else 1;
            }
          } else if (st.op == OP_CLASS) {
            if (classContains(this.classes.getUnchecked(st.val as isize), byte)) step = 1;
          } else if (st.op == OP_UNICODE_CLASS) {
            if (!didDecode) {
              didDecode = true;
              decodedCp = decodeUtf8WithNext(textData, textLen, pos, nextPosBuf);
              if (decodedCp >= 0) {
                decodedStep = nextPosBuf[0] - pos;
                if (decodedStep < 1 || decodedStep > 4) decodedCp = -1;
              }
            }
            if (decodedCp >= 0 && matchUnicodeClass(st.val, decodedCp)) {
              step = decodedStep;
            }
          } else if (st.op == OP_UTF8_CLASS) {
            if (!didDecode) {
              didDecode = true;
              decodedCp = decodeUtf8WithNext(textData, textLen, pos, nextPosBuf);
              if (decodedCp >= 0) {
                decodedStep = nextPosBuf[0] - pos;
                if (decodedStep < 1 || decodedStep > 4) decodedCp = -1;
              }
            }
            if (decodedCp >= 0 && utf8ClassContains(this.utf8Classes.getUnchecked(st.val as isize), decodedCp)) {
              step = decodedStep;
            }
          }

          if (step > 0 && st.out >= 0) {
            let nextRing = curRing + step;
            if (nextRing >= NUM_RING_SLOTS) nextRing -= NUM_RING_SLOTS;
            let dstList = (lists as usize + ((nextRing * cnt) as usize) * 4) as i32*;
            let dstStarts = (starts as usize + ((nextRing * cnt) as usize) * 4) as i32*;
            let dstSeen = (seen as usize + ((nextRing * cnt) as usize) * 4) as i32*;
            let prevLen = listLens[nextRing];
            let nextLen = this.addEpsilon(
              dstList,
              dummySlots,
              prevLen,
              st.out,
              textData,
              pos + step,
              textLen,
              dstSeen,
              gens[nextRing],
              stack,
              0,
              dummySlots,
              dummySlots
            );
            for (let ai = prevLen; ai < nextLen; ai += 1) {
              dstStarts[ai] = thStart;
            }
            // If an already-present state is reached by an earlier startPos, prefer the earlier start.
            if (nextLen == prevLen) {
              for (let ei = 0; ei < prevLen; ei += 1) {
                if (dstList[ei] == st.out && thStart < dstStarts[ei]) {
                  dstStarts[ei] = thStart;
                }
              }
            }
            listLens[nextRing] = nextLen;
          }
        }

        // Reset current ring slot.
        listLens[curRing] = 0;
        gens[curRing] += 1;
        curRing += 1;
        if (curRing >= NUM_RING_SLOTS) curRing = 0;

        if (bestStart >= 0 && !anyLiveBeforeBest) {
          // Check whether any pending ring slot still holds a thread with startPos < bestStart.
          let pendingEarlier = false;
          for (let r: isize = 0; r < NUM_RING_SLOTS; r += 1) {
            let rl = listLens[r];
            if (rl > 0) {
              let rStarts = (starts as usize + ((r * cnt) as usize) * 4) as i32*;
              for (let k = 0; k < rl; k += 1) {
                if (rStarts[k] < bestStart) {
                  pendingEarlier = true;
                  break;
                }
              }
            }
            if (pendingEarlier) break;
          }
          if (!pendingEarlier) break;
        }
        pos += 1;
      }
    }

    scratchReset(mark);
    return bestStart;
  }

  // Returns the byte index of the first match in `text`, or -1 if no match exists.
  find(text: String): i32 {
    return this.execUnanchored(text);
  }

  // Returns true if the pattern matches anywhere in `text`.
  isMatch(text: String): bool {
    return this.find(text) >= 0;
  }

  // Returns true if the pattern matches the entire `text` string.
  isFullMatch(text: String): bool {
    return this.findEnd(text, 0) == (text.len as i32);
  }

  // Returns the first match in `text` (including capture group spans), or `null`.
  @alloc(ManualScratch)
  findMatch(text: String): RegexMatch? {
    let slotCount: isize = (this.groupCount * 2) as isize;
    let mark = scratchMark();
    let scratchCaps: i32* = 0 as i32*;
    if (slotCount > 0) {
      unsafe {
        scratchCaps = scratchAlloc((slotCount as usize) * 4) as i32*;
      }
    }
    let pos: isize = 0;
    while (pos <= text.len) {
      let end = this.execAt(text, pos, scratchCaps);
      if (end >= 0) {
        let m = this.buildMatch(pos as i32, end, scratchCaps);
        scratchReset(mark);
        return m;
      }
      pos += 1;
    }
    scratchReset(mark);
    return null;
  }

  // Returns all non-overlapping matches in `text`. Advances by >= 1 byte on zero-length matches.
  @alloc(ManualScratch)
  findAll(text: String): Vector<RegexMatch> {
    let results = new Vector<RegexMatch>(8);
    let slotCount: isize = (this.groupCount * 2) as isize;
    let mark = scratchMark();
    let scratchCaps: i32* = 0 as i32*;
    if (slotCount > 0) {
      unsafe {
        scratchCaps = scratchAlloc((slotCount as usize) * 4) as i32*;
      }
    }
    let pos: isize = 0;
    let textLen = text.len;
    while (pos <= textLen) {
      let e = this.execAt(text, pos, scratchCaps);
      if (e >= 0) {
        results.push(this.buildMatch(pos as i32, e, scratchCaps));
        let endIdx = e as isize;
        if (endIdx > pos) {
          pos = endIdx;
        } else {
          pos = endIdx + 1;
        }
      } else {
        pos += 1;
      }
    }
    scratchReset(mark);
    return results;
  }

  // Writes `replacement` with `$$`, `$&`, `$0`, and `$1`..`$9` capture group expansion.
  private writeExpandedReplacement(out: ByteBuffer, replacement: String, text: String, m: RegexMatch): void {
    let rLen = replacement.len;
    let i: isize = 0;
    while (i < rLen) {
      let b: u8 = 0u8;
      unsafe { b = replacement.data[i]; }
      if (b == 36u8 && i + 1 < rLen) {
        let next: u8 = 0u8;
        unsafe { next = replacement.data[i + 1]; }
        if (next == 36u8) {
          out.writeByte(36);
          i += 2;
          continue;
        }
        if (next == 38u8 || next == 48u8) {
          let full = text.slice(m.start as isize, m.end as isize);
          if (full.len > 0) out.writeView(full);
          i += 2;
          continue;
        }
        if (next >= 49u8 && next <= 57u8) {
          let idx = (next as i32) - 48;
          let g = m.groupText(text, idx);
          if (g.len > 0) out.writeView(g);
          i += 2;
          continue;
        }
      }
      out.writeByte(b as i32);
      i += 1;
    }
  }

  // Replaces the first match in `text` with `replacement` (expanding `$$`, `$&`, `$0`..`$9`).
  replace(text: String, replacement: String): String {
    let m = this.findMatch(text);
    if (m == null) return text;
    let start = m.start as isize;
    let end = m.end as isize;
    let out = new ByteBuffer(text.len - (end - start) + replacement.len + 16);
    if (start > 0) out.writeView(text.slice(0, start));
    if (replacement.len > 0) this.writeExpandedReplacement(out, replacement, text, m);
    if (end < text.len) out.writeView(text.slice(end, text.len));
    return out.toView();
  }

  // Replaces all non-overlapping matches in `text` with `replacement` (expanding `$$`, `$&`, `$0`..`$9`).
  replaceAll(text: String, replacement: String): String {
    let matches = this.findAll(text);
    if (matches.len == 0) return text;
    let out = new ByteBuffer(text.len + matches.len * replacement.len + 16);
    let cursor: isize = 0;
    for (let i: isize = 0; i < matches.len; i += 1) {
      let m = matches.get(i);
      let start = m.start as isize;
      let end = m.end as isize;
      if (start > cursor) out.writeView(text.slice(cursor, start));
      if (replacement.len > 0) this.writeExpandedReplacement(out, replacement, text, m);
      cursor = end;
    }
    if (cursor < text.len) out.writeView(text.slice(cursor, text.len));
    return out.toView();
  }

  // Splits `text` on all non-overlapping matches of the pattern.
  split(text: String): Vector<String> {
    let matches = this.findAll(text);
    let parts = new Vector<String>(matches.len + 1);
    let cursor: isize = 0;
    for (let i: isize = 0; i < matches.len; i += 1) {
      let m = matches.get(i);
      let start = m.start as isize;
      let end = m.end as isize;
      parts.push(text.slice(cursor, start));
      cursor = end;
    }
    parts.push(text.slice(cursor, text.len));
    return parts;
  }
}

export function compileRegex(pattern: String): Regex throws Error {
  return Regex.compile(pattern);
}
