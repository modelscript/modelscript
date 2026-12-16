// SPDX-License-Identifier: AGPL-3.0-or-later
// i18n Message Key & Semantic/Lifecycle Hook Extractors for Linear CSTs.
// Ported from packages/dsl/src/tools/{i18n-extractor.ts,hook-extractor.ts}.

import { stdAlloc, stdSliceEq } from "../std/alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../std/alloc/scratch-pool";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../std/text/buf";
import {
  stringInternerIntern,
  stringInternerLen,
  stringInternerLookup,
  stringInternerNew,
  stringInternerPtr,
} from "../std/text/interner";
import { CST_ERROR, CstArena, CstNode, cstChildByField, cstNodePtr } from "./linear-cst";

export newtype I18nEntryId = i32;
export newtype HookEntryId = i32;
export newtype StrSymId = i32;

export enum HookKind {
  Indexer = 0,
  Query = 1,
  Lint = 2,
  Ref = 3,
  I18n = 4,
  Graphics = 5,
  Visual = 6,
  Lifecycle = 7,
}

export enum I18nContextMode {
  Scope = 0,
  Self = 1,
}

export struct I18nRuleSpec {
  nodeKind: i32;
  fieldId: i32;
  contextMode: I18nContextMode;
  pushesScope: bool;
  scopeFieldId: i32;
  stripQuotes: bool;
}

export struct I18nEntry {
  id: I18nEntryId;
  msgIdSym: StrSymId;
  msgCtxtSym: StrSymId;
  keySym: StrSymId;
  locHead: i32;
  locTail: i32;
  locCount: i32;
  firstLine: i32;
}

export struct HookRuleSpec {
  nodeKind: i32;
  fieldId: i32;
  kind: HookKind;
  hookNameSym: StrSymId;
  targetKindSym: StrSymId;
  resolveQualified: bool;
}

export struct HookEntry {
  id: HookEntryId;
  kind: HookKind;
  nodeId: i32;
  nodeKind: i32;
  startOff: i32;
  endOff: i32;
  ruleNameSym: StrSymId;
  hookNameSym: StrSymId;
  targetSym: StrSymId;
  resolveQualified: bool;
}

@no_gc
function computeLine1Based(srcPtr: usize, srcLen: i32, byteOff: i32): i32 {
  if (srcPtr == 0 || byteOff <= 0) return 1;
  let limit: i32 = byteOff < srcLen ? byteOff : srcLen;
  let line: i32 = 1;
  let p: ptr<u8> = srcPtr as ptr<u8>;
  for (let i: i32 = 0; i < limit; i += 1) {
    if ((p[i] as i32) == 10) line += 1;
  }
  return line;
}

function appendPoEscaped(outBuf: usize, p: usize, len: i32): void {
  stdBufByte(outBuf, 34); // '"'
  if (p != 0 && len > 0) {
    let bytes: ptr<u8> = p as ptr<u8>;
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = bytes[i] as i32;
      if (c == 34 || c == 92) {
        stdBufByte(outBuf, 92);
        stdBufByte(outBuf, c);
      } else if (c == 10) {
        stdBufByte(outBuf, 92);
        stdBufByte(outBuf, 110);
      } else if (c == 13) {
        stdBufByte(outBuf, 92);
        stdBufByte(outBuf, 114);
      } else if (c == 9) {
        stdBufByte(outBuf, 92);
        stdBufByte(outBuf, 116);
      } else {
        stdBufByte(outBuf, c);
      }
    }
  }
  stdBufByte(outBuf, 34); // '"'
}

@no_gc
function hookKindNamePtr(kind: HookKind): ptr<u8> {
  match (kind) {
    Indexer => { return "indexer" as ptr<u8>; },
    Query => { return "query" as ptr<u8>; },
    Lint => { return "lint" as ptr<u8>; },
    Ref => { return "ref" as ptr<u8>; },
    I18n => { return "i18n" as ptr<u8>; },
    Graphics => { return "graphics" as ptr<u8>; },
    Visual => { return "visual" as ptr<u8>; },
    Lifecycle => { return "lifecycle" as ptr<u8>; },
    _ => { return "lifecycle" as ptr<u8>; }
  }
}

