// SPDX-License-Identifier: AGPL-3.0-or-later
// i18n Message Key & Semantic/Lifecycle Hook Extractors for 20 B relative-span `CstArena`.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
// Reuses `@modelscript/std` arena/bytes/ByteBuffer, `../parse/cst` (`fillAbsStarts`), and `./cst-indexer`.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { CST_ERROR, CstArena, CstNode, cstNodeKind } from "../parse/cst";
import { wbCstFindChildByField } from "./cst-indexer";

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

export class I18nRuleSpec {
  nodeKind: i32;
  fieldId: i32;
  contextMode: i32;
  pushesScope: bool;
  scopeFieldId: i32;
  stripQuotes: bool;
}

export class I18nEntry {
  id: i32;
  msgIdSym: i32;
  msgCtxtSym: i32;
  keySym: i32;
  locHead: i32;
  locTail: i32;
  locCount: i32;
  firstLine: i32;
}

export class HookRuleSpec {
  nodeKind: i32;
  fieldId: i32;
  kind: i32;
  hookNameSym: i32;
  targetKindSym: i32;
  resolveQualified: bool;
}

export class HookEntry {
  id: i32;
  kind: i32;
  nodeId: i32;
  nodeKind: i32;
  startOff: i32;
  endOff: i32;
  ruleNameSym: i32;
  hookNameSym: i32;
  targetSym: i32;
  resolveQualified: bool;
}

// Compact arena-backed FNV-1a open-addressing string interner shared by both extractors.
class WbStrInterner {
  ptrs: usize*;
  lens: i32*;
  hashes: u32*;
  count: i32;
  cap: i32;
  buckets: i32*;
  bucketCap: i32;

  static create(initCap: i32): WbStrInterner {
    let cap: i32 = initCap if initCap > 16 else 64;
    let bCap: i32 = 128;
    while (bCap < cap * 2) bCap = bCap * 2;
    let si: WbStrInterner = 0 as WbStrInterner;
    unsafe {
      si = alloc(sizeof(WbStrInterner) as usize) as WbStrInterner;
      si.ptrs = alloc((cap as usize) * (sizeof(usize) as usize)) as usize*;
      si.lens = alloc((cap as usize) * 4usize) as i32*;
      si.hashes = alloc((cap as usize) * 4usize) as u32*;
      si.count = 0;
      si.cap = cap;
      si.buckets = alloc((bCap as usize) * 4usize) as i32*;
      si.bucketCap = bCap;
      for (let i: i32 = 0; i < bCap; i += 1) si.buckets[i] = -1;
    }
    return si;
  }

  hashSlice(p: usize, len: i32): u32 {
    let h: u32 = 2166136261u32;
    unsafe {
      let b = p as u8*;
      for (let i: i32 = 0; i < len; i += 1) {
        h = (h ^ (b[i] as u32)) * 16777619u32;
      }
    }
    return h;
  }

