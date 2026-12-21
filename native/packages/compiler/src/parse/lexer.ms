// SPDX-License-Identifier: AGPL-3.0-or-later
// Table-driven lexer runtime (`DslLexer`, `Token`, keyword/operator/regex rules).
import { ScratchGuard, alloc, scratchAlloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";
import { TextEdit } from "./cst";
import { DfaTable, compileRegexToDfa, dfaMatch } from "./regex";
import {
  TOK_TMPL_NO_SUB,
  TOK_TMPL_HEAD,
  TOK_TMPL_MID,
  TOK_TMPL_TAIL,
} from "./tokens";
// Indentation-scanner pseudo-token kinds.
export const SCAN_INDENT: i32 = 900;
export const SCAN_DEDENT: i32 = 901;
export const SCAN_NEWLINE: i32 = 902;

export const LEX_EOF: i32 = 0;
export const LEX_IDENT: i32 = 1;
export const LEX_INT: i32 = 2;
export const LEX_STR: i32 = 3;
export const LEX_PUNCT: i32 = 4;
export const LEX_FLOAT: i32 = 5;
export const LEX_TEMPLATE: i32 = 6;
export const LEX_KW_BASE: i32 = 100;
export const LEX_OP_BASE: i32 = 500;
export const LEX_PUNCT_BASE: i32 = 1000;

export const LANG_EN: i32 = 1;
export const LANG_AR: i32 = 2;
export const LANG_ES: i32 = 4;
export const LANG_FR: i32 = 8;
export const LANG_DE: i32 = 16;
export const LANG_JA: i32 = 32;
export const LANG_ZH: i32 = 64;
export const LANG_RU: i32 = 128;
export const LANG_ALL: i32 = -1;

export struct Token {
  kind: i32;
  start: i32;
  end: i32;
}

// Optional trivia side-buffer kinds (recorded only when `recordTrivia == true`).
export const TRIVIA_WHITESPACE: i32 = 1;
export const TRIVIA_NEWLINE: i32 = 2;
export const TRIVIA_LINE_COMMENT: i32 = 3;
export const TRIVIA_BLOCK_COMMENT: i32 = 4;

export struct TriviaSpan {
  kind: i32;
  start: i32;
  end: i32;
}

// Lexer mode snapshot constants for incremental GLR resume (Wave 3B).
export const LEX_MODE_NORMAL: i32 = 0;
export const LEX_MODE_TMPL_EXPR: i32 = 1;
export const LEX_MODE_BLOCK_COMMENT: i32 = 2;

export struct LexerModeSnapshot {
  mode: i32;            // LEX_MODE_NORMAL | LEX_MODE_TMPL_EXPR | LEX_MODE_BLOCK_COMMENT
  tmplDepth: i32;       // active nested template interpolation stack depth
  tmplStackPtr: usize;  // copied i32[tmplDepth] brace depths (0 when tmplDepth == 0)
  atLineStart: i32;     // 1 if at line start, 0 otherwise
  blockCommentIdx: i32; // -1 = none, 0 = default /* */, (1 + idx) = custom blockComments[idx]
  activeLangMask: i32;  // active @lang bitmask
}

function kwHashBucket(ptr: usize, len: i32, caseInsensitive: i32): i32 {
  let h: i32 = 2166136261 as i32;
  let p = ptr as u8*;
  for (i in 0..len) {
    let b = p[i] as i32;
    if (caseInsensitive != 0) b = foldAsciiLower(b);
    h = (h ^ b) * (16777619 as i32);
  }
  return h & 255;
}

export class KeywordEntry {
  ptr: usize;
  len: i32;
  kind: i32;
  langMask: i32;
  next: usize;
  bucketNext: usize;

  view(): String {
    return String.new(this.ptr, this.len as isize);
  }
}

export class LineCommentRule {
  ptr: usize;
  len: i32;
  col0Only: i32;
  next: usize;

  view(): String {
    return String.new(this.ptr, this.len as isize);
  }
}

export class BlockCommentRule {
  openPtr: usize;
  openLen: i32;
  closePtr: usize;
  closeLen: i32;
  next: usize;

  openView(): String {
    return String.new(this.openPtr, this.openLen as isize);
  }

  closeView(): String {
    return String.new(this.closePtr, this.closeLen as isize);
  }
}

export class RegexTokenRule {
  dfaPtr: usize;
  kind: i32;
  next: usize;
}

export class DslLexer {
  srcPtr: usize;
  srcLen: i32;
  pos: i32;
  firstKw: usize;
  kwBuckets: usize;
  ops: Vector<KeywordEntry>;
  toksPtr: usize;
  tokCount: i32;
  tokCap: i32;
  caseInsensitive: i32;
  defaultComments: i32;
  lineComments: Vector<LineCommentRule>;
  blockComments: Vector<BlockCommentRule>;
  regexTokens: Vector<RegexTokenRule>;
  indentEnabled: i32;
  activeLangMask: i32;
  defaultLangMask: i32;
  singleQuoteIdent: i32;
  contextualFlags: usize;
  rxKindBox: usize;
  cpLenBox: usize;
  // Modal template interpolation state (gated behind `enableModalTemplates`, default false).
  enableModalTemplates: bool;
  tmplStackPtr: usize;
  tmplDepth: i32;
  tmplCap: i32;
  // Optional trivia side buffer (gated behind `recordTrivia`, default false).
  recordTrivia: bool;
  triviaPtr: usize;
  triviaCount: i32;
  triviaCap: i32;
  // Optional per-token mode snapshots (gated behind `recordModeSnapshots`, default false).
  recordModeSnapshots: bool;
  modeSnapPtr: usize;
  modeSnapCount: i32;
  modeSnapCap: i32;
  // Live mode tracking for `snapshotMode()` / `restoreMode()` / `tokenizeFrom()`.
  curAtLineStart: i32;
  curBlockCommentIdx: i32;
  hasRestoredMode: bool;

  constructor(srcPtr: usize, srcLen: i32) {
    this.srcPtr = srcPtr;
    this.srcLen = srcLen;
    this.pos = 0;
    this.firstKw = 0;
    this.kwBuckets = alloc(256 * 8);
    this.ops = new Vector<KeywordEntry>(16);
    this.tokCap = 512;
    this.toksPtr = alloc(512 * sizeof(Token));
    this.tokCount = 0;
    this.caseInsensitive = 0;
    this.defaultComments = 1;
    this.lineComments = new Vector<LineCommentRule>(8);
    this.blockComments = new Vector<BlockCommentRule>(8);
    this.regexTokens = new Vector<RegexTokenRule>(8);
    this.indentEnabled = 0;
    this.activeLangMask = LANG_EN;
    this.defaultLangMask = LANG_EN;
    this.singleQuoteIdent = 0;
    this.contextualFlags = 0;
    this.rxKindBox = alloc(4);
    this.cpLenBox = alloc(4);
    this.enableModalTemplates = false;
    this.tmplStackPtr = 0;
    this.tmplDepth = 0;
    this.tmplCap = 0;
    this.recordTrivia = false;
    this.triviaPtr = 0;
    this.triviaCount = 0;
    this.triviaCap = 0;
    this.recordModeSnapshots = false;
    this.modeSnapPtr = 0;
    this.modeSnapCount = 0;
    this.modeSnapCap = 0;
    this.curAtLineStart = 1;
    this.curBlockCommentIdx = -1;
    this.hasRestoredMode = false;
  }

  resetForSource(srcPtr: usize, srcLen: i32): void {
    this.srcPtr = srcPtr;
    this.srcLen = srcLen;
    this.pos = 0;
    this.tokCount = 0;
    this.activeLangMask = this.defaultLangMask;
    this.tmplDepth = 0;
    this.triviaCount = 0;
    this.modeSnapCount = 0;
    this.curAtLineStart = 1;
    this.curBlockCommentIdx = -1;
    this.hasRestoredMode = false;
  }

  setEnableModalTemplates(enabled: bool): void {
    if ((this as usize) == 0) return;
    this.enableModalTemplates = enabled;
  }

  setRecordTrivia(enabled: bool): void {
    if ((this as usize) == 0) return;
    this.recordTrivia = enabled;
  }

  setRecordModeSnapshots(enabled: bool): void {
    if ((this as usize) == 0) return;
    this.recordModeSnapshots = enabled;
  }

  triviaAt(idx: i32): usize {
    if (this.triviaPtr == 0 || this.triviaCount <= 0) return 0;
    let clamped = idx if idx < this.triviaCount else this.triviaCount - 1;
    if (clamped < 0) clamped = 0;
    return this.triviaPtr + ((clamped as usize) * (sizeof(TriviaSpan) as usize));
  }

  private pushTrivia(kind: i32, start: i32, end: i32): void {
    if (!this.recordTrivia || end <= start) return;
    let trSz = sizeof(TriviaSpan) as usize;
    if (this.triviaPtr == 0) {
      this.triviaCap = 256;
      this.triviaPtr = alloc((this.triviaCap as usize) * trSz);
    } else if (this.triviaCount >= this.triviaCap) {
      let nc = this.triviaCap * 2;
      let nb = alloc((nc as usize) * trSz);
      copyBytes(nb, this.triviaPtr, (this.triviaCount as usize) * trSz);
      this.triviaPtr = nb;
      this.triviaCap = nc;
    }
    let tp = (this.triviaPtr + ((this.triviaCount as usize) * trSz)) as TriviaSpan;
    tp.kind = kind;
    tp.start = start;
    tp.end = end;
    this.triviaCount += 1;
  }

  private ensureTmplCap(needed: i32): void {
    if (needed <= this.tmplCap && this.tmplStackPtr != 0) return;
    let nc = this.tmplCap if this.tmplCap > 0 else 8;
    while (nc < needed) nc = nc * 2;
    let nb = alloc((nc as usize) * 4);
    if (this.tmplDepth > 0 && this.tmplStackPtr != 0) {
      copyBytes(nb, this.tmplStackPtr, (this.tmplDepth as usize) * 4);
    }
    this.tmplStackPtr = nb;
    this.tmplCap = nc;
  }

  private pushTmplFrame(braceDepth: i32): void {
    this.ensureTmplCap(this.tmplDepth + 1);
    let slot = (this.tmplStackPtr + ((this.tmplDepth as usize) * 4)) as i32*;
    slot[0] = braceDepth;
    this.tmplDepth += 1;
  }

  private topTmplBraceDepth(): i32 {
    if (this.tmplDepth <= 0 || this.tmplStackPtr == 0) return 0;
    let slot = (this.tmplStackPtr + (((this.tmplDepth - 1) as usize) * 4)) as i32*;
    return slot[0];
  }

  private setTopTmplBraceDepth(val: i32): void {
    if (this.tmplDepth <= 0 || this.tmplStackPtr == 0) return;
    let slot = (this.tmplStackPtr + (((this.tmplDepth - 1) as usize) * 4)) as i32*;
    slot[0] = val;
  }

  private popTmplFrame(): void {
    if (this.tmplDepth > 0) this.tmplDepth -= 1;
  }

  snapshotMode(): LexerModeSnapshot {
    let mode = LEX_MODE_NORMAL;
    if (this.curBlockCommentIdx >= 0) {
      mode = LEX_MODE_BLOCK_COMMENT;
    } else if (this.tmplDepth > 0) {
      mode = LEX_MODE_TMPL_EXPR;
    }
    let stackCopy: usize = 0;
    if (this.tmplDepth > 0 && this.tmplStackPtr != 0) {
      let bytes = (this.tmplDepth as usize) * 4;
      stackCopy = alloc(bytes);
      copyBytes(stackCopy, this.tmplStackPtr, bytes);
    }
    return LexerModeSnapshot {
      mode: mode,
      tmplDepth: this.tmplDepth,
      tmplStackPtr: stackCopy,
      atLineStart: this.curAtLineStart,
      blockCommentIdx: this.curBlockCommentIdx,
      activeLangMask: this.activeLangMask,
    };
  }

  restoreMode(snap: LexerModeSnapshot): void {
    if (snap.tmplDepth > 0 && snap.tmplStackPtr != 0) {
      this.ensureTmplCap(snap.tmplDepth);
      copyBytes(this.tmplStackPtr, snap.tmplStackPtr, (snap.tmplDepth as usize) * 4);
      this.tmplDepth = snap.tmplDepth;
    } else {
      this.tmplDepth = 0;
    }
    this.curAtLineStart = 1 if snap.atLineStart != 0 else 0;
    if (snap.mode == LEX_MODE_BLOCK_COMMENT) {
      this.curBlockCommentIdx = snap.blockCommentIdx if snap.blockCommentIdx >= 0 else 0;
    } else {
      this.curBlockCommentIdx = -1;
    }
    this.activeLangMask = snap.activeLangMask;
    this.hasRestoredMode = true;
  }

  tokenModeAt(tokIdx: i32): LexerModeSnapshot {
    if (this.modeSnapPtr == 0 || this.modeSnapCount <= 0) {
      return LexerModeSnapshot {
        mode: LEX_MODE_NORMAL,
        tmplDepth: 0,
        tmplStackPtr: 0,
        atLineStart: 1,
        blockCommentIdx: -1,
        activeLangMask: this.activeLangMask,
      };
    }
    let clamped = tokIdx if tokIdx < this.modeSnapCount else this.modeSnapCount - 1;
    if (clamped < 0) clamped = 0;
    let snSz = sizeof(LexerModeSnapshot) as usize;
    let sp = (this.modeSnapPtr + ((clamped as usize) * snSz)) as LexerModeSnapshot;
    return LexerModeSnapshot {
      mode: sp.mode,
      tmplDepth: sp.tmplDepth,
      tmplStackPtr: sp.tmplStackPtr,
      atLineStart: sp.atLineStart,
      blockCommentIdx: sp.blockCommentIdx,
      activeLangMask: sp.activeLangMask,
    };
  }

  private pushModeSnapshot(): void {
    if (!this.recordModeSnapshots) return;
    let snSz = sizeof(LexerModeSnapshot) as usize;
    if (this.modeSnapPtr == 0) {
      this.modeSnapCap = 512;
      this.modeSnapPtr = alloc((this.modeSnapCap as usize) * snSz);
    } else if (this.modeSnapCount >= this.modeSnapCap) {
      let nc = this.modeSnapCap * 2;
      let nb = alloc((nc as usize) * snSz);
      copyBytes(nb, this.modeSnapPtr, (this.modeSnapCount as usize) * snSz);
      this.modeSnapPtr = nb;
      this.modeSnapCap = nc;
    }
    let snap = this.snapshotMode();
    let dst = (this.modeSnapPtr + ((this.modeSnapCount as usize) * snSz)) as LexerModeSnapshot;
    dst.mode = snap.mode;
    dst.tmplDepth = snap.tmplDepth;
    dst.tmplStackPtr = snap.tmplStackPtr;
    dst.atLineStart = snap.atLineStart;
    dst.blockCommentIdx = snap.blockCommentIdx;
    dst.activeLangMask = snap.activeLangMask;
    this.modeSnapCount += 1;
  }

  private rehashKeywords(): void {
    if (this.kwBuckets == 0) this.kwBuckets = alloc(256 * 8);
    let buckets = this.kwBuckets as usize*;
    for (let bi = 0; bi < 256; bi += 1) buckets[bi] = 0;
    let kPtr = this.firstKw;
    while (kPtr != 0) {
      let k = kPtr as KeywordEntry;
      let b = kwHashBucket(k.ptr, k.len, this.caseInsensitive);
      k.bucketNext = buckets[b];
      buckets[b] = kPtr;
      kPtr = k.next;
    }
  }

  addContextualKeywordView(word: String, kind: i32): void {
    this.addKeywordView(word, kind);
    if (kind >= 0 && kind < 1024) {
      if (this.contextualFlags == 0) {
        this.contextualFlags = alloc(1024);
      }
      (this.contextualFlags as u8*)[kind] = 1 as u8;
    }
  }

  hasContextualKeywords(): bool {
    return this.contextualFlags != 0;
  }

  isContextualTok(kind: i32): bool {
    return this.contextualFlags != 0 && kind >= 0 && kind < 1024 && ((this.contextualFlags as u8*)[kind] as i32) != 0;
  }

  setCaseInsensitive(enabled: i32): void {
    if ((this as usize) == 0) return;
    let nextVal = 1 if enabled != 0 else 0;
    if (this.caseInsensitive != nextVal) {
      this.caseInsensitive = nextVal;
      if (this.firstKw != 0) this.rehashKeywords();
    }
  }

  setDefaultComments(enabled: i32): void {
    if ((this as usize) == 0) return;
    this.defaultComments = 1 if enabled != 0 else 0;
  }

  enableIndentScanner(enabled: i32): void {
    if ((this as usize) == 0) return;
    this.indentEnabled = 1 if enabled != 0 else 0;
  }

  setSingleQuoteIdent(enabled: i32): void {
    if ((this as usize) == 0) return;
    this.singleQuoteIdent = 1 if enabled != 0 else 0;
  }

  srcView(): String {
    return String.new(this.srcPtr, this.srcLen as isize);
  }

  tokenView(tok: Token): String {
    return String.new(this.srcPtr + (tok.start as usize), (tok.end - tok.start) as isize);
  }

  addLineCommentView(prefix: String, col0Only: i32): void {
    if ((this as usize) == 0 || (prefix.data as usize) == 0 || prefix.len <= 0) return;
    let r = LineCommentRule {
      ptr: prefix.data as usize,
      len: prefix.len as i32,
      col0Only: 1 if col0Only != 0 else 0,
      next: 0,
    };
    let lineComments: Vector<LineCommentRule> = this.lineComments;
    lineComments.push(r);
  }

  addLineComment(prefixPtr: usize, prefixLen: i32, col0Only: i32): void {
    this.addLineCommentView(String.new(prefixPtr, prefixLen as isize), col0Only);
  }

  addBlockCommentView(open: String, close: String): void {
    if ((this as usize) == 0 || (open.data as usize) == 0 || open.len <= 0 || (close.data as usize) == 0 || close.len <= 0) return;
    let r = BlockCommentRule {
      openPtr: open.data as usize,
      openLen: open.len as i32,
      closePtr: close.data as usize,
      closeLen: close.len as i32,
      next: 0,
    };
    let blockComments: Vector<BlockCommentRule> = this.blockComments;
    blockComments.push(r);
  }

  addBlockComment(openPtr: usize, openLen: i32, closePtr: usize, closeLen: i32): void {
    this.addBlockCommentView(String.new(openPtr, openLen as isize), String.new(closePtr, closeLen as isize));
  }

  addCompiledRegexDfa(dfaPtr: usize, kind: i32): bool {
    if ((this as usize) == 0 || dfaPtr == 0) return false;
    let r = RegexTokenRule { dfaPtr: dfaPtr, kind: kind, next: 0 };
    let regexTokens: Vector<RegexTokenRule> = this.regexTokens;
    regexTokens.push(r);
    return true;
  }

  addRegexTokenView(pat: String, kind: i32): bool {
    if ((this as usize) == 0 || (pat.data as usize) == 0 || pat.len <= 0) return false;
    let dfa = compileRegexToDfa(pat, kind);
    if ((dfa as usize) == 0) return false;
    return this.addCompiledRegexDfa(dfa as usize, kind);
  }

  addRegexToken(patPtr: usize, patLen: i32, kind: i32): bool {
    return this.addRegexTokenView(String.new(patPtr, patLen as isize), kind);
  }

  addKeywordLangView(kw: String, kind: i32, langMask: i32): void {
    if ((this as usize) == 0 || (kw.data as usize) == 0 || kw.len <= 0) return;
    if (this.kwBuckets == 0) this.kwBuckets = alloc(256 * 8);
    let b = kwHashBucket(kw.data as usize, kw.len as i32, this.caseInsensitive);
    let buckets = this.kwBuckets as usize*;
    let k = KeywordEntry {
      ptr: kw.data as usize,
      len: kw.len as i32,
      kind: kind,
      langMask: langMask,
      next: this.firstKw,
      bucketNext: buckets[b],
    };
    let kAddr = k as usize;
    this.firstKw = kAddr;
    buckets[b] = kAddr;
  }

  addKeywordLang(kwPtr: usize, kwLen: i32, kind: i32, langMask: i32): void {
    this.addKeywordLangView(String.new(kwPtr, kwLen as isize), kind, langMask);
  }

  addKeywordView(kw: String, kind: i32): void {
    this.addKeywordLangView(kw, kind, LANG_ALL);
  }

  addKeyword(kwPtr: usize, kwLen: i32, kind: i32): void {
    this.addKeywordLangView(String.new(kwPtr, kwLen as isize), kind, LANG_ALL);
  }

  addOpView(op: String, kind: i32): void {
    if ((this as usize) == 0 || (op.data as usize) == 0 || op.len <= 0) return;
    let o = KeywordEntry { ptr: op.data as usize, len: op.len as i32, kind: kind, next: 0 };
    let ops: Vector<KeywordEntry> = this.ops;
    ops.push(o);
  }

  addOp(opPtr: usize, opLen: i32, kind: i32): void {
    this.addOpView(String.new(opPtr, opLen as isize), kind);
  }

  tokenize(): i32 {
    return this.tokenizeRange(0, 0, 0, 0, 0, false);
  }

  // Resumes tokenization from `startPos` preserving any mode previously restored via `restoreMode()`.
  tokenizeFrom(startPos: i32): i32 {
    this.tokCount = 0;
    this.modeSnapCount = 0;
    this.triviaCount = 0;
    return this.tokenizeRange(startPos, 0, 0, 0, 0, true);
  }

  private ensureTokCap(needed: i32): void {
    if (needed <= this.tokCap) return;
    let nc = this.tokCap if this.tokCap > 0 else 512;
    while (nc < needed) nc = nc * 2;
    let nb = alloc((nc as usize) * (sizeof(Token) as usize));
    if (this.tokCount > 0 && this.toksPtr != 0) {
      copyBytes(nb, this.toksPtr, (this.tokCount as usize) * (sizeof(Token) as usize));
    }
    this.toksPtr = nb;
    this.tokCap = nc;
  }

  @alloc(ManualScratch)
  relexIncremental(
    prevSrc: usize,
    prevLen: i32,
    newSrc: usize,
    newLen: i32,
    edit: TextEdit,
    prevToks: usize,
    prevTokCount: i32
  ): i32 {
    // Fall back cleanly whenever context-sensitive lexer features could diverge across edit boundaries.
    if (
      prevSrc == 0 ||
      newSrc == 0 ||
      prevToks == 0 ||
      prevTokCount <= 1 ||
      prevLen <= 0 ||
      newLen <= 0 ||
      this.indentEnabled != 0 ||
      this.enableModalTemplates ||
      this.recordTrivia ||
      this.recordModeSnapshots ||
      this.regexTokens.len > 0 ||
      this.blockComments.len > 0 ||
      this.lineComments.len > 0 ||
      edit.startByte < 512 ||
      edit.oldEndByte < edit.startByte ||
      edit.newEndByte < edit.startByte ||
      edit.oldEndByte > prevLen ||
      edit.newEndByte > newLen
    ) {
      this.resetForSource(newSrc, newLen);
      return this.tokenize();
    }

    let delta = edit.newEndByte - edit.oldEndByte;
    if (prevLen + delta != newLen) {
      this.resetForSource(newSrc, newLen);
      return this.tokenize();
    }

    let tokSz = sizeof(Token) as i32;
    let _scGuard = new ScratchGuard(0);
    let savedPrevToks = prevToks;
    if (prevToks == this.toksPtr) {
      let tmpLen = (prevTokCount * tokSz) as usize;
      let tmpBuf = scratchAlloc(tmpLen);
      copyBytes(tmpBuf, prevToks, tmpLen);
      savedPrevToks = tmpBuf;
    }

    // Binary search for largest prefix count where prevToks[k - 1].end < edit.startByte.
    let lo = 0;
    let hi = prevTokCount - 1; // exclude trailing LEX_EOF
    let keepCount = 0;
    while (lo < hi) {
      let mid = (lo + hi) >> 1;
      let mt = (savedPrevToks + ((mid * tokSz) as usize)) as Token;
      if (mt.end < edit.startByte) {
        keepCount = mid + 1;
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    // Keep safety margin against raw string prefix `r"..."`.
    while (keepCount > 0) {
      let kt = (savedPrevToks + (((keepCount - 1) * tokSz) as usize)) as Token;
      if (kt.kind == LEX_IDENT && kt.end - kt.start == 1 && ((prevSrc as u8*)[kt.start] as i32) == 'r') {
        keepCount -= 1;
      } else {
        break;
      }
    }

    if (keepCount <= 0) {
      this.resetForSource(newSrc, newLen);
      return this.tokenize();
    }

    let relexPos = ((savedPrevToks + (((keepCount - 1) * tokSz) as usize)) as Token).end;
    if (relexPos < 0 || relexPos >= edit.startByte || relexPos > newLen) {
      this.resetForSource(newSrc, newLen);
      return this.tokenize();
    }

    this.resetForSource(newSrc, newLen);
    this.ensureTokCap(prevTokCount + 16);
    copyBytes(this.toksPtr, savedPrevToks, (keepCount * tokSz) as usize);
    this.tokCount = keepCount;

    return this.tokenizeRange(relexPos, savedPrevToks, prevTokCount, delta, edit.oldEndByte, false);
  }

  tokenAt(idx: i32): usize {
    let clamped = idx if idx < this.tokCount else this.tokCount - 1;
    return this.toksPtr + ((clamped * sizeof(Token)) as usize);
  }

  private pushTok(kind: i32, start: i32, end: i32): void {
    if (this.tokCount >= this.tokCap) {
      let nc = this.tokCap * 2;
      let nb = alloc(nc * sizeof(Token));
      copyBytes(nb, this.toksPtr, this.tokCount * sizeof(Token));
      this.toksPtr = nb;
      this.tokCap = nc;
    }
    let tp = this.toksPtr + ((this.tokCount * sizeof(Token)) as usize);
    let t = tp as Token;
    t.kind = kind;
    t.start = start;
    t.end = end;
    this.tokCount += 1;
    if (this.recordModeSnapshots) {
      this.pushModeSnapshot();
    }
  }

  private matchKw(start: i32, end: i32): i32 {
    let len = end - start;
    if (this.kwBuckets == 0 || len <= 0) return LEX_IDENT;
    let startPtr = this.srcPtr + (start as usize);
    let b = kwHashBucket(startPtr, len, this.caseInsensitive);
    let kPtr = (this.kwBuckets as usize*)[b];
    while (kPtr != 0) {
      let k = kPtr as KeywordEntry;
      if ((k.langMask & this.activeLangMask) != 0 && k.len == len) {
        let ok = true;
        for (i in 0..len) {
          let a = (startPtr as u8*)[i] as i32;
          let kb = (k.ptr as u8*)[i] as i32;
          if (this.caseInsensitive != 0) {
            a = foldAsciiLower(a);
            kb = foldAsciiLower(kb);
          }
          if (a != kb) {
            ok = false;
            break;
          }
        }
        if (ok) return k.kind;
      }
      kPtr = k.bucketNext;
    }
    return LEX_IDENT;
  }

  private matchBestRegex(src: String, pos: i32, outKindPtr: i32*): i32 {
    let bestLen = 0;
    let bestKind = 0;
    let tail = src.slice(pos as isize, src.len);
    for (r in this.regexTokens) {
      let m = dfaMatch(r.dfaPtr as DfaTable, tail, 0) as i32;
      if (m > bestLen) {
        bestLen = m;
        bestKind = r.kind;
      }
    }
    outKindPtr[0] = bestKind;
    return bestLen;
  }

  private scanLangDirective(src: String): void {
    // Only recognize `@lang("es,fr")` at top of file outside comments/strings.
    let limit = this.srcLen if this.srcLen < 512 else 512;
    let b = this.srcPtr as u8*;
    let i = 0;
    while (i < limit) {
      let c = b[i] as i32;
      if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
        i += 1;
        continue;
      }
      if (c == '/' && i + 1 < limit && (b[i + 1] as i32) == '/') {
        i += 2;
        while (i < limit && (b[i] as i32) != '\n') i += 1;
        continue;
      }
      if (c == '/' && i + 1 < limit && (b[i + 1] as i32) == '*') {
        i += 2;
        while (i + 1 < limit && !((b[i] as i32) == '*' && (b[i + 1] as i32) == '/')) i += 1;
        if (i + 1 < limit) i += 2;
        else return;
        continue;
      }
      break;
    }
    if (i + 5 < limit && src.slice(i as isize, (i + 5) as isize) == "@lang") {
      let nextCh = b[i + 5] as i32;
      if (nextCh != '(' && nextCh != ' ' && nextCh != '\t') return;
      let j = i + 5;
      while (j < limit) {
        let ch = b[j] as i32;
        if (ch == '\n' || ch == ')') break;
        if (ch >= 'a' && ch <= 'z') {
          let ts = j;
          while (j < limit && (b[j] as i32) >= 'a' && (b[j] as i32) <= 'z') j += 1;
          this.activeLangMask = this.activeLangMask | dslLangTagToMaskView(src.slice(ts as isize, j as isize));
        } else {
          j += 1;
        }
      }
    }
  }

  private scanTemplateEnd(start: i32): i32 {
    let b = this.srcPtr as u8*;
    let i = start + 1;
    while (i < this.srcLen) {
      let tc = b[i] as i32;
      if (tc == '\\' && i + 1 < this.srcLen) {
        i += 2;
        continue;
      }
      if (tc == '`') {
        return i + 1;
      }
      if (tc == '$' && i + 1 < this.srcLen && (b[i + 1] as i32) == '{') {
        i += 2;
        let braceDepth = 1;
        while (i < this.srcLen && braceDepth > 0) {
          let ic = b[i] as i32;
          if (ic == '/' && i + 1 < this.srcLen && (b[i + 1] as i32) == '/') {
            i += 2;
            while (i < this.srcLen && (b[i] as i32) != '\n') i += 1;
            continue;
          }
          if (ic == '/' && i + 1 < this.srcLen && (b[i + 1] as i32) == '*') {
            i += 2;
            while (i + 1 < this.srcLen && !((b[i] as i32) == '*' && (b[i + 1] as i32) == '/')) i += 1;
            if (i + 1 < this.srcLen) i += 2;
            else i = this.srcLen;
            continue;
          }
          if (ic == '"') {
            i += 1;
            while (i < this.srcLen && (b[i] as i32) != '"') {
              if ((b[i] as i32) == '\\' && i + 1 < this.srcLen) i += 2;
              else i += 1;
            }
            if (i < this.srcLen) i += 1;
            continue;
          }
          if (ic == '\'') {
            i += 1;
            if (i < this.srcLen && (b[i] as i32) == '\\' && i + 1 < this.srcLen) i += 2;
            else if (i < this.srcLen) i += 1;
            if (i < this.srcLen && (b[i] as i32) == '\'') i += 1;
            continue;
          }
          if (ic == '`') {
            let subEnd = this.scanTemplateEnd(i);
            if (subEnd < 0) return -1;
            i = subEnd;
            continue;
          }
          if (ic == '{') braceDepth += 1;
          else if (ic == '}') braceDepth -= 1;
          i += 1;
        }
        if (braceDepth > 0) return -1;
        continue;
      }
      i += 1;
    }
    return -1;
  }

  // Modal template chunk scanner used when `enableModalTemplates == true`.
  // Scans from `start + 1` until closing '`' or interpolation '${'.
  // Emits TOK_TMPL_NO_SUB / TOK_TMPL_HEAD / TOK_TMPL_MID / TOK_TMPL_TAIL (or LEX_PUNCT on EOF).
  // Pushes a new brace-depth frame (depth = 1) BEFORE emitting TOK_TMPL_HEAD/MID so post-token
  // mode snapshots accurately capture the entered interpolation state.
  private scanModalTemplate(start: i32, openIsBacktick: bool): i32 {
    let b = this.srcPtr as u8*;
    let j = start + 1;
    while (j < this.srcLen) {
      let tc = b[j] as i32;
      if (tc == '\\' && j + 1 < this.srcLen) {
        j += 2;
        continue;
      }
      if (tc == '`') {
        let endPos = j + 1;
        let tk = TOK_TMPL_NO_SUB if openIsBacktick else TOK_TMPL_TAIL;
        this.pushTok(tk, start, endPos);
        return endPos;
      }
      if (tc == '$' && j + 1 < this.srcLen && (b[j + 1] as i32) == '{') {
        let endPos = j + 2;
        this.pushTmplFrame(1);
        let tk = TOK_TMPL_HEAD if openIsBacktick else TOK_TMPL_MID;
        this.pushTok(tk, start, endPos);
        return endPos;
      }
      j += 1;
    }
    // Unterminated template literal at EOF
    this.pushTok(LEX_PUNCT, start, this.srcLen);
    return this.srcLen;
  }

  private tokenizeRange(
    startPos: i32,
    resyncPrevToks: usize,
    resyncPrevCount: i32,
    resyncDelta: i32,
    resyncOldEnd: i32,
    skipLangScan: bool
  ): i32 {
    let src = this.srcView();
    if (!skipLangScan) {
      this.scanLangDirective(src);
    }
    let indStack = 0 as i32*;
    let indDepth = 1;
    if (this.indentEnabled != 0) {
      indStack = alloc(128 * 4) as i32*;
      indStack[0] = 0;
    }
    let rxKindBox = this.rxKindBox;
    let cpLenBox = this.cpLenBox;
    let atLineStart = (this.curAtLineStart != 0) if this.hasRestoredMode else (startPos == 0);
    if (!this.hasRestoredMode) {
      this.tmplDepth = 0;
      this.curBlockCommentIdx = -1;
    }
    this.curAtLineStart = 1 if atLineStart else 0;
    this.hasRestoredMode = false;
    let i = startPos;

    // If resumed inside an unclosed block comment, consume through its closing delimiter first.
    if (this.curBlockCommentIdx >= 0 && i < this.srcLen) {
      let bcStart = i;
      let bcIdx = this.curBlockCommentIdx;
      let closed = false;
      if (bcIdx == 0) {
        while (i + 1 < this.srcLen) {
          if (((this.srcPtr as u8*)[i] as i32) == '*' && ((this.srcPtr as u8*)[i + 1] as i32) == '/') {
            i += 2;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) i = this.srcLen;
      } else {
        let ruleIdx = bcIdx - 1;
        if (ruleIdx >= 0) {
          let bcCursor = 0;
          for (bc in this.blockComments) {
            if (bcCursor == ruleIdx) {
              while (i < this.srcLen) {
                if (matchRawAt(this.srcPtr, this.srcLen, i, bc.closePtr, bc.closeLen)) {
                  i += bc.closeLen;
                  closed = true;
                  break;
                }
                i += 1;
              }
              if (!closed) i = this.srcLen;
              break;
            }
            bcCursor += 1;
          }
        }
      }
      if (this.recordTrivia) this.pushTrivia(TRIVIA_BLOCK_COMMENT, bcStart, i);
      if (closed) {
        this.curBlockCommentIdx = -1;
      } else {
        this.pushTok(LEX_EOF, this.srcLen, this.srcLen);
        return this.tokCount;
      }
    }

    let tokSz = sizeof(Token) as i32;
    let resyncPrefixCount = this.tokCount;
    let resyncNewEnd = resyncOldEnd + resyncDelta;
    let resyncLastStart = -1;
    let sufIdx = 0;
    if (resyncPrevToks != 0 && resyncPrevCount > 1) {
      let lo = 0;
      let hi = resyncPrevCount - 1;
      while (lo < hi) {
        let mid = (lo + hi) >> 1;
        let mt = (resyncPrevToks + ((mid * tokSz) as usize)) as Token;
        if (mt.start <= resyncOldEnd) lo = mid + 1;
        else hi = mid;
      }
      sufIdx = lo;
    }

    while (i < this.srcLen) {
      if (resyncPrevToks != 0 && this.tokCount > resyncPrefixCount) {
        let lastTok = (this.toksPtr + (((this.tokCount - 1) * tokSz) as usize)) as Token;
        if (lastTok.start > resyncNewEnd && lastTok.start != resyncLastStart && lastTok.end == i) {
          resyncLastStart = lastTok.start;
          while (sufIdx < resyncPrevCount - 1) {
            let st = (resyncPrevToks + ((sufIdx * tokSz) as usize)) as Token;
            if (st.start + resyncDelta < lastTok.start) sufIdx += 1;
            else break;
          }
          if (sufIdx < resyncPrevCount - 1) {
            let st2 = (resyncPrevToks + ((sufIdx * tokSz) as usize)) as Token;
            if (
              st2.kind == lastTok.kind &&
              st2.start + resyncDelta == lastTok.start &&
              st2.end + resyncDelta == lastTok.end &&
              !(lastTok.kind == LEX_IDENT && lastTok.end - lastTok.start == 1)
            ) {
              let tailCount = resyncPrevCount - (sufIdx + 1);
              if (tailCount > 0) {
                this.ensureTokCap(this.tokCount + tailCount);
                for (let ti = 0; ti < tailCount; ti += 1) {
                  let srcTok = (resyncPrevToks + (((sufIdx + 1 + ti) * tokSz) as usize)) as Token;
                  let dstTok = (this.toksPtr + (((this.tokCount + ti) * tokSz) as usize)) as Token;
                  dstTok.kind = srcTok.kind;
                  dstTok.start = srcTok.start + resyncDelta;
                  dstTok.end = srcTok.end + resyncDelta;
                }
                this.tokCount += tailCount;
                return this.tokCount;
              }
            }
          }
        }
      }

      if (this.indentEnabled != 0 && atLineStart) {
        let lineStart = i;
        let col = 0;
        while (i < this.srcLen) {
          let wc = (this.srcPtr as u8*)[i] as i32;
          if (wc == ' ') { col += 1; i += 1; }
          else if (wc == '\t') { col += 4; i += 1; }
          else break;
        }
        if (i >= this.srcLen) break;
        let nc = (this.srcPtr as u8*)[i] as i32;
        if (nc == '\r') { i += 1; if (i < this.srcLen && ((this.srcPtr as u8*)[i] as i32) == '\n') i += 1; continue; }
        if (nc == '\n') { i += 1; continue; }

        // Check if line starts cleanly with a comment before emitting indent changes
        let isCommentLine = false;
        if (this.defaultComments != 0 && nc == '/' && i + 1 < this.srcLen) {
          let nc2 = (this.srcPtr as u8*)[i + 1] as i32;
          if (nc2 == '/' || nc2 == '*') isCommentLine = true;
        }
        if (!isCommentLine) {
          for (lc in this.lineComments) {
            if ((lc.col0Only == 0 || i == lineStart) && matchRawAt(this.srcPtr, this.srcLen, i, lc.ptr, lc.len)) {
              isCommentLine = true;
              break;
            }
          }
        }
        if (!isCommentLine) {
          let topCol = indStack[indDepth - 1];
          if (col > topCol && indDepth < 128) {
            indStack[indDepth] = col;
            indDepth += 1;
            this.pushTok(SCAN_INDENT, lineStart, i);
          } else {
            while (indDepth > 1 && col < indStack[indDepth - 1]) {
              indDepth -= 1;
              this.pushTok(SCAN_DEDENT, lineStart, lineStart);
            }
          }
          atLineStart = false;
        }
      }

      let c = (this.srcPtr as u8*)[i] as i32;
      if (c == '\n' || c == '\r') {
        let nlStart = i;
        if (this.indentEnabled != 0 && !atLineStart) {
          this.pushTok(SCAN_NEWLINE, i, i + 1);
        }
        if (c == '\r' && i + 1 < this.srcLen && ((this.srcPtr as u8*)[i + 1] as i32) == '\n') i += 2;
        else i += 1;
        if (this.recordTrivia) this.pushTrivia(TRIVIA_NEWLINE, nlStart, i);
        atLineStart = true;
        this.curAtLineStart = 1;
        continue;
      }
      if (c == ' ' || c == '\t') {
        let wsStart = i;
        i += 1;
        while (i < this.srcLen) {
          let wc2 = (this.srcPtr as u8*)[i] as i32;
          if (wc2 != ' ' && wc2 != '\t') break;
          i += 1;
        }
        if (this.recordTrivia) this.pushTrivia(TRIVIA_WHITESPACE, wsStart, i);
        continue;
      }

      // Registered custom line comments
      let skippedComment = false;
      for (lc in this.lineComments) {
        if ((lc.col0Only == 0 || atLineStart) && matchRawAt(this.srcPtr, this.srcLen, i, lc.ptr, lc.len)) {
          let lcStart = i;
          i += lc.len;
          while (i < this.srcLen && ((this.srcPtr as u8*)[i] as i32) != '\n') i += 1;
          if (this.recordTrivia) this.pushTrivia(TRIVIA_LINE_COMMENT, lcStart, i);
          skippedComment = true;
          break;
        }
      }
      if (skippedComment) continue;

      // Registered custom block comments
      let bcRuleIdx = 0;
      for (bc in this.blockComments) {
        if (matchRawAt(this.srcPtr, this.srcLen, i, bc.openPtr, bc.openLen)) {
          let bcStart = i;
          i += bc.openLen;
          let bcClosed = false;
          while (i < this.srcLen) {
            if (matchRawAt(this.srcPtr, this.srcLen, i, bc.closePtr, bc.closeLen)) {
              i += bc.closeLen;
              bcClosed = true;
              break;
            }
            i += 1;
          }
          if (!bcClosed) this.curBlockCommentIdx = 1 + bcRuleIdx;
          if (this.recordTrivia) this.pushTrivia(TRIVIA_BLOCK_COMMENT, bcStart, i);
          skippedComment = true;
          break;
        }
        bcRuleIdx += 1;
      }
      if (skippedComment) continue;

      // Built-in // and /* */ comments when defaultComments is enabled
      if (this.defaultComments != 0) {
        if (c == '/' && i + 1 < this.srcLen && ((this.srcPtr as u8*)[i + 1] as i32) == '/') {
          let lcStart = i;
          i += 2;
          while (i < this.srcLen && ((this.srcPtr as u8*)[i] as i32) != '\n') i += 1;
          if (this.recordTrivia) this.pushTrivia(TRIVIA_LINE_COMMENT, lcStart, i);
          continue;
        }
        if (c == '/' && i + 1 < this.srcLen && ((this.srcPtr as u8*)[i + 1] as i32) == '*') {
          let bcStart = i;
          i += 2;
          let closed = false;
          while (i + 1 < this.srcLen) {
            if (((this.srcPtr as u8*)[i] as i32) == '*' && ((this.srcPtr as u8*)[i + 1] as i32) == '/') {
              i += 2;
              closed = true;
              break;
            }
            i += 1;
          }
          if (!closed) {
            i = this.srcLen;
            this.curBlockCommentIdx = 0;
          }
          if (this.recordTrivia) this.pushTrivia(TRIVIA_BLOCK_COMMENT, bcStart, i);
          continue;
        }
      }

      atLineStart = false;
      this.curAtLineStart = 0;
      let rxLen = 0;
      let rxKind = 0;
      if (this.regexTokens.len > 0) {
        rxLen = this.matchBestRegex(src, i, rxKindBox);
        rxKind = rxKindBox[0];
      }

      let firstStep = 1;
      let isIdentStart = false;
      if (c < 0x80) {
        isIdentStart = isAlpha(c);
      } else {
        let cp = decodeUtf8At(src, i, cpLenBox);
        firstStep = cpLenBox[0];
        if (cp >= 0) isIdentStart = isUnicodeIdentStart(cp);
      }

      if (isIdentStart) {
        let start = i;
        let j = i + firstStep;
        while (j < this.srcLen) {
          let ch = (this.srcPtr as u8*)[j] as i32;
          if (ch < 0x80) {
            if (!isAlpha(ch) && !isDigit(ch)) break;
            j += 1;
          } else {
            let cp2 = decodeUtf8At(src, j, cpLenBox);
            if (cp2 < 0 || !isUnicodeIdentCont(cp2)) break;
            j += cpLenBox[0];
          }
        }
        let identLen = j - start;
        if (rxLen > identLen) {
          this.pushTok(rxKind, start, start + rxLen);
          i = start + rxLen;
          continue;
        }
        let kwKind = this.matchKw(start, j);
        if (kwKind == LEX_IDENT && rxLen == identLen && rxLen > 0) {
          this.pushTok(rxKind, start, start + rxLen);
          i = start + rxLen;
          continue;
        }
        if (
          kwKind == LEX_IDENT &&
          identLen == 1 &&
          ((this.srcPtr as u8*)[start] as i32) == 'r' &&
          j < this.srcLen &&
          ((this.srcPtr as u8*)[j] as i32) == '"'
        ) {
          this.pushTok(LEX_IDENT, start, j);
          let strStart = j;
          j += 1;
          while (j < this.srcLen && ((this.srcPtr as u8*)[j] as i32) != '"') {
            j += 1;
          }
          if (j < this.srcLen) j += 1;
          this.pushTok(LEX_STR, strStart, j);
          i = j;
          continue;
        }
        i = j;
        this.pushTok(kwKind, start, i);
        continue;
      }
      if (c == '.' && i + 1 < this.srcLen && isDigit((this.srcPtr as u8*)[i + 1] as i32)) {
        let isTupleIdx = false;
        if (this.tokCount > 0) {
          let prevTok = (this.toksPtr + (((this.tokCount - 1) * sizeof(Token)) as usize)) as Token;
          let prevKind = prevTok.kind;
          switch (prevKind) {
            case LEX_IDENT:
            case LEX_INT:
            case LEX_FLOAT:
              isTupleIdx = true;
              break;
            default: {
              let pk = prevKind - LEX_PUNCT_BASE;
              if (
                pk == ')' || pk == ']' || pk == '>' ||
                (prevTok.end - prevTok.start == 1 && ((this.srcPtr as u8*)[prevTok.start] as i32) == '>') ||
                (prevKind >= LEX_KW_BASE && prevKind < LEX_OP_BASE && this.isContextualTok(prevKind))
              ) {
                isTupleIdx = true;
              }
              break;
            }
          }
        }
        if (!isTupleIdx) {
          let start = i;
          let j = i + 2;
          while (j < this.srcLen) {
            if (digitStepVal(src, j, cpLenBox) >= 0) {
              j += cpLenBox[0];
            } else if (
              ((this.srcPtr as u8*)[j] as i32) == '_' &&
              j + 1 < this.srcLen &&
              digitStepVal(src, j + 1, cpLenBox) >= 0
            ) {
              j += 1;
            } else {
              break;
            }
          }
          if (j < this.srcLen && (((this.srcPtr as u8*)[j] as i32) == 'e' || ((this.srcPtr as u8*)[j] as i32) == 'E')) {
            let expPos = j + 1;
            if (expPos < this.srcLen && (((this.srcPtr as u8*)[expPos] as i32) == '-' || ((this.srcPtr as u8*)[expPos] as i32) == '+')) {
              expPos += 1;
            }
            if (expPos < this.srcLen && digitStepVal(src, expPos, cpLenBox) >= 0) {
              j = expPos + cpLenBox[0];
              while (j < this.srcLen) {
                if (digitStepVal(src, j, cpLenBox) >= 0) {
                  j += cpLenBox[0];
                } else if (
                  ((this.srcPtr as u8*)[j] as i32) == '_' &&
                  j + 1 < this.srcLen &&
                  digitStepVal(src, j + 1, cpLenBox) >= 0
                ) {
                  j += 1;
                } else {
                  break;
                }
              }
            }
          }
          if (rxLen > j - start) {
            this.pushTok(rxKind, start, start + rxLen);
            i = start + rxLen;
          } else {
            i = j;
            this.pushTok(LEX_FLOAT, start, i);
          }
          continue;
        }
      }
      let firstDigStep = 1;
      let isNumStart = isDigit(c);
      if (!isNumStart && c >= 0x80) {
        if (digitStepVal(src, i, cpLenBox) >= 0) {
          isNumStart = true;
          firstDigStep = cpLenBox[0];
        }
      }
      if (isNumStart) {
        let start = i;
        let j = i;
        let isFlt = false;
        let c1 = (this.srcPtr as u8*)[j + 1] as i32 if (j + 1 < this.srcLen) else 0;
        if (c == '0' && j + 1 < this.srcLen && (c1 == 'x' || c1 == 'X' || c1 == 'b' || c1 == 'B' || c1 == 'o' || c1 == 'O')) {
          let radixHex = (c1 == 'x' || c1 == 'X');
          let radixBin = (c1 == 'b' || c1 == 'B');
          j += 2;
          while (j < this.srcLen) {
            let dc = (this.srcPtr as u8*)[j] as i32;
            let okDigit = isHexDigit(dc) if radixHex else ((dc == '0' || dc == '1') if radixBin else (dc >= '0' && dc <= '7'));
            if (!okDigit && dc != '_') break;
            j += 1;
          }
          if (rxLen > j - start) {
            this.pushTok(rxKind, start, start + rxLen);
            i = start + rxLen;
          } else {
            i = j;
            this.pushTok(LEX_INT, start, i);
          }
          continue;
        }
        j += firstDigStep;
        while (j < this.srcLen) {
          if (digitStepVal(src, j, cpLenBox) >= 0) {
            j += cpLenBox[0];
          } else if (
            ((this.srcPtr as u8*)[j] as i32) == '_' &&
            j + 1 < this.srcLen &&
            digitStepVal(src, j + 1, cpLenBox) >= 0
          ) {
            j += 1;
          } else {
            break;
          }
        }
        if (
          j + 1 < this.srcLen &&
          ((this.srcPtr as u8*)[j] as i32) == '.' &&
          digitStepVal(src, j + 1, cpLenBox) >= 0
        ) {
          isFlt = true;
          j += 1;
          while (j < this.srcLen) {
            if (digitStepVal(src, j, cpLenBox) >= 0) {
              j += cpLenBox[0];
            } else if (
              ((this.srcPtr as u8*)[j] as i32) == '_' &&
              j + 1 < this.srcLen &&
              digitStepVal(src, j + 1, cpLenBox) >= 0
            ) {
              j += 1;
            } else {
              break;
            }
          }
        }
        if (j < this.srcLen && (((this.srcPtr as u8*)[j] as i32) == 'e' || ((this.srcPtr as u8*)[j] as i32) == 'E')) {
          let expPos = j + 1;
          if (expPos < this.srcLen && (((this.srcPtr as u8*)[expPos] as i32) == '-' || ((this.srcPtr as u8*)[expPos] as i32) == '+')) {
            expPos += 1;
          }
          if (expPos < this.srcLen && digitStepVal(src, expPos, cpLenBox) >= 0) {
            isFlt = true;
            j = expPos + cpLenBox[0];
            while (j < this.srcLen) {
              if (digitStepVal(src, j, cpLenBox) >= 0) {
                j += cpLenBox[0];
              } else if (
                ((this.srcPtr as u8*)[j] as i32) == '_' &&
                j + 1 < this.srcLen &&
                digitStepVal(src, j + 1, cpLenBox) >= 0
              ) {
                j += 1;
              } else {
                break;
              }
            }
          }
        }
        if (rxLen > j - start) {
          this.pushTok(rxKind, start, start + rxLen);
          i = start + rxLen;
        } else {
          i = j;
          this.pushTok(LEX_FLOAT if isFlt else LEX_INT, start, i);
        }
        continue;
      }
      if (rxLen > 0) {
        let bestOpLen = 0;
        for (opc in this.ops) {
          if (opc.len > bestOpLen && matchRawAt(this.srcPtr, this.srcLen, i, opc.ptr, opc.len)) {
            bestOpLen = opc.len;
          }
        }
        if (rxLen >= bestOpLen && c != '"' && c != '`') {
          this.pushTok(rxKind, i, i + rxLen);
          i += rxLen;
          continue;
        }
      }
      if (c == '`') {
        if (this.enableModalTemplates) {
          i = this.scanModalTemplate(i, true);
          continue;
        }
        let start = i;
        let endPos = this.scanTemplateEnd(start);
        if (endPos < 0) {
          // Unterminated backtick at EOF: emit invalid punct token so parser reports a clean error
          this.pushTok(LEX_PUNCT, start, this.srcLen);
          i = this.srcLen;
          continue;
        }
        this.pushTok(LEX_TEMPLATE, start, endPos);
        i = endPos;
        continue;
      }
      if (this.enableModalTemplates && this.tmplDepth > 0) {
        if (c == '{') {
          this.setTopTmplBraceDepth(this.topTmplBraceDepth() + 1);
          this.pushTok(LEX_PUNCT_BASE + '{', i, i + 1);
          i += 1;
          continue;
        }
        if (c == '}') {
          let curDepth = this.topTmplBraceDepth();
          if (curDepth <= 1) {
            this.popTmplFrame();
            i = this.scanModalTemplate(i, false);
            continue;
          }
          this.setTopTmplBraceDepth(curDepth - 1);
          this.pushTok(LEX_PUNCT_BASE + '}', i, i + 1);
          i += 1;
          continue;
        }
      }
      if (c == '"') {
        let start = i;
        i += 1;
        while (i < this.srcLen && ((this.srcPtr as u8*)[i] as i32) != '"') {
          if (((this.srcPtr as u8*)[i] as i32) == '\\' && i + 1 < this.srcLen) i += 2;
          else i += 1;
        }
        if (i < this.srcLen) i += 1;
        this.pushTok(LEX_STR, start, i);
        continue;
      }
      if (this.singleQuoteIdent != 0 && c == '\'') {
        let start = i;
        i += 1;
        while (i < this.srcLen && ((this.srcPtr as u8*)[i] as i32) != '\'') {
          if (((this.srcPtr as u8*)[i] as i32) == '\\' && i + 1 < this.srcLen) i += 2;
          else i += 1;
        }
        if (i < this.srcLen) i += 1;
        this.pushTok(LEX_IDENT, start, i);
        continue;
      }
      if (this.singleQuoteIdent == 0 && c == '\'') {
        let start = i;
        i += 1;
        if (i < this.srcLen && ((this.srcPtr as u8*)[i] as i32) == '\\' && i + 1 < this.srcLen) i += 2;
        else if (i < this.srcLen) i += 1;
        if (i < this.srcLen && ((this.srcPtr as u8*)[i] as i32) == '\'') i += 1;
        this.pushTok(LEX_INT, start, i);
        continue;
      }
      // Check registered multi-char operators (longest match)
      let bestLen = 0;
      let bestKind = 0;
      for (op in this.ops) {
        if (op.len > bestLen && matchRawAt(this.srcPtr, this.srcLen, i, op.ptr, op.len)) {
          bestLen = op.len;
          bestKind = op.kind;
        }
      }
      if (bestLen > 0) {
        this.pushTok(bestKind, i, i + bestLen);
        i += bestLen;
        continue;
      }
      // Single-char / single-codepoint punctuation encoded as LEX_PUNCT_BASE + first byte
      let step = 1 if c < 0x80 else utf8SeqLen(c);
      if (i + step > this.srcLen) step = this.srcLen - i;
      this.pushTok(LEX_PUNCT_BASE + c, i, i + step);
      i += step;
    }
    if (this.indentEnabled != 0) {
      while (indDepth > 1) {
        indDepth -= 1;
        this.pushTok(SCAN_DEDENT, this.srcLen, this.srcLen);
      }
    }
    this.pushTok(LEX_EOF, this.srcLen, this.srcLen);
    return this.tokCount;
  }
}

export function dslLangTagToMaskView(tag: String): i32 {
  if (tag == "en") return LANG_EN;
  if (tag == "ar") return LANG_AR;
  if (tag == "es") return LANG_ES;
  if (tag == "fr") return LANG_FR;
  if (tag == "de") return LANG_DE;
  if (tag == "ja") return LANG_JA;
  if (tag == "zh") return LANG_ZH;
  if (tag == "ru") return LANG_RU;
  if (tag == "all") return LANG_ALL;
  return LANG_ALL;
}

export function dslLangTagToMask(ptr: usize, len: i32): i32 {
  return dslLangTagToMaskView(String.new(ptr, len as isize));
}

function isAlpha(c: i32): bool {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_';
}

function utf8SeqLen(b: i32): i32 {
  if (b < 0x80) return 1;
  if ((b & 0xE0) == 0xC0) return 2;
  if ((b & 0xF0) == 0xE0) return 3;
  if ((b & 0xF8) == 0xF0) return 4;
  return 1;
}

function decodeUtf8At(src: String, pos: i32, outLenPtr: i32*): i32 {
  let srcLen = src.len as i32;
  let b0 = src.data[pos as isize] as i32;
  if (b0 < 0x80) {
    outLenPtr[0] = 1;
    return b0;
  }
  if ((b0 & 0xE0) == 0xC0 && pos + 1 < srcLen) {
    let b1 = src.data[(pos + 1) as isize] as i32;
    if ((b1 & 0xC0) == 0x80) {
      let cp = ((b0 & 0x1F) << 6) | (b1 & 0x3F);
      if (cp >= 0x80) {
        outLenPtr[0] = 2;
        return cp;
      }
    }
  } else if ((b0 & 0xF0) == 0xE0 && pos + 2 < srcLen) {
    let b1 = src.data[(pos + 1) as isize] as i32;
    let b2 = src.data[(pos + 2) as isize] as i32;
    if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80) {
      let cp = ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F);
      if (cp >= 0x800 && !(cp >= 0xD800 && cp <= 0xDFFF)) {
        outLenPtr[0] = 3;
        return cp;
      }
    }
  } else if ((b0 & 0xF8) == 0xF0 && pos + 3 < srcLen) {
    let b1 = src.data[(pos + 1) as isize] as i32;
    let b2 = src.data[(pos + 2) as isize] as i32;
    let b3 = src.data[(pos + 3) as isize] as i32;
    if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80 && (b3 & 0xC0) == 0x80) {
      let cp = ((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F);
      if (cp >= 0x10000 && cp <= 0x10FFFF) {
        outLenPtr[0] = 4;
        return cp;
      }
    }
  }
  outLenPtr[0] = 1;
  return -1;
}

function isUnicodeIdentStart(cp: i32): bool {
  if (cp < 0x80) return isAlpha(cp);
  if (cp < 0xC0) return cp == 0xAA || cp == 0xB5 || cp == 0xBA;
  if (cp == 0xD7 || cp == 0xF7) return false;
  if (cp <= 0x05FF) return true; // Latin-Ext, Greek, Cyrillic, Armenian, Hebrew
  if (cp <= 0x08FF) {
    // Arabic, Syriac, Thaana, NKo, Samaritan, Mandaic: exclude punctuation, digits, and combining marks
    if (cp <= 0x061F) return false;
    if (cp >= 0x064B && cp <= 0x066D) return false;
    if (cp == 0x06D4) return false;
    if (cp >= 0x06D6 && cp <= 0x06ED) return false;
    if (cp >= 0x06F0 && cp <= 0x06F9) return false;
    return true;
  }
  if (cp <= 0x1FFF) return true; // Indic, Thai, Tibetan, Georgian, Ethiopic, Greek Ext
  if (cp <= 0x2BFF) return false; // Punctuation, spaces, arrows, math operators, symbols
  if (cp <= 0x2FEF) return true; // Glagolitic, Coptic, Tifinagh, CJK Radicals
  if (cp <= 0x303F) return false; // CJK Symbols and Punctuation (incl. U+3000 space)
  if (cp <= 0xD7AF) return true; // Hiragana, Katakana, Bopomofo, CJK Unified, Yi, Hangul
  if (cp >= 0xF900 && cp <= 0xFAFF) return true; // CJK Compatibility Ideographs
  if (cp >= 0xFB50 && cp <= 0xFDFF) return true; // Arabic Presentation Forms-A
  if (cp >= 0xFE70 && cp <= 0xFEFC) return true; // Arabic Presentation Forms-B
  if (cp >= 0xFF21 && cp <= 0xFF3A) return true; // Fullwidth A-Z
  if (cp >= 0xFF41 && cp <= 0xFF5A) return true; // Fullwidth a-z
  if (cp >= 0xFF66 && cp <= 0xFFDC) return true; // Halfwidth Katakana / Hangul
  if (cp >= 0x10000 && cp <= 0x1EFFF) return true; // Historic scripts, Adlam, Math Alphanum
  return false;
}

function isUnicodeIdentCont(cp: i32): bool {
  if (cp < 0x80) return isAlpha(cp) || isDigit(cp);
  if (isUnicodeIdentStart(cp)) return true;
  if (cp >= 0x0300 && cp <= 0x036F) return true; // Combining Diacritical Marks
  if (cp >= 0x064B && cp <= 0x065F) return true; // Arabic tashkeel / harakat
  if (cp >= 0x0660 && cp <= 0x0669) return true; // Arabic-Indic digits
  if (cp == 0x0670) return true; // Arabic superscript alef
  if (cp >= 0x06D6 && cp <= 0x06ED) return true; // Arabic Quranic/combining marks
  if (cp >= 0x06F0 && cp <= 0x06F9) return true; // Extended Arabic-Indic digits
  if (cp == 0x200C || cp == 0x200D) return true; // ZWNJ / ZWJ
  if (cp >= 0xFF10 && cp <= 0xFF19) return true; // Fullwidth digits
  return false;
}

function isDigit(c: i32): bool {
  return c >= '0' && c <= '9';
}

function digitStepVal(src: String, pos: i32, outStepPtr: i32*): i32 {
  let srcLen = src.len as i32;
  if (pos >= srcLen) return -1;
  let b0 = src.data[pos as isize] as i32;
  if (b0 >= '0' && b0 <= '9') {
    outStepPtr[0] = 1;
    return b0 - '0';
  }
  if (pos + 1 < srcLen) {
    let b1 = src.data[(pos + 1) as isize] as i32;
    if (b0 == 0xD9 && b1 >= 0xA0 && b1 <= 0xA9) {
      outStepPtr[0] = 2;
      return b1 - 0xA0;
    }
    if (b0 == 0xDB && b1 >= 0xB0 && b1 <= 0xB9) {
      outStepPtr[0] = 2;
      return b1 - 0xB0;
    }
  }
  return -1;
}

function isHexDigit(c: i32): bool {
  return isDigit(c) || (c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f');
}

function foldAsciiLower(b: i32): i32 {
  if (b >= 'A' && b <= 'Z') return b + 32;
  return b;
}

function matchRawAt(srcPtr: usize, srcLen: i32, pos: i32, patPtr: usize, patLen: i32): bool {
  if (pos < 0 || pos + patLen > srcLen) return false;
  let sb = srcPtr as u8*;
  let pb = patPtr as u8*;
  for (let i = 0; i < patLen; i += 1) {
    if (sb[pos + i] != pb[i]) return false;
  }
  return true;
}

function matchSliceAt(src: String, pos: i32, pat: String): bool {
  if (pos < 0 || ((pos as isize) + pat.len) > src.len) return false;
  for (i in 0..pat.len) {
    if (src.data[(pos as isize) + i] != pat.data[i]) return false;
  }
  return true;
}