export struct I18nExtractor {
  internerPtr: usize;
  entriesPtr: ptr<I18nEntry>;
  entryCount: i32;
  entryCap: i32;
  // SoA location nodes for deduplicated #: file:line emission
  locSymIds: ptr<i32>;
  locNexts: ptr<i32>;
  locCount: i32;
  locCap: i32;
  // Configured CST extraction rules
  rulesPtr: ptr<I18nRuleSpec>;
  ruleCount: i32;
  ruleCap: i32;
  // Lexical scope stack (interned StrSymIds)
  scopeStackPtr: ptr<i32>;
  scopeDepth: i32;
  scopeCap: i32;
  scratch: ptr<ScratchPool>;

  fn create(initCap: i32): ptr<I18nExtractor> {
    let eCap: i32 = initCap > 16 ? initCap : 64;
    let lCap: i32 = eCap * 2;
    let rCap: i32 = 32;
    let sCap: i32 = 32;
    let ext: ptr<I18nExtractor> = stdAlloc(sizeof(I18nExtractor) as i32) as ptr<I18nExtractor>;
    ext.internerPtr = stringInternerNew(0, eCap * 4, 8192);
    ext.entriesPtr = stdAlloc(eCap * (sizeof(I18nEntry) as i32)) as ptr<I18nEntry>;
    ext.entryCount = 0;
    ext.entryCap = eCap;
    ext.locSymIds = stdAlloc(lCap * 4) as ptr<i32>;
    ext.locNexts = stdAlloc(lCap * 4) as ptr<i32>;
    ext.locCount = 0;
    ext.locCap = lCap;
    ext.rulesPtr = stdAlloc(rCap * (sizeof(I18nRuleSpec) as i32)) as ptr<I18nRuleSpec>;
    ext.ruleCount = 0;
    ext.ruleCap = rCap;
    ext.scopeStackPtr = stdAlloc(sCap * 4) as ptr<i32>;
    ext.scopeDepth = 0;
    ext.scopeCap = sCap;
    ext.scratch = scratchPoolNew(4096);
    return ext;
  }

  fn addRule(
    self: ptr<I18nExtractor>,
    nodeKind: i32,
    fieldId: i32,
    contextMode: I18nContextMode,
    pushesScope: bool,
    scopeFieldId: i32,
    stripQuotes: bool
  ): bool {
    if ((self as usize) == 0) return false;
    if (self.ruleCount >= self.ruleCap) {
      let nc: i32 = self.ruleCap * 2;
      let nr: ptr<I18nRuleSpec> = stdAlloc(nc * (sizeof(I18nRuleSpec) as i32)) as ptr<I18nRuleSpec>;
      for (let i: i32 = 0; i < self.ruleCount; i += 1) nr[i] = self.rulesPtr[i];
      self.rulesPtr = nr;
      self.ruleCap = nc;
    }
    let idx: i32 = self.ruleCount;
    self.rulesPtr[idx] = I18nRuleSpec {
      nodeKind: nodeKind,
      fieldId: fieldId,
      contextMode: contextMode,
      pushesScope: pushesScope,
      scopeFieldId: scopeFieldId,
      stripQuotes: stripQuotes,
    };
    self.ruleCount = idx + 1;
    return true;
  }

  fn findEntryByKey(self: ptr<I18nExtractor>, keySym: StrSymId): I18nEntryId {
    for (let i: i32 = 0; i < self.entryCount; i += 1) {
      if ((self.entriesPtr[i].keySym as i32) == (keySym as i32)) {
        return i as I18nEntryId;
      }
    }
    return -1 as I18nEntryId;
  }

  fn appendLoc(self: ptr<I18nExtractor>, entryIdx: i32, locSym: i32): void {
    // Deduplicate existing location for this entry
    let cur: i32 = self.entriesPtr[entryIdx].locHead;
    while (cur >= 0) {
      if (self.locSymIds[cur] == locSym) return;
      cur = self.locNexts[cur];
    }
    if (self.locCount >= self.locCap) {
      let nc: i32 = self.locCap * 2;
      let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.locCount; i += 1) {
        ns[i] = self.locSymIds[i];
        nn[i] = self.locNexts[i];
      }
      self.locSymIds = ns;
      self.locNexts = nn;
      self.locCap = nc;
    }
    let locIdx: i32 = self.locCount;
    self.locSymIds[locIdx] = locSym;
    self.locNexts[locIdx] = -1;
    self.locCount = locIdx + 1;