  rehash(newBCap: i32): void {
    unsafe {
      let nb = alloc((newBCap as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < newBCap; i += 1) nb[i] = -1;
      let mask: i32 = newBCap - 1;
      for (let id: i32 = 0; id < this.count; id += 1) {
        let slot: i32 = (this.hashes[id] as i32) & mask;
        while (nb[slot] >= 0) slot = (slot + 1) & mask;
        nb[slot] = id;
      }
      this.buckets = nb;
      this.bucketCap = newBCap;
    }
  }

  intern(p: usize, len: i32): i32 {
    if (p == 0 || len < 0) return -1;
    let h: u32 = this.hashSlice(p, len);
    unsafe {
      if ((this.count + 1) * 2 > this.bucketCap) {
        this.rehash(this.bucketCap * 2);
      }
      let mask: i32 = this.bucketCap - 1;
      let slot: i32 = (h as i32) & mask;
      while (this.buckets[slot] >= 0) {
        let cand: i32 = this.buckets[slot];
        if (this.hashes[cand] == h && this.lens[cand] == len) {
          if (len == 0 || bytesSliceEqual(this.ptrs[cand], len as usize, p, len as usize)) {
            return cand;
          }
        }
        slot = (slot + 1) & mask;
      }
      if (this.count >= this.cap) {
        let nc: i32 = this.cap * 2;
        let np = alloc((nc as usize) * (sizeof(usize) as usize)) as usize*;
        let nl = alloc((nc as usize) * 4usize) as i32*;
        let nh = alloc((nc as usize) * 4usize) as u32*;
        for (let i: i32 = 0; i < this.count; i += 1) {
          np[i] = this.ptrs[i];
          nl[i] = this.lens[i];
          nh[i] = this.hashes[i];
        }
        this.ptrs = np;
        this.lens = nl;
        this.hashes = nh;
        this.cap = nc;
      }
      let dst: usize = alloc((len + 1) as usize);
      if (len > 0) copyBytes(dst, p, len as usize);
      store<u8>(dst + (len as usize), 0u8);
      let id: i32 = this.count;
      this.ptrs[id] = dst;
      this.lens[id] = len;
      this.hashes[id] = h;
      this.buckets[slot] = id;
      this.count = id + 1;
      return id;
    }
  }

  getPtr(id: i32): usize {
    if (id < 0 || id >= this.count) return 0;
    unsafe {
      return this.ptrs[id];
    }
  }

  getLen(id: i32): i32 {
    if (id < 0 || id >= this.count) return 0;
    unsafe {
      return this.lens[id];
    }
  }
}

function computeLine1Based(srcPtr: usize, srcLen: i32, byteOff: i32): i32 {
  if (srcPtr == 0 || byteOff <= 0) return 1;
  let limit: i32 = byteOff if byteOff < srcLen else srcLen;
  let line: i32 = 1;
  unsafe {
    let p = srcPtr as u8*;
    for (let i: i32 = 0; i < limit; i += 1) {
      if ((p[i] as i32) == 10) line += 1;
    }
  }
  return line;
}

function appendPoEscaped(outBuf: ByteBuffer, p: usize, len: i32): void {
  outBuf.writeByte(34);
  if (p != 0 && len > 0) {
    unsafe {
      let bytes = p as u8*;
      for (let i: i32 = 0; i < len; i += 1) {
        let c: i32 = bytes[i] as i32;
        if (c == 34 || c == 92) {
          outBuf.writeByte(92);
          outBuf.writeByte(c);
        } else if (c == 10) {
          outBuf.writeByte(92);
          outBuf.writeByte(110);
        } else if (c == 13) {
          outBuf.writeByte(92);
          outBuf.writeByte(114);
        } else if (c == 9) {
          outBuf.writeByte(92);
          outBuf.writeByte(116);
        } else {
          outBuf.writeByte(c);
        }
      }
    }
  }
  outBuf.writeByte(34);
}

function hookKindNamePtr(kind: i32): u8* {
  unsafe {
    if (kind == (HookKind.Indexer as i32)) return "indexer" as u8*;
    if (kind == (HookKind.Query as i32)) return "query" as u8*;
    if (kind == (HookKind.Lint as i32)) return "lint" as u8*;
    if (kind == (HookKind.Ref as i32)) return "ref" as u8*;
    if (kind == (HookKind.I18n as i32)) return "i18n" as u8*;
    if (kind == (HookKind.Graphics as i32)) return "graphics" as u8*;
    if (kind == (HookKind.Visual as i32)) return "visual" as u8*;
    return "lifecycle" as u8*;
  }
}

export class I18nExtractor {
  interner: WbStrInterner;
  entriesPtr: usize;
  entryCount: i32;
  entryCap: i32;
  locSymIds: i32*;
  locNexts: i32*;
  locCount: i32;
  locCap: i32;
  rulesPtr: usize;
  ruleCount: i32;
  ruleCap: i32;
  scopeStackPtr: i32*;
  scopeDepth: i32;
  scopeCap: i32;

  static create(initCap: i32): I18nExtractor {
    let eCap: i32 = initCap if initCap > 16 else 64;
    let lCap: i32 = eCap * 2;
    let rCap: i32 = 32;
    let sCap: i32 = 32;
    let ext: I18nExtractor = 0 as I18nExtractor;
    unsafe {
      ext = alloc(sizeof(I18nExtractor) as usize) as I18nExtractor;
      ext.interner = WbStrInterner.create(eCap * 4);
      ext.entriesPtr = alloc((eCap as usize) * (sizeof(I18nEntry) as usize));
      ext.entryCount = 0;
      ext.entryCap = eCap;
      ext.locSymIds = alloc((lCap as usize) * 4usize) as i32*;
      ext.locNexts = alloc((lCap as usize) * 4usize) as i32*;
      ext.locCount = 0;
      ext.locCap = lCap;
      ext.rulesPtr = alloc((rCap as usize) * (sizeof(I18nRuleSpec) as usize));
      ext.ruleCount = 0;
      ext.ruleCap = rCap;
      ext.scopeStackPtr = alloc((sCap as usize) * 4usize) as i32*;
      ext.scopeDepth = 0;
      ext.scopeCap = sCap;
    }
    return ext;
  }