    if (self.entriesPtr[entryIdx].locHead < 0) {
      self.entriesPtr[entryIdx].locHead = locIdx;
      self.entriesPtr[entryIdx].locTail = locIdx;
    } else {
      let tail: i32 = self.entriesPtr[entryIdx].locTail;
      self.locNexts[tail] = locIdx;
      self.entriesPtr[entryIdx].locTail = locIdx;
    }
    self.entriesPtr[entryIdx].locCount = self.entriesPtr[entryIdx].locCount + 1;
  }

  fn addEntry(
    self: ptr<I18nExtractor>,
    msgPtr: usize,
    msgLen: i32,
    ctxtPtr: usize,
    ctxtLen: i32,
    srcFilePtr: usize,
    srcFileLen: i32,
    line: i32,
    stripQuotes: bool
  ): I18nEntryId {
    if ((self as usize) == 0 || msgPtr == 0 || msgLen <= 0) return -1 as I18nEntryId;
    let mPtr: usize = msgPtr;
    let mLen: i32 = msgLen;
    if (stripQuotes && mLen >= 2) {
      let first: i32 = load<u8>(mPtr) as i32;
      let last: i32 = load<u8>(mPtr + ((mLen - 1) as usize)) as i32;
      if ((first == 34 && last == 34) || (first == 39 && last == 39)) {
        mPtr = mPtr + 1;
        mLen = mLen - 2;
      }
    }
    if (mLen <= 0) return -1 as I18nEntryId;

    let msgSym: StrSymId = stringInternerIntern(self.internerPtr, mPtr, mLen) as StrSymId;
    let cLen: i32 = ctxtPtr != 0 && ctxtLen > 0 ? ctxtLen : 0;
    let ctxtSym: StrSymId = (cLen > 0 ? stringInternerIntern(self.internerPtr, ctxtPtr, cLen) : -1) as StrSymId;

    let keySym: StrSymId = -1 as StrSymId;
    with (scratchScope(self.scratch)) {
      let keyLen: i32 = cLen + 1 + mLen;
      let keyMem: ptr<u8> = self.scratch.allocU8(keyLen + 1);
      for (let i: i32 = 0; i < cLen; i += 1) {
        keyMem[i] = load<u8>(ctxtPtr + (i as usize));
      }
      keyMem[cLen] = 4 as u8; // '\x04' context separator matching gettext & i18n-extractor.ts
      for (let i: i32 = 0; i < mLen; i += 1) {
        keyMem[cLen + 1 + i] = load<u8>(mPtr + (i as usize));
      }
      keySym = stringInternerIntern(self.internerPtr, keyMem as usize, keyLen) as StrSymId;
    }

    let existing: I18nEntryId = self.findEntryByKey(keySym);
    let idx: i32 = existing as i32;
    if (idx < 0) {
      if (self.entryCount >= self.entryCap) {
        let nc: i32 = self.entryCap * 2;
        let ne: ptr<I18nEntry> = stdAlloc(nc * (sizeof(I18nEntry) as i32)) as ptr<I18nEntry>;
        for (let i: i32 = 0; i < self.entryCount; i += 1) ne[i] = self.entriesPtr[i];
        self.entriesPtr = ne;
        self.entryCap = nc;
      }
      idx = self.entryCount;
      self.entriesPtr[idx] = I18nEntry {
        id: idx as I18nEntryId,
        msgIdSym: msgSym,
        msgCtxtSym: ctxtSym,
        keySym: keySym,
        locHead: -1,
        locTail: -1,
        locCount: 0,
        firstLine: line > 0 ? line : 1,
      };
      self.entryCount = idx + 1;
    }

    if (srcFilePtr != 0 && srcFileLen > 0 && line > 0) {
      with (scratchScope(self.scratch)) {
        let locMem: ptr<u8> = self.scratch.allocU8(srcFileLen + 20);
        for (let i: i32 = 0; i < srcFileLen; i += 1) {
          locMem[i] = load<u8>(srcFilePtr + (i as usize));
        }
        locMem[srcFileLen] = 58 as u8; // ':'
        let pos: i32 = srcFileLen + 1;
        let v: i32 = line;
        let rev: ptr<u8> = self.scratch.allocU8(16);
        let rn: i32 = 0;
        while (v > 0) {
          rev[rn] = (48 + (v % 10)) as u8;
          rn += 1;
          v = v / 10;
        }
        while (rn > 0) {
          rn -= 1;
          locMem[pos] = rev[rn];
          pos += 1;
        }
        let locSym: i32 = stringInternerIntern(self.internerPtr, locMem as usize, pos);
        self.appendLoc(idx, locSym);
      }
    }

    return idx as I18nEntryId;
  }

  fn pushScope(self: ptr<I18nExtractor>, ptr: usize, len: i32, stripQuotes: bool): bool {
    if (ptr == 0 || len <= 0) return false;
    let p: usize = ptr;
    let l: i32 = len;
    if (stripQuotes && l >= 2) {
      let first: i32 = load<u8>(p) as i32;
      let last: i32 = load<u8>(p + ((l - 1) as usize)) as i32;
      if ((first == 34 && last == 34) || (first == 39 && last == 39)) {
        p = p + 1;
        l = l - 2;
      }
    }
    if (l <= 0) return false;
    if (self.scopeDepth >= self.scopeCap) {
      let nc: i32 = self.scopeCap * 2;
      let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.scopeDepth; i += 1) ns[i] = self.scopeStackPtr[i];
      self.scopeStackPtr = ns;
      self.scopeCap = nc;
    }
    let sym: i32 = stringInternerIntern(self.internerPtr, p, l);
    self.scopeStackPtr[self.scopeDepth] = sym;
    self.scopeDepth = self.scopeDepth + 1;
    return true;
  }

  fn popScope(self: ptr<I18nExtractor>): void {
    if (self.scopeDepth > 0) self.scopeDepth = self.scopeDepth - 1;
  }

  fn buildScopeContext(self: ptr<I18nExtractor>, outMem: ptr<u8>, maxBytes: i32): i32 {
    let pos: i32 = 0;
    for (let i: i32 = 0; i < self.scopeDepth; i += 1) {
      if (i > 0 && pos < maxBytes) {
        outMem[pos] = 46 as u8; // '.'
        pos += 1;
      }
      let sym: i32 = self.scopeStackPtr[i];
      let sp: usize = stringInternerPtr(self.internerPtr, sym);
      let sl: i32 = stringInternerLen(self.internerPtr, sym);
      for (let k: i32 = 0; k < sl && pos < maxBytes; k += 1) {
        outMem[pos] = load<u8>(sp + (k as usize));
        pos += 1;
      }
    }
    return pos;
  }

  fn walkNode(
    self: ptr<I18nExtractor>,
    arenaPtr: usize,
    nodeId: i32,
    srcFilePtr: usize,
    srcFileLen: i32,
    depth: i32
  ): i32 {
    if (nodeId < 0 || depth > 128) return 0;
    let a: CstArena = changetype<CstArena>(arenaPtr);
    let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
    if (n.kind == CST_ERROR) return 0;

    let added: i32 = 0;
    let pushedScopes: i32 = 0;

    // 1. Push any scope names declared on matching rules
    for (let ri: i32 = 0; ri < self.ruleCount; ri += 1) {
      let r: I18nRuleSpec = self.rulesPtr[ri];
      if (r.nodeKind != n.kind || !r.pushesScope) continue;
      let scNodeId: i32 = r.scopeFieldId >= 0 ? cstChildByField(arenaPtr, nodeId, r.scopeFieldId) : nodeId;
      if (scNodeId >= 0) {
        let sn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, scNodeId));
        if (sn.end > sn.start && sn.kind != CST_ERROR) {
          if (self.pushScope(a.srcPtr + (sn.start as usize), sn.end - sn.start, r.stripQuotes)) {
            pushedScopes += 1;
          }
        }
      }
    }

    // 2. Extract i18n text entries for matching rules
    let line: i32 = computeLine1Based(a.srcPtr, a.srcLen, n.start);
    for (let ri: i32 = 0; ri < self.ruleCount; ri += 1) {
      let r: I18nRuleSpec = self.rulesPtr[ri];
      if (r.nodeKind != n.kind || r.fieldId < -1) continue;
      let txtNodeId: i32 = r.fieldId >= 0 ? cstChildByField(arenaPtr, nodeId, r.fieldId) : nodeId;
      if (txtNodeId < 0) continue;
      let tn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, txtNodeId));
      if (tn.end <= tn.start || tn.kind == CST_ERROR) continue;

      let txtPtr: usize = a.srcPtr + (tn.start as usize);
      let txtLen: i32 = tn.end - tn.start;

      with (scratchScope(self.scratch)) {
        let ctxtBuf: ptr<u8> = self.scratch.allocU8(2048);
        let ctxtLen: i32 = self.buildScopeContext(ctxtBuf, 2000);
        match (r.contextMode) {
          Self => {
            if (ctxtLen > 0 && ctxtLen < 2000) {
              ctxtBuf[ctxtLen] = 46 as u8;
              ctxtLen += 1;
            }
            for (let k: i32 = 0; k < txtLen && ctxtLen < 2040; k += 1) {
              ctxtBuf[ctxtLen] = load<u8>(txtPtr + (k as usize));
              ctxtLen += 1;
            }
          },
          Scope => {},
          _ => {}
        }
        let eid: I18nEntryId = self.addEntry(
          txtPtr,
          txtLen,
          ctxtBuf as usize,
          ctxtLen,
          srcFilePtr,
          srcFileLen,
          line,
          r.stripQuotes
        );
        if ((eid as i32) >= 0) added += 1;
      }
    }

    // 3. Recurse over healthy children
    let ch: i32 = n.firstChild;
    while (ch >= 0) {
      added += self.walkNode(arenaPtr, ch, srcFilePtr, srcFileLen, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }

    // 4. Pop pushed scopes
    for (let p: i32 = 0; p < pushedScopes; p += 1) {
      self.popScope();
    }
    return added;
  }

  fn extractFromCst(
    self: ptr<I18nExtractor>,
    arenaPtr: usize,
    rootId: i32,
    srcFilePtr: usize,
    srcFileLen: i32
  ): i32 {
    if ((self as usize) == 0 || arenaPtr == 0 || rootId < 0) return 0;
    return self.walkNode(arenaPtr, rootId, srcFilePtr, srcFileLen, 0);
  }

  fn count(self: ptr<I18nExtractor>): i32 {
    return (self as usize) != 0 ? self.entryCount : 0;
  }

  fn entryAt(self: ptr<I18nExtractor>, id: I18nEntryId): I18nEntry {
    return self.entriesPtr[id as i32];
  }

  fn msgIdPtr(self: ptr<I18nExtractor>, id: I18nEntryId): usize {
    return stringInternerPtr(self.internerPtr, self.entriesPtr[id as i32].msgIdSym as i32);
  }

  fn msgIdLen(self: ptr<I18nExtractor>, id: I18nEntryId): i32 {
    return stringInternerLen(self.internerPtr, self.entriesPtr[id as i32].msgIdSym as i32);
  }

  fn msgCtxtPtr(self: ptr<I18nExtractor>, id: I18nEntryId): usize {
    let sym: i32 = self.entriesPtr[id as i32].msgCtxtSym as i32;
    return sym >= 0 ? stringInternerPtr(self.internerPtr, sym) : 0;
  }

  fn msgCtxtLen(self: ptr<I18nExtractor>, id: I18nEntryId): i32 {
    let sym: i32 = self.entriesPtr[id as i32].msgCtxtSym as i32;
    return sym >= 0 ? stringInternerLen(self.internerPtr, sym) : 0;
  }

  fn generatePot(self: ptr<I18nExtractor>, outBuf: usize): i32 {
    if ((self as usize) == 0 || outBuf == 0) return 0;
    // msgid ""
    stdBufStr(outBuf, "msgid " as ptr<u8>);
    stdBufByte(outBuf, 34);
    stdBufByte(outBuf, 34);
    stdBufByte(outBuf, 10);
    // msgstr ""
    stdBufStr(outBuf, "msgstr " as ptr<u8>);
    stdBufByte(outBuf, 34);
    stdBufByte(outBuf, 34);
    stdBufByte(outBuf, 10);
    // "Content-Type: text/plain; charset=UTF-8\n"
    stdBufByte(outBuf, 34);
    stdBufStr(outBuf, "Content-Type: text/plain; charset=UTF-8" as ptr<u8>);
    stdBufByte(outBuf, 92);
    stdBufByte(outBuf, 110);
    stdBufByte(outBuf, 34);
    stdBufByte(outBuf, 10);
    // "Content-Transfer-Encoding: 8bit\n"
    stdBufByte(outBuf, 34);
    stdBufStr(outBuf, "Content-Transfer-Encoding: 8bit" as ptr<u8>);
    stdBufByte(outBuf, 92);
    stdBufByte(outBuf, 110);
    stdBufByte(outBuf, 34);
    stdBufByte(outBuf, 10);
    // "Project-Id-Version: \n"
    stdBufByte(outBuf, 34);
    stdBufStr(outBuf, "Project-Id-Version: " as ptr<u8>);
    stdBufByte(outBuf, 92);
    stdBufByte(outBuf, 110);
    stdBufByte(outBuf, 34);
    stdBufByte(outBuf, 10);
    stdBufByte(outBuf, 10);

    for (let i: i32 = 0; i < self.entryCount; i += 1) {
      let e: I18nEntry = self.entriesPtr[i];
      let curLoc: i32 = e.locHead;
      while (curLoc >= 0) {
        let lSym: i32 = self.locSymIds[curLoc];
        stdBufStr(outBuf, "#: " as ptr<u8>);
        stdBufSlice(outBuf, stringInternerPtr(self.internerPtr, lSym), stringInternerLen(self.internerPtr, lSym));
        stdBufByte(outBuf, 10);
        curLoc = self.locNexts[curLoc];
      }
      if ((e.msgCtxtSym as i32) >= 0) {
        let cp: usize = stringInternerPtr(self.internerPtr, e.msgCtxtSym as i32);
        let cl: i32 = stringInternerLen(self.internerPtr, e.msgCtxtSym as i32);
        if (cl > 0) {
          stdBufStr(outBuf, "msgctxt " as ptr<u8>);
          appendPoEscaped(outBuf, cp, cl);
          stdBufByte(outBuf, 10);
        }
      }
      stdBufStr(outBuf, "msgid " as ptr<u8>);
      appendPoEscaped(
        outBuf,
        stringInternerPtr(self.internerPtr, e.msgIdSym as i32),
        stringInternerLen(self.internerPtr, e.msgIdSym as i32)
      );
      stdBufByte(outBuf, 10);
      stdBufStr(outBuf, "msgstr " as ptr<u8>);
      stdBufByte(outBuf, 34);
      stdBufByte(outBuf, 34);
      stdBufByte(outBuf, 10);
      stdBufByte(outBuf, 10);
    }
    return stdBufLen(outBuf);
  }
}

export struct HookExtractor {
  internerPtr: usize;
  entriesPtr: ptr<HookEntry>;
  entryCount: i32;
  entryCap: i32;
  rulesPtr: ptr<HookRuleSpec>;
  ruleCount: i32;
  ruleCap: i32;
  scratch: ptr<ScratchPool>;

  fn create(initCap: i32): ptr<HookExtractor> {
    let eCap: i32 = initCap > 16 ? initCap : 64;
    let rCap: i32 = 32;
    let hx: ptr<HookExtractor> = stdAlloc(sizeof(HookExtractor) as i32) as ptr<HookExtractor>;
    hx.internerPtr = stringInternerNew(0, eCap * 4, 8192);
    hx.entriesPtr = stdAlloc(eCap * (sizeof(HookEntry) as i32)) as ptr<HookEntry>;
    hx.entryCount = 0;
    hx.entryCap = eCap;
    hx.rulesPtr = stdAlloc(rCap * (sizeof(HookRuleSpec) as i32)) as ptr<HookRuleSpec>;
    hx.ruleCount = 0;
    hx.ruleCap = rCap;
    hx.scratch = scratchPoolNew(4096);
    return hx;
  }

  fn addRule(
    self: ptr<HookExtractor>,
    nodeKind: i32,
    fieldId: i32,
    kind: HookKind,
    hookNamePtr: usize,
    hookNameLen: i32,
    targetKindPtr: usize,
    targetKindLen: i32,
    resolveQualified: bool
  ): bool {
    if ((self as usize) == 0) return false;
    if (self.ruleCount >= self.ruleCap) {
      let nc: i32 = self.ruleCap * 2;
      let nr: ptr<HookRuleSpec> = stdAlloc(nc * (sizeof(HookRuleSpec) as i32)) as ptr<HookRuleSpec>;
      for (let i: i32 = 0; i < self.ruleCount; i += 1) nr[i] = self.rulesPtr[i];
      self.rulesPtr = nr;
      self.ruleCap = nc;
    }
    let hnSym: StrSymId = (hookNamePtr != 0 && hookNameLen > 0
      ? stringInternerIntern(self.internerPtr, hookNamePtr, hookNameLen)
      : -1) as StrSymId;
    let tkSym: StrSymId = (targetKindPtr != 0 && targetKindLen > 0
      ? stringInternerIntern(self.internerPtr, targetKindPtr, targetKindLen)
      : -1) as StrSymId;
    let idx: i32 = self.ruleCount;
    self.rulesPtr[idx] = HookRuleSpec {
      nodeKind: nodeKind,
      fieldId: fieldId,
      kind: kind,
      hookNameSym: hnSym,
      targetKindSym: tkSym,
      resolveQualified: resolveQualified,
    };
    self.ruleCount = idx + 1;
    return true;
  }