  addRule(
    nodeKind: i32,
    fieldId: i32,
    contextMode: i32,
    pushesScope: bool,
    scopeFieldId: i32,
    stripQuotes: bool
  ): bool {
    if ((this as usize) == 0) return false;
    let sz = sizeof(I18nRuleSpec) as usize;
    unsafe {
      if (this.ruleCount >= this.ruleCap) {
        let nc: i32 = this.ruleCap * 2;
        let nr: usize = alloc((nc as usize) * sz);
        for (let i: i32 = 0; i < this.ruleCount; i += 1) {
          let dst = (nr + (i as usize) * sz) as I18nRuleSpec;
          let src = (this.rulesPtr + (i as usize) * sz) as I18nRuleSpec;
          dst.nodeKind = src.nodeKind;
          dst.fieldId = src.fieldId;
          dst.contextMode = src.contextMode;
          dst.pushesScope = src.pushesScope;
          dst.scopeFieldId = src.scopeFieldId;
          dst.stripQuotes = src.stripQuotes;
        }
        this.rulesPtr = nr;
        this.ruleCap = nc;
      }
      let idx: i32 = this.ruleCount;
      let r = (this.rulesPtr + (idx as usize) * sz) as I18nRuleSpec;
      r.nodeKind = nodeKind;
      r.fieldId = fieldId;
      r.contextMode = contextMode;
      r.pushesScope = pushesScope;
      r.scopeFieldId = scopeFieldId;
      r.stripQuotes = stripQuotes;
      this.ruleCount = idx + 1;
    }
    return true;
  }

  findEntryByKey(keySym: i32): i32 {
    let sz = sizeof(I18nEntry) as usize;
    unsafe {
      for (let i: i32 = 0; i < this.entryCount; i += 1) {
        let e = (this.entriesPtr + (i as usize) * sz) as I18nEntry;
        if (e.keySym == keySym) return i;
      }
    }
    return -1;
  }

  appendLoc(entryIdx: i32, locSym: i32): void {
    let sz = sizeof(I18nEntry) as usize;
    unsafe {
      let e = (this.entriesPtr + (entryIdx as usize) * sz) as I18nEntry;
      let cur: i32 = e.locHead;
      while (cur >= 0) {
        if (this.locSymIds[cur] == locSym) return;
        cur = this.locNexts[cur];
      }
      if (this.locCount >= this.locCap) {
        let nc: i32 = this.locCap * 2;
        let ns = alloc((nc as usize) * 4usize) as i32*;
        let nn = alloc((nc as usize) * 4usize) as i32*;
        for (let i: i32 = 0; i < this.locCount; i += 1) {
          ns[i] = this.locSymIds[i];
          nn[i] = this.locNexts[i];
        }
        this.locSymIds = ns;
        this.locNexts = nn;
        this.locCap = nc;
      }
      let locIdx: i32 = this.locCount;
      this.locSymIds[locIdx] = locSym;
      this.locNexts[locIdx] = -1;
      this.locCount = locIdx + 1;

      if (e.locHead < 0) {
        e.locHead = locIdx;
        e.locTail = locIdx;
      } else {
        this.locNexts[e.locTail] = locIdx;
        e.locTail = locIdx;
      }
      e.locCount = e.locCount + 1;
    }
  }

  @alloc(ManualScratch)
  addEntry(
    msgPtr: usize,
    msgLen: i32,
    ctxtPtr: usize,
    ctxtLen: i32,
    srcFilePtr: usize,
    srcFileLen: i32,
    line: i32,
    stripQuotes: bool
  ): i32 {
    if ((this as usize) == 0 || msgPtr == 0 || msgLen <= 0) return -1;
    let mPtr: usize = msgPtr;
    let mLen: i32 = msgLen;
    if (stripQuotes && mLen >= 2) {
      unsafe {
        let first: i32 = load<u8>(mPtr) as i32;
        let last: i32 = load<u8>(mPtr + ((mLen - 1) as usize)) as i32;
        if ((first == 34 && last == 34) || (first == 39 && last == 39)) {
          mPtr = mPtr + 1;
          mLen = mLen - 2;
        }
      }
    }
    if (mLen <= 0) return -1;

    let msgSym: i32 = this.interner.intern(mPtr, mLen);
    let cLen: i32 = ctxtLen if ctxtPtr != 0 && ctxtLen > 0 else 0;
    let ctxtSym: i32 = this.interner.intern(ctxtPtr, cLen) if cLen > 0 else -1;

    let keySym: i32 = -1;
    let scMk: usize = scratchMark();
    unsafe {
      let keyLen: i32 = cLen + 1 + mLen;
      let keyMem = scratchAlloc((keyLen + 1) as usize) as u8*;
      for (let i: i32 = 0; i < cLen; i += 1) {
        keyMem[i] = load<u8>(ctxtPtr + (i as usize));
      }
      keyMem[cLen] = 4u8; // '\x04' gettext context separator
      for (let i: i32 = 0; i < mLen; i += 1) {
        keyMem[cLen + 1 + i] = load<u8>(mPtr + (i as usize));
      }
      keySym = this.interner.intern(keyMem as usize, keyLen);
    }
    scratchReset(scMk);

    let sz = sizeof(I18nEntry) as usize;
    let idx: i32 = this.findEntryByKey(keySym);
    if (idx < 0) {
      unsafe {
        if (this.entryCount >= this.entryCap) {
          let nc: i32 = this.entryCap * 2;
          let ne: usize = alloc((nc as usize) * sz);
          for (let i: i32 = 0; i < this.entryCount; i += 1) {
            let dst = (ne + (i as usize) * sz) as I18nEntry;
            let src = (this.entriesPtr + (i as usize) * sz) as I18nEntry;
            dst.id = src.id;
            dst.msgIdSym = src.msgIdSym;
            dst.msgCtxtSym = src.msgCtxtSym;
            dst.keySym = src.keySym;
            dst.locHead = src.locHead;
            dst.locTail = src.locTail;
            dst.locCount = src.locCount;
            dst.firstLine = src.firstLine;
          }
          this.entriesPtr = ne;
          this.entryCap = nc;
        }
        idx = this.entryCount;
        let e = (this.entriesPtr + (idx as usize) * sz) as I18nEntry;
        e.id = idx;
        e.msgIdSym = msgSym;
        e.msgCtxtSym = ctxtSym;
        e.keySym = keySym;
        e.locHead = -1;
        e.locTail = -1;
        e.locCount = 0;
        e.firstLine = line if line > 0 else 1;
        this.entryCount = idx + 1;
      }
    }

    if (srcFilePtr != 0 && srcFileLen > 0 && line > 0) {
      let scMk2: usize = scratchMark();
      let locSym: i32 = -1;
      unsafe {
        let locMem = scratchAlloc((srcFileLen + 20) as usize) as u8*;
        for (let i: i32 = 0; i < srcFileLen; i += 1) {
          locMem[i] = load<u8>(srcFilePtr + (i as usize));
        }
        locMem[srcFileLen] = 58u8; // ':'
        let pos: i32 = srcFileLen + 1;
        let v: i32 = line;
        let rev = scratchAlloc(16) as u8*;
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
        locSym = this.interner.intern(locMem as usize, pos);
      }
      scratchReset(scMk2);
      if (locSym >= 0) this.appendLoc(idx, locSym);
    }

    return idx;
  }

  pushScope(p: usize, len: i32, stripQuotes: bool): bool {
    if (p == 0 || len <= 0) return false;
    let sp: usize = p;
    let l: i32 = len;
    if (stripQuotes && l >= 2) {
      unsafe {
        let first: i32 = load<u8>(sp) as i32;
        let last: i32 = load<u8>(sp + ((l - 1) as usize)) as i32;
        if ((first == 34 && last == 34) || (first == 39 && last == 39)) {
          sp = sp + 1;
          l = l - 2;
        }
      }
    }
    if (l <= 0) return false;
    unsafe {
      if (this.scopeDepth >= this.scopeCap) {
        let nc: i32 = this.scopeCap * 2;
        let ns = alloc((nc as usize) * 4usize) as i32*;
        for (let i: i32 = 0; i < this.scopeDepth; i += 1) ns[i] = this.scopeStackPtr[i];
        this.scopeStackPtr = ns;
        this.scopeCap = nc;
      }
      let sym: i32 = this.interner.intern(sp, l);
      this.scopeStackPtr[this.scopeDepth] = sym;
      this.scopeDepth = this.scopeDepth + 1;
    }
    return true;
  }

  popScope(): void {
    if (this.scopeDepth > 0) this.scopeDepth = this.scopeDepth - 1;
  }

  buildScopeContext(outMem: u8*, maxBytes: i32): i32 {
    let pos: i32 = 0;
    unsafe {
      for (let i: i32 = 0; i < this.scopeDepth; i += 1) {
        if (i > 0 && pos < maxBytes) {
          outMem[pos] = 46u8; // '.'
          pos += 1;
        }
        let sym: i32 = this.scopeStackPtr[i];
        let sp: usize = this.interner.getPtr(sym);
        let sl: i32 = this.interner.getLen(sym);
        for (let k: i32 = 0; k < sl && pos < maxBytes; k += 1) {
          outMem[pos] = load<u8>(sp + (k as usize));
          pos += 1;
        }
      }
    }
    return pos;
  }