  fn registerHook(
    self: ptr<HookExtractor>,
    kind: HookKind,
    nodeId: i32,
    nodeKind: i32,
    startOff: i32,
    endOff: i32,
    ruleNamePtr: usize,
    ruleNameLen: i32,
    hookNamePtr: usize,
    hookNameLen: i32,
    targetPtr: usize,
    targetLen: i32,
    resolveQualified: bool
  ): HookEntryId {
    if ((self as usize) == 0) return -1 as HookEntryId;
    if (self.entryCount >= self.entryCap) {
      let nc: i32 = self.entryCap * 2;
      let ne: ptr<HookEntry> = stdAlloc(nc * (sizeof(HookEntry) as i32)) as ptr<HookEntry>;
      for (let i: i32 = 0; i < self.entryCount; i += 1) ne[i] = self.entriesPtr[i];
      self.entriesPtr = ne;
      self.entryCap = nc;
    }
    let rSym: StrSymId = (ruleNamePtr != 0 && ruleNameLen > 0
      ? stringInternerIntern(self.internerPtr, ruleNamePtr, ruleNameLen)
      : -1) as StrSymId;
    let hSym: StrSymId = (hookNamePtr != 0 && hookNameLen > 0
      ? stringInternerIntern(self.internerPtr, hookNamePtr, hookNameLen)
      : -1) as StrSymId;
    let tSym: StrSymId = (targetPtr != 0 && targetLen > 0
      ? stringInternerIntern(self.internerPtr, targetPtr, targetLen)
      : -1) as StrSymId;
    let idx: i32 = self.entryCount;
    self.entriesPtr[idx] = HookEntry {
      id: idx as HookEntryId,
      kind: kind,
      nodeId: nodeId,
      nodeKind: nodeKind,
      startOff: startOff,
      endOff: endOff,
      ruleNameSym: rSym,
      hookNameSym: hSym,
      targetSym: tSym,
      resolveQualified: resolveQualified,
    };
    self.entryCount = idx + 1;
    return idx as HookEntryId;
  }