  @alloc(ManualScratch)
  walkNode(
    arena: CstArena,
    absStarts: i32*,
    nodeId: i32,
    srcFilePtr: usize,
    srcFileLen: i32,
    depth: i32
  ): i32 {
    if (nodeId < 0 || nodeId >= arena.nodeCount || depth > 128) return 0;
    let nKind: i32 = 0;
    let nAbsStart: i32 = -1;
    let nByteLen: i32 = 0;
    let firstChild: i32 = -1;
    unsafe {
      let n = arena.nodePtr(nodeId) as CstNode;
      nKind = cstNodeKind(n);
      nAbsStart = absStarts[nodeId];
      nByteLen = n.byteLen;
      firstChild = n.firstChild;
    }
    if (nKind == CST_ERROR) return 0;

    let added: i32 = 0;
    let pushedScopes: i32 = 0;
    let rSz = sizeof(I18nRuleSpec) as usize;

    // 1. Push any scope names declared on matching rules
    unsafe {
      for (let ri: i32 = 0; ri < this.ruleCount; ri += 1) {
        let r = (this.rulesPtr + (ri as usize) * rSz) as I18nRuleSpec;
        if (r.nodeKind != nKind || !r.pushesScope) continue;
        let scNodeId: i32 = wbCstFindChildByField(arena, nodeId, r.scopeFieldId) if r.scopeFieldId >= 0 else nodeId;
        if (scNodeId >= 0 && scNodeId < arena.nodeCount) {
          let sn = arena.nodePtr(scNodeId) as CstNode;
          let snStart: i32 = absStarts[scNodeId];
          if (snStart >= 0 && sn.byteLen > 0 && cstNodeKind(sn) != CST_ERROR) {
            if (this.pushScope(arena.srcPtr + (snStart as usize), sn.byteLen, r.stripQuotes)) {
              pushedScopes += 1;
            }
          }
        }
      }
    }

    // 2. Extract i18n text entries for matching rules
    let line: i32 = computeLine1Based(arena.srcPtr, arena.srcLen, nAbsStart if nAbsStart >= 0 else 0);
    unsafe {
      for (let ri: i32 = 0; ri < this.ruleCount; ri += 1) {
        let r = (this.rulesPtr + (ri as usize) * rSz) as I18nRuleSpec;
        if (r.nodeKind != nKind || r.fieldId < -1) continue;
        let txtNodeId: i32 = wbCstFindChildByField(arena, nodeId, r.fieldId) if r.fieldId >= 0 else nodeId;
        if (txtNodeId < 0 || txtNodeId >= arena.nodeCount) continue;
        let tn = arena.nodePtr(txtNodeId) as CstNode;
        let tnStart: i32 = absStarts[txtNodeId];
        if (tnStart < 0 || tn.byteLen <= 0 || cstNodeKind(tn) == CST_ERROR) continue;

        let txtPtr: usize = arena.srcPtr + (tnStart as usize);
        let txtLen: i32 = tn.byteLen;

        let scMk: usize = scratchMark();
        let ctxtBuf = scratchAlloc(2048) as u8*;
        let ctxtLen: i32 = this.buildScopeContext(ctxtBuf, 2000);
        if (r.contextMode == (I18nContextMode.Self as i32)) {
          if (ctxtLen > 0 && ctxtLen < 2000) {
            ctxtBuf[ctxtLen] = 46u8;
            ctxtLen += 1;
          }
          for (let k: i32 = 0; k < txtLen && ctxtLen < 2040; k += 1) {
            ctxtBuf[ctxtLen] = load<u8>(txtPtr + (k as usize));
            ctxtLen += 1;
          }
        }
        let eid: i32 = this.addEntry(
          txtPtr,
          txtLen,
          ctxtBuf as usize,
          ctxtLen,
          srcFilePtr,
          srcFileLen,
          line,
          r.stripQuotes
        );
        scratchReset(scMk);
        if (eid >= 0) added += 1;
      }
    }

    // 3. Recurse over healthy children
    let ch: i32 = firstChild;
    while (ch >= 0 && ch < arena.nodeCount) {
      added += this.walkNode(arena, absStarts, ch, srcFilePtr, srcFileLen, depth + 1);
      unsafe {
        ch = (arena.nodePtr(ch) as CstNode).nextSibling;
      }
    }

    // 4. Pop pushed scopes
    for (let p: i32 = 0; p < pushedScopes; p += 1) {
      this.popScope();
    }
    return added;
  }

  @alloc(ManualScratch)
  extractFromCst(
    arena: CstArena,
    rootId: i32,
    srcFilePtr: usize,
    srcFileLen: i32
  ): i32 {
    if ((this as usize) == 0 || (arena as usize) == 0 || rootId < 0 || rootId >= arena.nodeCount) return 0;
    let scMk: usize = scratchMark();
    let absStarts: i32* = 0 as i32*;
    unsafe {
      absStarts = scratchAlloc((arena.nodeCount as usize) * 4usize) as i32*;
    }
    arena.fillAbsStarts(rootId, absStarts);
    let added: i32 = this.walkNode(arena, absStarts, rootId, srcFilePtr, srcFileLen, 0);
    scratchReset(scMk);
    return added;
  }

  count(): i32 {
    return this.entryCount if (this as usize) != 0 else 0;
  }

  entryAt(id: i32): I18nEntry {
    unsafe {
      return (this.entriesPtr + (id as usize) * (sizeof(I18nEntry) as usize)) as I18nEntry;
    }
  }

  msgIdPtr(id: i32): usize {
    return this.interner.getPtr(this.entryAt(id).msgIdSym);
  }

  msgIdLen(id: i32): i32 {
    return this.interner.getLen(this.entryAt(id).msgIdSym);
  }

  msgCtxtPtr(id: i32): usize {
    let sym: i32 = this.entryAt(id).msgCtxtSym;
    return this.interner.getPtr(sym) if sym >= 0 else 0;
  }

  msgCtxtLen(id: i32): i32 {
    let sym: i32 = this.entryAt(id).msgCtxtSym;
    return this.interner.getLen(sym) if sym >= 0 else 0;
  }

  generatePot(outBuf: ByteBuffer): i32 {
    if ((this as usize) == 0 || (outBuf as usize) == 0) return 0;
    unsafe {
      outBuf.writeString("msgid \"\"\nmsgstr \"\"\n\"Content-Type: text/plain; charset=UTF-8\\n\"\n\"Content-Transfer-Encoding: 8bit\\n\"\n\"Project-Id-Version: \\n\"\n\n" as u8*);
    }

    let sz = sizeof(I18nEntry) as usize;
    unsafe {
      for (let i: i32 = 0; i < this.entryCount; i += 1) {
        let e = (this.entriesPtr + (i as usize) * sz) as I18nEntry;
        let curLoc: i32 = e.locHead;
        while (curLoc >= 0) {
          let lSym: i32 = this.locSymIds[curLoc];
          outBuf.writeString("#: " as u8*);
          outBuf.writeBytes(this.interner.getPtr(lSym) as u8*, this.interner.getLen(lSym) as isize);
          outBuf.writeByte(10);
          curLoc = this.locNexts[curLoc];
        }
        if (e.msgCtxtSym >= 0) {
          let cp: usize = this.interner.getPtr(e.msgCtxtSym);
          let cl: i32 = this.interner.getLen(e.msgCtxtSym);
          if (cl > 0) {
            outBuf.writeString("msgctxt " as u8*);
            appendPoEscaped(outBuf, cp, cl);
            outBuf.writeByte(10);
          }
        }
        outBuf.writeString("msgid " as u8*);
        appendPoEscaped(outBuf, this.interner.getPtr(e.msgIdSym), this.interner.getLen(e.msgIdSym));
        outBuf.writeByte(10);
        outBuf.writeString("msgstr \"\"\n\n" as u8*);
      }
    }
    return outBuf.len as i32;
  }
}

export class HookExtractor {
  interner: WbStrInterner;
  entriesPtr: usize;
  entryCount: i32;
  entryCap: i32;
  rulesPtr: usize;
  ruleCount: i32;
  ruleCap: i32;

  static create(initCap: i32): HookExtractor {
    let eCap: i32 = initCap if initCap > 16 else 64;
    let rCap: i32 = 32;
    let hx: HookExtractor = 0 as HookExtractor;
    unsafe {
      hx = alloc(sizeof(HookExtractor) as usize) as HookExtractor;
      hx.interner = WbStrInterner.create(eCap * 4);
      hx.entriesPtr = alloc((eCap as usize) * (sizeof(HookEntry) as usize));
      hx.entryCount = 0;
      hx.entryCap = eCap;
      hx.rulesPtr = alloc((rCap as usize) * (sizeof(HookRuleSpec) as usize));
      hx.ruleCount = 0;
      hx.ruleCap = rCap;
    }
    return hx;
  }