  fn extractFromCst(self: ptr<HookExtractor>, arenaPtr: usize, rootId: i32): i32 {
    if ((self as usize) == 0 || arenaPtr == 0 || rootId < 0) return 0;
    let a: CstArena = changetype<CstArena>(arenaPtr);
    let extracted: i32 = 0;

    with (scratchScope(self.scratch)) {
      let stackCap: i32 = a.nodeCount > 64 ? a.nodeCount : 64;
      let stack: ptr<i32> = self.scratch.allocI32(stackCap);
      let top: i32 = 0;
      stack[top] = rootId;
      top += 1;

      while (top > 0) {
        top -= 1;
        let nid: i32 = stack[top];
        if (nid < 0) continue;
        let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nid));
        if (n.kind == CST_ERROR) continue;

        for (let ri: i32 = 0; ri < self.ruleCount; ri += 1) {
          let r: HookRuleSpec = self.rulesPtr[ri];
          if (r.nodeKind != n.kind) continue;

          let nameNodeId: i32 = r.fieldId >= 0 ? cstChildByField(arenaPtr, nid, r.fieldId) : nid;
          let rulePtr: usize = 0;
          let ruleLen: i32 = 0;
          if (nameNodeId >= 0) {
            let nn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nameNodeId));
            if (nn.end > nn.start && nn.kind != CST_ERROR) {
              rulePtr = a.srcPtr + (nn.start as usize);
              ruleLen = nn.end - nn.start;
            }
          }
          let hnPtr: usize = (r.hookNameSym as i32) >= 0 ? stringInternerPtr(self.internerPtr, r.hookNameSym as i32) : 0;
          let hnLen: i32 = (r.hookNameSym as i32) >= 0 ? stringInternerLen(self.internerPtr, r.hookNameSym as i32) : 0;
          let tkPtr: usize = (r.targetKindSym as i32) >= 0 ? stringInternerPtr(self.internerPtr, r.targetKindSym as i32) : 0;
          let tkLen: i32 = (r.targetKindSym as i32) >= 0 ? stringInternerLen(self.internerPtr, r.targetKindSym as i32) : 0;