  addRule(
    nodeKind: i32,
    fieldId: i32,
    kind: i32,
    hookNamePtr: usize,
    hookNameLen: i32,
    targetKindPtr: usize,
    targetKindLen: i32,
    resolveQualified: bool
  ): bool {
    if ((this as usize) == 0) return false;
    let sz = sizeof(HookRuleSpec) as usize;
    unsafe {
      if (this.ruleCount >= this.ruleCap) {
        let nc: i32 = this.ruleCap * 2;
        let nr: usize = alloc((nc as usize) * sz);
        for (let i: i32 = 0; i < this.ruleCount; i += 1) {
          let dst = (nr + (i as usize) * sz) as HookRuleSpec;
          let src = (this.rulesPtr + (i as usize) * sz) as HookRuleSpec;
          dst.nodeKind = src.nodeKind;
          dst.fieldId = src.fieldId;
          dst.kind = src.kind;
          dst.hookNameSym = src.hookNameSym;
          dst.targetKindSym = src.targetKindSym;
          dst.resolveQualified = src.resolveQualified;
        }
        this.rulesPtr = nr;
        this.ruleCap = nc;
      }
      let hnSym: i32 = this.interner.intern(hookNamePtr, hookNameLen) if hookNamePtr != 0 && hookNameLen > 0 else -1;
      let tkSym: i32 = this.interner.intern(targetKindPtr, targetKindLen) if targetKindPtr != 0 && targetKindLen > 0 else -1;
      let idx: i32 = this.ruleCount;
      let r = (this.rulesPtr + (idx as usize) * sz) as HookRuleSpec;
      r.nodeKind = nodeKind;
      r.fieldId = fieldId;
      r.kind = kind;
      r.hookNameSym = hnSym;
      r.targetKindSym = tkSym;
      r.resolveQualified = resolveQualified;
      this.ruleCount = idx + 1;
    }
    return true;
  }

  registerHook(
    kind: i32,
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
  ): i32 {
    if ((this as usize) == 0) return -1;
    let sz = sizeof(HookEntry) as usize;
    let idx: i32 = this.entryCount;
    unsafe {
      if (this.entryCount >= this.entryCap) {
        let nc: i32 = this.entryCap * 2;
        let ne: usize = alloc((nc as usize) * sz);
        for (let i: i32 = 0; i < this.entryCount; i += 1) {
          let dst = (ne + (i as usize) * sz) as HookEntry;
          let src = (this.entriesPtr + (i as usize) * sz) as HookEntry;
          dst.id = src.id;
          dst.kind = src.kind;
          dst.nodeId = src.nodeId;
          dst.nodeKind = src.nodeKind;
          dst.startOff = src.startOff;
          dst.endOff = src.endOff;
          dst.ruleNameSym = src.ruleNameSym;
          dst.hookNameSym = src.hookNameSym;
          dst.targetSym = src.targetSym;
          dst.resolveQualified = src.resolveQualified;
        }
        this.entriesPtr = ne;
        this.entryCap = nc;
      }
      let rSym: i32 = this.interner.intern(ruleNamePtr, ruleNameLen) if ruleNamePtr != 0 && ruleNameLen > 0 else -1;
      let hSym: i32 = this.interner.intern(hookNamePtr, hookNameLen) if hookNamePtr != 0 && hookNameLen > 0 else -1;
      let tSym: i32 = this.interner.intern(targetPtr, targetLen) if targetPtr != 0 && targetLen > 0 else -1;
      let e = (this.entriesPtr + (idx as usize) * sz) as HookEntry;
      e.id = idx;
      e.kind = kind;
      e.nodeId = nodeId;
      e.nodeKind = nodeKind;
      e.startOff = startOff;
      e.endOff = endOff;
      e.ruleNameSym = rSym;
      e.hookNameSym = hSym;
      e.targetSym = tSym;
      e.resolveQualified = resolveQualified;
      this.entryCount = idx + 1;
    }
    return idx;
  }