          let hid: HookEntryId = self.registerHook(
            r.kind,
            nid,
            n.kind,
            n.start,
            n.end,
            rulePtr,
            ruleLen,
            hnPtr,
            hnLen,
            tkPtr,
            tkLen,
            r.resolveQualified
          );
          if ((hid as i32) >= 0) extracted += 1;
        }

        // Push children in reverse sibling order so pre-order DFS visits firstChild first
        let childCount: i32 = 0;
        let ch: i32 = n.firstChild;
        while (ch >= 0) {
          childCount += 1;
          ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
        }
        if (childCount > 0 && top + childCount <= stackCap) {
          let writeIdx: i32 = top + childCount - 1;
          ch = n.firstChild;
          while (ch >= 0) {
            stack[writeIdx] = ch;
            writeIdx -= 1;
            ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
          }
          top += childCount;
        }
      }
    }
    return extracted;
  }

  fn count(self: ptr<HookExtractor>): i32 {
    return (self as usize) != 0 ? self.entryCount : 0;
  }

  fn countByKind(self: ptr<HookExtractor>, kind: HookKind): i32 {
    if ((self as usize) == 0) return 0;
    let c: i32 = 0;
    for (let i: i32 = 0; i < self.entryCount; i += 1) {
      if ((self.entriesPtr[i].kind as i32) == (kind as i32)) c += 1;
    }
    return c;
  }

  fn entryAt(self: ptr<HookExtractor>, id: HookEntryId): HookEntry {
    return self.entriesPtr[id as i32];
  }

  fn emitJson(self: ptr<HookExtractor>, outBuf: usize): i32 {
    if ((self as usize) == 0 || outBuf == 0) return 0;
    stdBufByte(outBuf, 123); // '{'
    stdBufByte(outBuf, 34);
    stdBufStr(outBuf, "count" as ptr<u8>);
    stdBufByte(outBuf, 34);
    stdBufByte(outBuf, 58); // ':'
    stdBufI32(outBuf, self.entryCount);
    stdBufByte(outBuf, 44); // ','
    stdBufByte(outBuf, 34);
    stdBufStr(outBuf, "hooks" as ptr<u8>);
    stdBufByte(outBuf, 34);
    stdBufStr(outBuf, ":[" as ptr<u8>);
    for (let i: i32 = 0; i < self.entryCount; i += 1) {
      if (i > 0) stdBufByte(outBuf, 44);
      let e: HookEntry = self.entriesPtr[i];
      stdBufByte(outBuf, 123);
      stdBufByte(outBuf, 34);
      stdBufStr(outBuf, "kind" as ptr<u8>);
      stdBufByte(outBuf, 34);
      stdBufByte(outBuf, 58);
      stdBufByte(outBuf, 34);
      stdBufStr(outBuf, hookKindNamePtr(e.kind));
      stdBufByte(outBuf, 34);
      stdBufByte(outBuf, 44);
      stdBufByte(outBuf, 34);
      stdBufStr(outBuf, "nodeId" as ptr<u8>);
      stdBufByte(outBuf, 34);
      stdBufByte(outBuf, 58);
      stdBufI32(outBuf, e.nodeId);
      stdBufByte(outBuf, 44);
      stdBufByte(outBuf, 34);
      stdBufStr(outBuf, "rule" as ptr<u8>);
      stdBufByte(outBuf, 34);
      stdBufByte(outBuf, 58);
      if ((e.ruleNameSym as i32) >= 0) {
        appendPoEscaped(
          outBuf,
          stringInternerPtr(self.internerPtr, e.ruleNameSym as i32),
          stringInternerLen(self.internerPtr, e.ruleNameSym as i32)
        );
      } else {
        stdBufByte(outBuf, 34);
        stdBufByte(outBuf, 34);
      }
      stdBufByte(outBuf, 44);
      stdBufByte(outBuf, 34);
      stdBufStr(outBuf, "hook" as ptr<u8>);
      stdBufByte(outBuf, 34);
      stdBufByte(outBuf, 58);
      if ((e.hookNameSym as i32) >= 0) {
        appendPoEscaped(
          outBuf,
          stringInternerPtr(self.internerPtr, e.hookNameSym as i32),
          stringInternerLen(self.internerPtr, e.hookNameSym as i32)
        );
      } else {
        stdBufByte(outBuf, 34);
        stdBufByte(outBuf, 34);
      }
      stdBufByte(outBuf, 125);
    }
    stdBufStr(outBuf, "]}" as ptr<u8>);
    return stdBufLen(outBuf);
  }
}