  @alloc(ManualScratch)
  extractFromCst(arena: CstArena, rootId: i32): i32 {
    if ((this as usize) == 0 || (arena as usize) == 0 || rootId < 0 || rootId >= arena.nodeCount) return 0;
    let extracted: i32 = 0;
    let rSz = sizeof(HookRuleSpec) as usize;
    let scMk: usize = scratchMark();
    unsafe {
      let absStarts = scratchAlloc((arena.nodeCount as usize) * 4usize) as i32*;
      arena.fillAbsStarts(rootId, absStarts);

      let stackCap: i32 = arena.nodeCount if arena.nodeCount > 64 else 64;
      let stack = scratchAlloc((stackCap as usize) * 4usize) as i32*;
      let top: i32 = 0;
      stack[top] = rootId;
      top += 1;

      while (top > 0) {
        top -= 1;
        let nid: i32 = stack[top];
        if (nid < 0 || nid >= arena.nodeCount) continue;
        let n = arena.nodePtr(nid) as CstNode;
        let nKind: i32 = cstNodeKind(n);
        if (nKind == CST_ERROR) continue;
        let nStart: i32 = absStarts[nid];
        let nEnd: i32 = (nStart + n.byteLen) if (nStart >= 0 && n.byteLen >= 0) else -1;

        for (let ri: i32 = 0; ri < this.ruleCount; ri += 1) {
          let r = (this.rulesPtr + (ri as usize) * rSz) as HookRuleSpec;
          if (r.nodeKind != nKind) continue;

          let nameNodeId: i32 = wbCstFindChildByField(arena, nid, r.fieldId) if r.fieldId >= 0 else nid;
          let rulePtr: usize = 0;
          let ruleLen: i32 = 0;
          if (nameNodeId >= 0 && nameNodeId < arena.nodeCount) {
            let nn = arena.nodePtr(nameNodeId) as CstNode;
            let nnStart: i32 = absStarts[nameNodeId];
            if (nnStart >= 0 && nn.byteLen > 0 && cstNodeKind(nn) != CST_ERROR) {
              rulePtr = arena.srcPtr + (nnStart as usize);
              ruleLen = nn.byteLen;
            }
          }
          let hnPtr: usize = this.interner.getPtr(r.hookNameSym) if r.hookNameSym >= 0 else 0;
          let hnLen: i32 = this.interner.getLen(r.hookNameSym) if r.hookNameSym >= 0 else 0;
          let tkPtr: usize = this.interner.getPtr(r.targetKindSym) if r.targetKindSym >= 0 else 0;
          let tkLen: i32 = this.interner.getLen(r.targetKindSym) if r.targetKindSym >= 0 else 0;

          let hid: i32 = this.registerHook(
            r.kind,
            nid,
            nKind,
            nStart,
            nEnd,
            rulePtr,
            ruleLen,
            hnPtr,
            hnLen,
            tkPtr,
            tkLen,
            r.resolveQualified
          );
          if (hid >= 0) extracted += 1;
        }

        // Push children in reverse sibling order so pre-order DFS visits firstChild first
        let childCount: i32 = 0;
        let ch: i32 = n.firstChild;
        while (ch >= 0 && ch < arena.nodeCount) {
          childCount += 1;
          ch = (arena.nodePtr(ch) as CstNode).nextSibling;
        }
        if (childCount > 0 && top + childCount <= stackCap) {
          let writeIdx: i32 = top + childCount - 1;
          ch = n.firstChild;
          while (ch >= 0 && ch < arena.nodeCount) {
            stack[writeIdx] = ch;
            writeIdx -= 1;
            ch = (arena.nodePtr(ch) as CstNode).nextSibling;
          }
          top += childCount;
        }
      }
    }
    scratchReset(scMk);
    return extracted;
  }

  count(): i32 {
    return this.entryCount if (this as usize) != 0 else 0;
  }

  countByKind(kind: i32): i32 {
    if ((this as usize) == 0) return 0;
    let c: i32 = 0;
    let sz = sizeof(HookEntry) as usize;
    unsafe {
      for (let i: i32 = 0; i < this.entryCount; i += 1) {
        let e = (this.entriesPtr + (i as usize) * sz) as HookEntry;
        if (e.kind == kind) c += 1;
      }
    }
    return c;
  }

  entryAt(id: i32): HookEntry {
    unsafe {
      return (this.entriesPtr + (id as usize) * (sizeof(HookEntry) as usize)) as HookEntry;
    }
  }

  emitJson(outBuf: ByteBuffer): i32 {
    if ((this as usize) == 0 || (outBuf as usize) == 0) return 0;
    unsafe {
      outBuf.writeString("{\"count\":" as u8*);
      outBuf.writeDecimalI32(this.entryCount);
      outBuf.writeString(",\"hooks\":[" as u8*);
    }
    let sz = sizeof(HookEntry) as usize;
    unsafe {
      for (let i: i32 = 0; i < this.entryCount; i += 1) {
        if (i > 0) outBuf.writeByte(44);
        let e = (this.entriesPtr + (i as usize) * sz) as HookEntry;
        outBuf.writeString("{\"kind\":\"" as u8*);
        outBuf.writeString(hookKindNamePtr(e.kind));
        outBuf.writeString("\",\"nodeId\":" as u8*);
        outBuf.writeDecimalI32(e.nodeId);
        outBuf.writeString(",\"rule\":" as u8*);
        if (e.ruleNameSym >= 0) {
          appendPoEscaped(outBuf, this.interner.getPtr(e.ruleNameSym), this.interner.getLen(e.ruleNameSym));
        } else {
          outBuf.writeString("\"\"" as u8*);
        }
        outBuf.writeString(",\"hook\":" as u8*);
        if (e.hookNameSym >= 0) {
          appendPoEscaped(outBuf, this.interner.getPtr(e.hookNameSym), this.interner.getLen(e.hookNameSym));
        } else {
          outBuf.writeString("\"\"" as u8*);
        }
        outBuf.writeByte(125);
      }
    }
    outBuf.writeString("]}" as u8*);
    return outBuf.len as i32;
  }
}
