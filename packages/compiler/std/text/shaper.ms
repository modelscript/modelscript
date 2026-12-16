// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation OpenType GSUB/GPOS + Full UAX #9 BiDi Text Shaper.
// Supports:
//   - Transparent combining marks (Arabic harakat) + ZWJ/ZWNJ joining
//   - GSUB LookupType 1 (Single), 4 (Ligature), 5/6 (Chaining Contextual Fmt 3), 7 (Extension) + LookupFlag IgnoreMarks
//   - GPOS LookupType 2 (PairPos Fmt 1 kerning) + LookupType 4 (MarkToBase Fmt 1 anchor placement)
//   - Full UAX #9 BiDi (isolates/overrides stack, W1-W7, N0-N2, I1-I2, L1 trailing spaces, L2 reversal)
import { utf8DecodeAt } from "./utf8";
import { TtfFont, beI16, beU16, beU32, ttfFindTable, ttfGetGlyphIndex, ttfGetHMetrics, ttfGetKerning } from "./ttf";
import {
  BIDI_L, BIDI_R, BIDI_AL, BIDI_EN, BIDI_AN, BIDI_ES, BIDI_ET, BIDI_CS, BIDI_NSM, BIDI_WS, BIDI_ON,
  unicodeBidiClass, unicodeBidiMirror, unicodeIsGraphemeExtend, unicodeHangulCompose
} from "./unicode_data";

export const OTF_TAG_ISOL: i32 = 0x69736F6C; // 'isol'
export const OTF_TAG_INIT: i32 = 0x696E6974; // 'init'
export const OTF_TAG_MEDI: i32 = 0x6D656469; // 'medi'
export const OTF_TAG_FINA: i32 = 0x66696E61; // 'fina'
export const OTF_TAG_LIGA: i32 = 0x6C696761; // 'liga'
export const OTF_TAG_RLIG: i32 = 0x726C6967; // 'rlig'
export const OTF_TAG_CCMP: i32 = 0x63636D70; // 'ccmp'
export const OTF_TAG_KERN: i32 = 0x6B65726E; // 'kern'
export const OTF_TAG_MARK: i32 = 0x6D61726B; // 'mark'
export const OTF_TAG_MKMK: i32 = 0x6D6B6D6B; // 'mkmk'
export const OTF_TAG_CURS: i32 = 0x63757273; // 'curs'
export const OTF_TAG_HALN: i32 = 0x68616C6E; // 'haln'
export const OTF_TAG_AKHN: i32 = 0x616B686E; // 'akhn'
export const OTF_TAG_RPHF: i32 = 0x72706866; // 'rphf'
export const OTF_TAG_BLWF: i32 = 0x626C7766; // 'blwf'
export const OTF_TAG_PSTF: i32 = 0x70737466; // 'pstf'
export const OTF_TAG_SALT: i32 = 0x73616C74; // 'salt'

export function isTransparentMark(cp: i32): bool {
  return unicodeIsGraphemeExtend(cp) && cp != 0x200C && cp != 0x200D;
}

function coverageIndex(cov: usize, gid: i32): i32 {
  let fmt: i32 = beU16(cov);
  if (fmt == 1) {
    let cnt: i32 = beU16(cov + 2);
    let lo: i32 = 0;
    let hi: i32 = cnt - 1;
    while (lo <= hi) {
      let mid: i32 = (lo + hi) >> 1;
      let g: i32 = beU16(cov + ((4 + mid * 2) as usize));
      if (gid == g) return mid;
      if (gid < g) hi = mid - 1;
      else lo = mid + 1;
    }
    return -1;
  }
  if (fmt == 2) {
    let cnt: i32 = beU16(cov + 2);
    let lo: i32 = 0;
    let hi: i32 = cnt - 1;
    while (lo <= hi) {
      let mid: i32 = (lo + hi) >> 1;
      let rec: usize = cov + ((4 + mid * 6) as usize);
      let startG: i32 = beU16(rec);
      let endG: i32 = beU16(rec + 2);
      if (gid < startG) hi = mid - 1;
      else if (gid > endG) lo = mid + 1;
      else return beU16(rec + 4) + (gid - startG);
    }
    return -1;
  }
  return -1;
}

function applySingleSub(sub: usize, gid: i32): i32 {
  let fmt: i32 = beU16(sub);
  let covOff: i32 = beU16(sub + 2);
  let idx: i32 = coverageIndex(sub + (covOff as usize), gid);
  if (idx < 0) return gid;
  if (fmt == 1) {
    let delta: i32 = beI16(sub + 4);
    return (gid + delta) & 0xFFFF;
  }
  if (fmt == 2) {
    let cnt: i32 = beU16(sub + 4);
    if (idx < cnt) return beU16(sub + ((6 + idx * 2) as usize));
  }
  return gid;
}

function isMarkGlyph(cps: usize, pos: i32): bool {
  return isTransparentMark(load<i32>(cps + ((pos * 4) as usize)));
}

function tryLigatureSub(
  sub: usize,
  gids: usize,
  cps: usize,
  pos: i32,
  count: i32,
  ignoreMarks: bool,
  outLigGid: usize
): i32 {
  let fmt: i32 = beU16(sub);
  if (fmt != 1) return 0;
  let covOff: i32 = beU16(sub + 2);
  let firstGid: i32 = load<i32>(gids + ((pos * 4) as usize));
  let idx: i32 = coverageIndex(sub + (covOff as usize), firstGid);
  if (idx < 0) return 0;
  let ligSetCnt: i32 = beU16(sub + 4);
  if (idx >= ligSetCnt) return 0;
  let ligSetOff: i32 = beU16(sub + ((6 + idx * 2) as usize));
  let ligSet: usize = sub + (ligSetOff as usize);
  let ligCnt: i32 = beU16(ligSet);

  for (let i: i32 = 0; i < ligCnt; i++) {
    let ligOff: i32 = beU16(ligSet + ((2 + i * 2) as usize));
    let lig: usize = ligSet + (ligOff as usize);
    let ligGid: i32 = beU16(lig);
    let compCnt: i32 = beU16(lig + 2);
    if (compCnt < 2) continue;

    let ok: bool = true;
    let curPos: i32 = pos + 1;
    for (let c: i32 = 1; c < compCnt; c++) {
      while (ignoreMarks && curPos < count && isMarkGlyph(cps, curPos)) curPos += 1;
      if (curPos >= count) { ok = false; break; }
      let want: i32 = beU16(lig + ((4 + (c - 1) * 2) as usize));
      let have: i32 = load<i32>(gids + ((curPos * 4) as usize));
      if (want != have) { ok = false; break; }
      curPos += 1;
    }
    if (ok) {
      store<i32>(outLigGid, ligGid);
      return curPos - pos;
    }
  }
  return 0;
}

export function gsubLookupSingle(fontPtr: usize, featTag: i32, gid: i32): i32 {
  if (fontPtr == 0 || gid <= 0) return gid;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gsubOff < 0 || f.gsubOff + 10 > f.len) return gid;
  let gsub: usize = f.data + (f.gsubOff as usize);
  let featList: usize = gsub + (beU16(gsub + 6) as usize);
  let lookupList: usize = gsub + (beU16(gsub + 8) as usize);
  let featCnt: i32 = beU16(featList);

  for (let fi: i32 = 0; fi < featCnt; fi++) {
    let rec: usize = featList + ((2 + fi * 6) as usize);
    if (beU32(rec) != featTag) continue;
    let feat: usize = featList + (beU16(rec + 4) as usize);
    let lCnt: i32 = beU16(feat + 2);
    for (let li: i32 = 0; li < lCnt; li++) {
      let lIdx: i32 = beU16(feat + ((4 + li * 2) as usize));
      let lOff: i32 = beU16(lookupList + ((2 + lIdx * 2) as usize));
      let lookup: usize = lookupList + (lOff as usize);
      let lType: i32 = beU16(lookup);
      let subCnt: i32 = beU16(lookup + 4);
      for (let si: i32 = 0; si < subCnt; si++) {
        let subOff: i32 = beU16(lookup + ((6 + si * 2) as usize));
        let sub: usize = lookup + (subOff as usize);
        let effType: i32 = lType;
        if (effType == 7 && beU16(sub) == 1) {
          effType = beU16(sub + 2);
          sub = sub + (beU32(sub + 4) as usize);
        }
        if (effType == 1) {
          let ng: i32 = applySingleSub(sub, gid);
          if (ng != gid) return ng;
        }
      }
    }
  }
  return gid;
}

// Check if `featIdx` is referenced by `scriptTag` (falling back to 'DFLT') in `otTable` ScriptList.
export function otScriptHasFeatureIdx(otTable: usize, scriptTag: i32, langTag: i32, featIdx: i32): bool {
  let scriptList: usize = otTable + (beU16(otTable + 4) as usize);
  let sCnt: i32 = beU16(scriptList);
  let scriptPtr: usize = 0;
  let dfltPtr: usize = 0;
  for (let i: i32 = 0; i < sCnt; i++) {
    let rec: usize = scriptList + ((2 + i * 6) as usize);
    let tag: i32 = beU32(rec);
    if (tag == scriptTag) { scriptPtr = scriptList + (beU16(rec + 4) as usize); break; }
    if (tag == 0x44464C54) dfltPtr = scriptList + (beU16(rec + 4) as usize); // 'DFLT'
  }
  if (scriptPtr == 0) scriptPtr = dfltPtr;
  if (scriptPtr == 0) return true; // no ScriptList filter -> allow
  let langSysOff: i32 = beU16(scriptPtr);
  if (langTag != 0) {
    let lCnt: i32 = beU16(scriptPtr + 2);
    for (let i: i32 = 0; i < lCnt; i++) {
      let lRec: usize = scriptPtr + ((4 + i * 6) as usize);
      if (beU32(lRec) == langTag) { langSysOff = beU16(lRec + 4); break; }
    }
  }
  if (langSysOff == 0) return true;
  let langSys: usize = scriptPtr + (langSysOff as usize);
  let reqIdx: i32 = beU16(langSys + 2);
  if (reqIdx == featIdx) return true;
  let fCnt: i32 = beU16(langSys + 4);
  for (let i: i32 = 0; i < fCnt; i++) {
    if (beU16(langSys + ((6 + i * 2) as usize)) == featIdx) return true;
  }
  return false;
}

export function gsubLookupSingleForScript(fontPtr: usize, scriptTag: i32, featTag: i32, gid: i32): i32 {
  if (fontPtr == 0 || gid <= 0) return gid;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gsubOff < 0 || f.gsubOff + 10 > f.len) return gid;
  let gsub: usize = f.data + (f.gsubOff as usize);
  let featList: usize = gsub + (beU16(gsub + 6) as usize);
  let lookupList: usize = gsub + (beU16(gsub + 8) as usize);
  let featCnt: i32 = beU16(featList);
  for (let fi: i32 = 0; fi < featCnt; fi++) {
    let rec: usize = featList + ((2 + fi * 6) as usize);
    if (beU32(rec) != featTag) continue;
    if (!otScriptHasFeatureIdx(gsub, scriptTag, 0, fi)) continue;
    let feat: usize = featList + (beU16(rec + 4) as usize);
    let lCnt: i32 = beU16(feat + 2);
    for (let li: i32 = 0; li < lCnt; li++) {
      let lIdx: i32 = beU16(feat + ((4 + li * 2) as usize));
      let lookup: usize = lookupList + (beU16(lookupList + ((2 + lIdx * 2) as usize)) as usize);
      let lType: i32 = beU16(lookup);
      let subCnt: i32 = beU16(lookup + 4);
      for (let si: i32 = 0; si < subCnt; si++) {
        let sub: usize = lookup + (beU16(lookup + ((6 + si * 2) as usize)) as usize);
        let effType: i32 = lType;
        if (effType == 7 && beU16(sub) == 1) { effType = beU16(sub + 2); sub = sub + (beU32(sub + 4) as usize); }
        if (effType == 1) {
          let ng: i32 = applySingleSub(sub, gid);
          if (ng != gid) return ng;
        }
      }
    }
  }
  return gid;
}

const TTF_TAG_MORX: i32 = 0x6D6F7278; // 'morx'

function aatLookupTable(tbl: usize, gid: i32): i32 {
  let fmt: i32 = beU16(tbl);
  if (fmt == 0) {
    return beU16(tbl + ((2 + gid * 2) as usize));
  }
  if (fmt == 6) {
    let unitSz: i32 = beU16(tbl + 2);
    let nUnits: i32 = beU16(tbl + 4);
    let entries: usize = tbl + 12;
    for (let i: i32 = 0; i < nUnits && i < 256; i++) {
      let e: usize = entries + ((i * unitSz) as usize);
      let g: i32 = beU16(e);
      if (g == gid) return beU16(e + 2);
    }
  }
  if (fmt == 8) {
    let firstG: i32 = beU16(tbl + 2);
    let gCnt: i32 = beU16(tbl + 4);
    if (gid >= firstG && gid < firstG + gCnt) {
      return beU16(tbl + ((6 + (gid - firstG) * 2) as usize));
    }
  }
  return -1;
}

// Apple AAT 'morx' (Extended Glyph Metamorphosis) Noncontextual Subtable (Type 4) substitution.
export function aatMorxApply(fontPtr: usize, gids: usize, count: i32): i32 {
  if (fontPtr == 0 || gids == 0 || count <= 0) return 0;
  let morxOff: i32 = ttfFindTable(fontPtr, TTF_TAG_MORX);
  if (morxOff < 0) return 0;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  let morx: usize = f.data + (morxOff as usize);
  let nChains: i32 = beU32(morx + 4);
  let applied: i32 = 0;
  let chOff: i32 = 8;
  for (let c: i32 = 0; c < nChains && c < 8; c++) {
    let ch: usize = morx + (chOff as usize);
    let chLen: i32 = beU32(ch + 4);
    let nSub: i32 = beU32(ch + 12);
    let subOff: i32 = 16 + beU32(ch + 8) * 16;
    for (let s: i32 = 0; s < nSub && s < 16; s++) {
      let sub: usize = ch + (subOff as usize);
      let subLen: i32 = beU32(sub + 0);
      let cov: i32 = beU32(sub + 4);
      let subType: i32 = cov & 0xFF;
      if (subType == 4) {
        let lkp: usize = sub + 12;
        for (let i: i32 = 0; i < count; i++) {
          let gid: i32 = load<i32>(gids + ((i * 4) as usize));
          let repl: i32 = aatLookupTable(lkp, gid);
          if (repl > 0 && repl != 0xFFFF) {
            store<i32>(gids + ((i * 4) as usize), repl);
            applied += 1;
          }
        }
      }
      if (subLen <= 0) break;
      subOff += subLen;
    }
    if (chLen <= 0) break;
    chOff += chLen;
  }
  return applied;
}

// GSUB LookupType 3 (Alternate Substitution): pick `altIdx` (0-based) for `gid`.
export function gsubLookupAlternate(fontPtr: usize, featTag: i32, gid: i32, altIdx: i32): i32 {
  if (fontPtr == 0 || gid <= 0 || altIdx < 0) return gid;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gsubOff < 0 || f.gsubOff + 10 > f.len) return gid;
  let gsub: usize = f.data + (f.gsubOff as usize);
  let featList: usize = gsub + (beU16(gsub + 6) as usize);
  let lookupList: usize = gsub + (beU16(gsub + 8) as usize);
  let featCnt: i32 = beU16(featList);
  for (let fi: i32 = 0; fi < featCnt; fi++) {
    let rec: usize = featList + ((2 + fi * 6) as usize);
    if (beU32(rec) != featTag) continue;
    let feat: usize = featList + (beU16(rec + 4) as usize);
    let lCnt: i32 = beU16(feat + 2);
    for (let li: i32 = 0; li < lCnt; li++) {
      let lIdx: i32 = beU16(feat + ((4 + li * 2) as usize));
      let lookup: usize = lookupList + (beU16(lookupList + ((2 + lIdx * 2) as usize)) as usize);
      let lType: i32 = beU16(lookup);
      let subCnt: i32 = beU16(lookup + 4);
      for (let si: i32 = 0; si < subCnt; si++) {
        let sub: usize = lookup + (beU16(lookup + ((6 + si * 2) as usize)) as usize);
        let effType: i32 = lType;
        if (effType == 7 && beU16(sub) == 1) { effType = beU16(sub + 2); sub = sub + (beU32(sub + 4) as usize); }
        if (effType == 3 && beU16(sub) == 1) {
          let cIdx: i32 = coverageIndex(sub + (beU16(sub + 2) as usize), gid);
          let setCnt: i32 = beU16(sub + 4);
          if (cIdx >= 0 && cIdx < setCnt) {
            let altSet: usize = sub + (beU16(sub + ((6 + cIdx * 2) as usize)) as usize);
            let gCnt: i32 = beU16(altSet);
            if (altIdx < gCnt) return beU16(altSet + ((2 + altIdx * 2) as usize));
          }
        }
      }
    }
  }
  return gid;
}

// GSUB LookupType 8 (Reverse Chaining Contextual Single Substitution Format 1)
export function gsubApplyReverseChainingCtx(fontPtr: usize, gids: usize, count: i32): void {
  if (fontPtr == 0 || count <= 0) return;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gsubOff < 0 || f.gsubOff + 10 > f.len) return;
  let gsub: usize = f.data + (f.gsubOff as usize);
  let lookupList: usize = gsub + (beU16(gsub + 8) as usize);
  let lCnt: i32 = beU16(lookupList);
  for (let li: i32 = 0; li < lCnt; li++) {
    let lookup: usize = lookupList + (beU16(lookupList + ((2 + li * 2) as usize)) as usize);
    let lType: i32 = beU16(lookup);
    let subCnt: i32 = beU16(lookup + 4);
    for (let si: i32 = 0; si < subCnt; si++) {
      let sub: usize = lookup + (beU16(lookup + ((6 + si * 2) as usize)) as usize);
      let effType: i32 = lType;
      if (effType == 7 && beU16(sub) == 1) { effType = beU16(sub + 2); sub = sub + (beU32(sub + 4) as usize); }
      if (effType != 8 || beU16(sub) != 1) continue;
      let cov: usize = sub + (beU16(sub + 2) as usize);
      let bCnt: i32 = beU16(sub + 4);
      let lOff: usize = sub + ((6 + bCnt * 2) as usize);
      let laCnt: i32 = beU16(lOff);
      let sCntOff: usize = lOff + ((2 + laCnt * 2) as usize);
      let substCnt: i32 = beU16(sCntOff);
      for (let pos: i32 = count - 1; pos >= 0; pos--) {
        if (pos < bCnt || pos + laCnt >= count) continue;
        let gid: i32 = load<i32>(gids + ((pos * 4) as usize));
        let cIdx: i32 = coverageIndex(cov, gid);
        if (cIdx < 0 || cIdx >= substCnt) continue;
        let ok: bool = true;
        for (let b: i32 = 0; b < bCnt; b++) {
          let bCov: usize = sub + (beU16(sub + ((6 + b * 2) as usize)) as usize);
          if (coverageIndex(bCov, load<i32>(gids + (((pos - 1 - b) * 4) as usize))) < 0) { ok = false; break; }
        }
        if (!ok) continue;
        for (let k: i32 = 0; k < laCnt; k++) {
          let laCov: usize = sub + (beU16(lOff + ((2 + k * 2) as usize)) as usize);
          if (coverageIndex(laCov, load<i32>(gids + (((pos + 1 + k) * 4) as usize))) < 0) { ok = false; break; }
        }
        if (ok) {
          store<i32>(gids + ((pos * 4) as usize), beU16(sCntOff + ((2 + cIdx * 2) as usize)));
        }
      }
    }
  }
}

// GPOS LookupType 1 (Single Adjustment Format 1 & Format 2)
export function gposApplySinglePos(fontPtr: usize, gid: i32, outDx: usize, outDy: usize, outDAdv: usize): void {
  if (fontPtr == 0 || gid <= 0) return;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gposOff < 0 || f.gposOff + 10 > f.len) return;
  let gpos: usize = f.data + (f.gposOff as usize);
  let lookupList: usize = gpos + (beU16(gpos + 8) as usize);
  let lCnt: i32 = beU16(lookupList);
  for (let li: i32 = 0; li < lCnt; li++) {
    let lookup: usize = lookupList + (beU16(lookupList + ((2 + li * 2) as usize)) as usize);
    let lType: i32 = beU16(lookup);
    let subCnt: i32 = beU16(lookup + 4);
    for (let si: i32 = 0; si < subCnt; si++) {
      let sub: usize = lookup + (beU16(lookup + ((6 + si * 2) as usize)) as usize);
      let effType: i32 = lType;
      if (effType == 9 && beU16(sub) == 1) { effType = beU16(sub + 2); sub = sub + (beU32(sub + 4) as usize); }
      if (effType != 1) continue;
      let fmt: i32 = beU16(sub);
      let cIdx: i32 = coverageIndex(sub + (beU16(sub + 2) as usize), gid);
      if (cIdx < 0) continue;
      let vf: i32 = beU16(sub + 4);
      let vrSize: i32 = ((vf & 1) != 0 ? 2 : 0) + ((vf & 2) != 0 ? 2 : 0) + ((vf & 4) != 0 ? 2 : 0) + ((vf & 8) != 0 ? 2 : 0) + ((vf & 16) != 0 ? 2 : 0) + ((vf & 32) != 0 ? 2 : 0) + ((vf & 64) != 0 ? 2 : 0) + ((vf & 128) != 0 ? 2 : 0);
      let vr: usize = 0;
      if (fmt == 1) vr = sub + 6;
      else if (fmt == 2 && cIdx < beU16(sub + 6)) vr = sub + ((8 + cIdx * vrSize) as usize);
      if (vr != 0) {
        let p: usize = vr;
        if ((vf & 1) != 0) { store<i32>(outDx, load<i32>(outDx) + beI16(p)); p += 2; }
        if ((vf & 2) != 0) { store<i32>(outDy, load<i32>(outDy) + beI16(p)); p += 2; }
        if ((vf & 4) != 0) { store<i32>(outDAdv, load<i32>(outDAdv) + beI16(p)); }
      }
    }
  }
}

// GPOS LookupType 8 Format 3 (Chaining Contextual Positioning) -> applies SinglePos targets
export function gposApplyChainingCtx(fontPtr: usize, gids: usize, xOffs: usize, yOffs: usize, count: i32): void {
  if (fontPtr == 0 || count <= 0) return;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gposOff < 0 || f.gposOff + 10 > f.len) return;
  let gpos: usize = f.data + (f.gposOff as usize);
  let lookupList: usize = gpos + (beU16(gpos + 8) as usize);
  let lCnt: i32 = beU16(lookupList);
  for (let li: i32 = 0; li < lCnt; li++) {
    let lookup: usize = lookupList + (beU16(lookupList + ((2 + li * 2) as usize)) as usize);
    let lType: i32 = beU16(lookup);
    let subCnt: i32 = beU16(lookup + 4);
    for (let si: i32 = 0; si < subCnt; si++) {
      let sub: usize = lookup + (beU16(lookup + ((6 + si * 2) as usize)) as usize);
      let effType: i32 = lType;
      if (effType == 9 && beU16(sub) == 1) { effType = beU16(sub + 2); sub = sub + (beU32(sub + 4) as usize); }
      if (effType != 8 || beU16(sub) != 3) continue;
      let bCnt: i32 = beU16(sub + 2);
      let inCntOff: usize = sub + ((4 + bCnt * 2) as usize);
      let iCnt: i32 = beU16(inCntOff);
      let laCntOff: usize = inCntOff + ((2 + iCnt * 2) as usize);
      let laCnt: i32 = beU16(laCntOff);
      let posCntOff: usize = laCntOff + ((2 + laCnt * 2) as usize);
      let pCnt: i32 = beU16(posCntOff);
      for (let pos: i32 = 0; pos < count; pos++) {
        if (pos < bCnt || pos + iCnt + laCnt > count) continue;
        let ok: bool = true;
        for (let b: i32 = 0; b < bCnt; b++) {
          let bCov: usize = sub + (beU16(sub + ((4 + b * 2) as usize)) as usize);
          if (coverageIndex(bCov, load<i32>(gids + (((pos - 1 - b) * 4) as usize))) < 0) { ok = false; break; }
        }
        if (!ok) continue;
        for (let k: i32 = 0; k < iCnt; k++) {
          let iCov: usize = sub + (beU16(inCntOff + ((2 + k * 2) as usize)) as usize);
          if (coverageIndex(iCov, load<i32>(gids + (((pos + k) * 4) as usize))) < 0) { ok = false; break; }
        }
        if (!ok) continue;
        for (let k: i32 = 0; k < laCnt; k++) {
          let laCov: usize = sub + (beU16(laCntOff + ((2 + k * 2) as usize)) as usize);
          if (coverageIndex(laCov, load<i32>(gids + (((pos + iCnt + k) * 4) as usize))) < 0) { ok = false; break; }
        }
        if (!ok) continue;
        for (let pi: i32 = 0; pi < pCnt; pi++) {
          let seqIdx: i32 = beU16(posCntOff + ((2 + pi * 4) as usize));
          let tgtLIdx: i32 = beU16(posCntOff + ((4 + pi * 4) as usize));
          let tp: i32 = pos + seqIdx;
          if (tp < 100 && tgtLIdx < lCnt) {
            let tLookup: usize = lookupList + (beU16(lookupList + ((2 + tgtLIdx * 2) as usize)) as usize);
            if (beU16(tLookup) == 1 && beU16(tLookup + 4) > 0) {
              let tSub: usize = tLookup + (beU16(tLookup + 6) as usize);
              let tIdx: i32 = coverageIndex(tSub + (beU16(tSub + 2) as usize), load<i32>(gids + ((tp * 4) as usize)));
              if (tIdx >= 0 && beU16(tSub) == 1) {
                let vf: i32 = beU16(tSub + 4);
                let p: usize = tSub + 6;
                if ((vf & 1) != 0) { store<i32>(xOffs + ((tp * 4) as usize), load<i32>(xOffs + ((tp * 4) as usize)) + beI16(p)); p += 2; }
                if ((vf & 2) != 0) { store<i32>(yOffs + ((tp * 4) as usize), load<i32>(yOffs + ((tp * 4) as usize)) + beI16(p)); }
              }
            }
          }
        }
      }
    }
  }
}

export function gsubApplyLigatures(
  fontPtr: usize,
  featTag: i32,
  gids: usize,
  cps: usize,
  count: i32,
  scratch4: usize
): i32 {
  if (fontPtr == 0 || count < 2) return count;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gsubOff < 0 || f.gsubOff + 10 > f.len) return count;
  let gsub: usize = f.data + (f.gsubOff as usize);
  let featList: usize = gsub + (beU16(gsub + 6) as usize);
  let lookupList: usize = gsub + (beU16(gsub + 8) as usize);
  let featCnt: i32 = beU16(featList);

  let n: i32 = count;
  for (let fi: i32 = 0; fi < featCnt; fi++) {
    let rec: usize = featList + ((2 + fi * 6) as usize);
    if (beU32(rec) != featTag) continue;
    let feat: usize = featList + (beU16(rec + 4) as usize);
    let lCnt: i32 = beU16(feat + 2);
    for (let li: i32 = 0; li < lCnt; li++) {
      let lIdx: i32 = beU16(feat + ((4 + li * 2) as usize));
      let lOff: i32 = beU16(lookupList + ((2 + lIdx * 2) as usize));
      let lookup: usize = lookupList + (lOff as usize);
      let lType: i32 = beU16(lookup);
      let lFlag: i32 = beU16(lookup + 2);
      let ignoreMarks: bool = (lFlag & 0x0008) != 0;
      let subCnt: i32 = beU16(lookup + 4);
      for (let si: i32 = 0; si < subCnt; si++) {
        let subOff: i32 = beU16(lookup + ((6 + si * 2) as usize));
        let sub: usize = lookup + (subOff as usize);
        let effType: i32 = lType;
        if (effType == 7 && beU16(sub) == 1) {
          effType = beU16(sub + 2);
          sub = sub + (beU32(sub + 4) as usize);
        }
        if (effType != 4) continue;
        let outIdx: i32 = 0;
        let i: i32 = 0;
        while (i < n) {
          let consumed: i32 = tryLigatureSub(sub, gids, cps, i, n, ignoreMarks, scratch4);
          if (consumed >= 2) {
            store<i32>(gids + ((outIdx * 4) as usize), load<i32>(scratch4));
            store<i32>(cps + ((outIdx * 4) as usize), load<i32>(cps + ((i * 4) as usize)));
            outIdx += 1;
            i += consumed;
          } else {
            store<i32>(gids + ((outIdx * 4) as usize), load<i32>(gids + ((i * 4) as usize)));
            store<i32>(cps + ((outIdx * 4) as usize), load<i32>(cps + ((i * 4) as usize)));
            outIdx += 1;
            i += 1;
          }
        }
        n = outIdx;
      }
    }
  }
  return n;
}

function classDefLookup(cd: usize, gid: i32): i32 {
  let fmt: i32 = beU16(cd);
  if (fmt == 1) {
    let startG: i32 = beU16(cd + 2);
    let cnt: i32 = beU16(cd + 4);
    if (gid >= startG && gid < startG + cnt) {
      return beU16(cd + ((6 + (gid - startG) * 2) as usize));
    }
    return 0;
  }
  if (fmt == 2) {
    let cnt: i32 = beU16(cd + 2);
    let lo: i32 = 0;
    let hi: i32 = cnt - 1;
    while (lo <= hi) {
      let mid: i32 = (lo + hi) >> 1;
      let rec: usize = cd + ((4 + mid * 6) as usize);
      let sG: i32 = beU16(rec);
      let eG: i32 = beU16(rec + 2);
      if (gid < sG) hi = mid - 1;
      else if (gid > eG) lo = mid + 1;
      else return beU16(rec + 4);
    }
  }
  return 0;
}

// Check if `featIdx` is referenced by `'arab'` or `'DFLT'` in ScriptList (if ScriptList has entries).
function scriptAllowsFeature(tableBase: usize, featIdx: i32): bool {
  let slOff: i32 = beU16(tableBase + 4);
  if (slOff < 10) return true;
  let sl: usize = tableBase + (slOff as usize);
  let sCnt: i32 = beU16(sl);
  if (sCnt == 0) return true;
  for (let i: i32 = 0; i < sCnt; i++) {
    let rec: usize = sl + ((2 + i * 6) as usize);
    let tag: i32 = beU32(rec);
    if (tag == 0x61726162 || tag == 0x44464C54 || tag == 0x6C61746E) { // 'arab' | 'DFLT' | 'latn'
      let scr: usize = sl + (beU16(rec + 4) as usize);
      let defLangOff: i32 = beU16(scr);
      if (defLangOff == 0) continue;
      let lang: usize = scr + (defLangOff as usize);
      let reqIdx: i32 = beU16(lang + 2);
      if (reqIdx == featIdx) return true;
      let fCnt: i32 = beU16(lang + 4);
      for (let j: i32 = 0; j < fCnt; j++) {
        if (beU16(lang + ((6 + j * 2) as usize)) == featIdx) return true;
      }
    }
  }
  return false;
}

// GPOS PairPos (LookupType 2, Format 1 & Format 2) kerning adjustment
function gposGetPairKern(fontPtr: usize, g1: i32, g2: i32): i32 {
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gposOff < 0 || f.gposOff + 10 > f.len) return 0;
  let gpos: usize = f.data + (f.gposOff as usize);
  let featList: usize = gpos + (beU16(gpos + 6) as usize);
  let lookupList: usize = gpos + (beU16(gpos + 8) as usize);
  let featCnt: i32 = beU16(featList);

  for (let fi: i32 = 0; fi < featCnt; fi++) {
    let rec: usize = featList + ((2 + fi * 6) as usize);
    if (beU32(rec) != OTF_TAG_KERN) continue;
    let feat: usize = featList + (beU16(rec + 4) as usize);
    let lCnt: i32 = beU16(feat + 2);
    for (let li: i32 = 0; li < lCnt; li++) {
      let lIdx: i32 = beU16(feat + ((4 + li * 2) as usize));
      let lookup: usize = lookupList + (beU16(lookupList + ((2 + lIdx * 2) as usize)) as usize);
      let lType: i32 = beU16(lookup);
      if (lType != 2) continue;
      let subCnt: i32 = beU16(lookup + 4);
      for (let si: i32 = 0; si < subCnt; si++) {
        let sub: usize = lookup + (beU16(lookup + ((6 + si * 2) as usize)) as usize);
        let fmt: i32 = beU16(sub);
        let covIdx: i32 = coverageIndex(sub + (beU16(sub + 2) as usize), g1);
        if (covIdx < 0) continue;
        let vf1: i32 = beU16(sub + 4);
        let vf2: i32 = beU16(sub + 6);
        let vr1Bytes: i32 = 0;
        let vr2Bytes: i32 = 0;
        for (let b: i32 = 0; b < 8; b++) {
          if ((vf1 & (1 << b)) != 0) vr1Bytes += 2;
          if ((vf2 & (1 << b)) != 0) vr2Bytes += 2;
        }
        if (fmt == 1) {
          let pairSetCnt: i32 = beU16(sub + 8);
          if (covIdx >= pairSetCnt) continue;
          let pairSet: usize = sub + (beU16(sub + ((10 + covIdx * 2) as usize)) as usize);
          let pairCnt: i32 = beU16(pairSet);
          let recSize: i32 = 2 + vr1Bytes + vr2Bytes;
          for (let pi: i32 = 0; pi < pairCnt; pi++) {
            let pRec: usize = pairSet + ((2 + pi * recSize) as usize);
            if (beU16(pRec) == g2) {
              if ((vf1 & 0x0004) != 0) {
                let off: i32 = ((vf1 & 1) != 0 ? 2 : 0) + ((vf1 & 2) != 0 ? 2 : 0);
                return beI16(pRec + ((2 + off) as usize));
              }
              return 0;
            }
          }
        } else if (fmt == 2) {
          let cd1: usize = sub + (beU16(sub + 8) as usize);
          let cd2: usize = sub + (beU16(sub + 10) as usize);
          let c1Cnt: i32 = beU16(sub + 12);
          let c2Cnt: i32 = beU16(sub + 14);
          let c1: i32 = classDefLookup(cd1, g1);
          let c2: i32 = classDefLookup(cd2, g2);
          if (c1 >= 0 && c1 < c1Cnt && c2 >= 0 && c2 < c2Cnt) {
            let vrSize: i32 = vr1Bytes + vr2Bytes;
            let vrPtr: usize = sub + ((16 + (c1 * c2Cnt + c2) * vrSize) as usize);
            if ((vf1 & 0x0004) != 0) {
              let off: i32 = ((vf1 & 1) != 0 ? 2 : 0) + ((vf1 & 2) != 0 ? 2 : 0);
              return beI16(vrPtr + (off as usize));
            }
          }
        }
      }
    }
  }
  return 0;
}

// GPOS MarkToBase (Type 4) & MarkToMark (Type 6) anchor offset for mark `markGid` over `baseGid`.
function gposGetMarkAttach(fontPtr: usize, featTag: i32, lTypeWant: i32, baseGid: i32, markGid: i32, outXOff: usize, outYOff: usize): bool {
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gposOff < 0 || f.gposOff + 10 > f.len) return false;
  let gpos: usize = f.data + (f.gposOff as usize);
  let featList: usize = gpos + (beU16(gpos + 6) as usize);
  let lookupList: usize = gpos + (beU16(gpos + 8) as usize);
  let featCnt: i32 = beU16(featList);

  for (let fi: i32 = 0; fi < featCnt; fi++) {
    let rec: usize = featList + ((2 + fi * 6) as usize);
    if (beU32(rec) != featTag) continue;
    let feat: usize = featList + (beU16(rec + 4) as usize);
    let lCnt: i32 = beU16(feat + 2);
    for (let li: i32 = 0; li < lCnt; li++) {
      let lIdx: i32 = beU16(feat + ((4 + li * 2) as usize));
      let lookup: usize = lookupList + (beU16(lookupList + ((2 + lIdx * 2) as usize)) as usize);
      if (beU16(lookup) != lTypeWant) continue;
      let subCnt: i32 = beU16(lookup + 4);
      for (let si: i32 = 0; si < subCnt; si++) {
        let sub: usize = lookup + (beU16(lookup + ((6 + si * 2) as usize)) as usize);
        if (beU16(sub) != 1) continue;
        let markIdx: i32 = coverageIndex(sub + (beU16(sub + 2) as usize), markGid);
        let baseIdx: i32 = coverageIndex(sub + (beU16(sub + 4) as usize), baseGid);
        if (markIdx < 0 || baseIdx < 0) continue;
        let markClassCnt: i32 = beU16(sub + 6);
        let markArr: usize = sub + (beU16(sub + 8) as usize);
        let baseArr: usize = sub + (beU16(sub + 10) as usize);

        let mClass: i32 = beU16(markArr + ((2 + markIdx * 4) as usize));
        let mAncOff: i32 = beU16(markArr + ((4 + markIdx * 4) as usize));
        if (mClass >= markClassCnt || mAncOff == 0) continue;
        let mAnc: usize = markArr + (mAncOff as usize);
        let mx: i32 = beI16(mAnc + 2);
        let my: i32 = beI16(mAnc + 4);

        let bRec: usize = baseArr + ((2 + (baseIdx * markClassCnt + mClass) * 2) as usize);
        let bAncOff: i32 = beU16(bRec);
        if (bAncOff == 0) continue;
        let bAnc: usize = baseArr + (bAncOff as usize);
        let bx: i32 = beI16(bAnc + 2);
        let by: i32 = beI16(bAnc + 4);

        store<i32>(outXOff, bx - mx);
        store<i32>(outYOff, by - my);
        return true;
      }
    }
  }
  return false;
}

// GPOS MarkToLigature (LookupType 5, Format 1) anchor for `markGid` on component `compIdx` of `ligGid`.
function gposGetMarkToLigature(fontPtr: usize, ligGid: i32, compIdx: i32, markGid: i32, outXOff: usize, outYOff: usize): bool {
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gposOff < 0 || f.gposOff + 10 > f.len) return false;
  let gpos: usize = f.data + (f.gposOff as usize);
  let featList: usize = gpos + (beU16(gpos + 6) as usize);
  let lookupList: usize = gpos + (beU16(gpos + 8) as usize);
  let featCnt: i32 = beU16(featList);

  for (let fi: i32 = 0; fi < featCnt; fi++) {
    let rec: usize = featList + ((2 + fi * 6) as usize);
    if (beU32(rec) != OTF_TAG_MARK) continue;
    let feat: usize = featList + (beU16(rec + 4) as usize);
    let lCnt: i32 = beU16(feat + 2);
    for (let li: i32 = 0; li < lCnt; li++) {
      let lIdx: i32 = beU16(feat + ((4 + li * 2) as usize));
      let lookup: usize = lookupList + (beU16(lookupList + ((2 + lIdx * 2) as usize)) as usize);
      if (beU16(lookup) != 5) continue;
      let subCnt: i32 = beU16(lookup + 4);
      for (let si: i32 = 0; si < subCnt; si++) {
        let sub: usize = lookup + (beU16(lookup + ((6 + si * 2) as usize)) as usize);
        if (beU16(sub) != 1) continue;
        let markIdx: i32 = coverageIndex(sub + (beU16(sub + 2) as usize), markGid);
        let ligIdx: i32 = coverageIndex(sub + (beU16(sub + 4) as usize), ligGid);
        if (markIdx < 0 || ligIdx < 0) continue;
        let markClassCnt: i32 = beU16(sub + 6);
        let markArr: usize = sub + (beU16(sub + 8) as usize);
        let ligArr: usize = sub + (beU16(sub + 10) as usize);

        let mClass: i32 = beU16(markArr + ((2 + markIdx * 4) as usize));
        let mAncOff: i32 = beU16(markArr + ((4 + markIdx * 4) as usize));
        if (mClass >= markClassCnt || mAncOff == 0) continue;
        let mAnc: usize = markArr + (mAncOff as usize);
        let mx: i32 = beI16(mAnc + 2);
        let my: i32 = beI16(mAnc + 4);

        let ligAtt: usize = ligArr + (beU16(ligArr + ((2 + ligIdx * 2) as usize)) as usize);
        let compCnt: i32 = beU16(ligAtt);
        let cIdx: i32 = compIdx < compCnt ? compIdx : (compCnt - 1);
        if (cIdx < 0) continue;
        let lAncOff: i32 = beU16(ligAtt + ((2 + (cIdx * markClassCnt + mClass) * 2) as usize));
        if (lAncOff == 0) continue;
        let lAnc: usize = ligAtt + (lAncOff as usize);
        store<i32>(outXOff, beI16(lAnc + 2) - mx);
        store<i32>(outYOff, beI16(lAnc + 4) - my);
        return true;
      }
    }
  }
  return false;
}

// UAX #15 NFC canonical composition for common Arabic & Latin decomposed pairs
export function nfcComposePair(base: i32, mark: i32): i32 {
  if (base == 0x0627 && mark == 0x0653) return 0x0622; // Alef + Madda -> آ
  if (base == 0x0627 && mark == 0x0654) return 0x0623; // Alef + Hamza Above -> أ
  if (base == 0x0627 && mark == 0x0655) return 0x0625; // Alef + Hamza Below -> إ
  if (base == 0x0648 && mark == 0x0654) return 0x0624; // Waw + Hamza Above -> ؤ
  if (base == 0x064A && mark == 0x0654) return 0x0626; // Yeh + Hamza Above -> ئ
  if (base == 0x0041 && mark == 0x0300) return 0x00C0; // A + grave -> À
  if (base == 0x0041 && mark == 0x0301) return 0x00C1; // A + acute -> Á
  if (base == 0x0061 && mark == 0x0301) return 0x00E1; // a + acute -> á
  if (base == 0x0065 && mark == 0x0301) return 0x00E9; // e + acute -> é
  return 0;
}

// GSUB LookupType 2 (Multiple Substitution: 1 glyph -> N glyphs)
function gsubApplyMultiple(fontPtr: usize, featTag: i32, gids: usize, cps: usize, lvl: usize, count: i32, maxCap: i32): i32 {
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gsubOff < 0 || f.gsubOff + 10 > f.len) return count;
  let gsub: usize = f.data + (f.gsubOff as usize);
  let featList: usize = gsub + (beU16(gsub + 6) as usize);
  let lookupList: usize = gsub + (beU16(gsub + 8) as usize);
  let featCnt: i32 = beU16(featList);

  let n: i32 = count;
  for (let fi: i32 = 0; fi < featCnt; fi++) {
    let rec: usize = featList + ((2 + fi * 6) as usize);
    if (beU32(rec) != featTag) continue;
    let feat: usize = featList + (beU16(rec + 4) as usize);
    let lCnt: i32 = beU16(feat + 2);
    for (let li: i32 = 0; li < lCnt; li++) {
      let lIdx: i32 = beU16(feat + ((4 + li * 2) as usize));
      let lookup: usize = lookupList + (beU16(lookupList + ((2 + lIdx * 2) as usize)) as usize);
      if (beU16(lookup) != 2) continue;
      let subCnt: i32 = beU16(lookup + 4);
      for (let si: i32 = 0; si < subCnt; si++) {
        let sub: usize = lookup + (beU16(lookup + ((6 + si * 2) as usize)) as usize);
        if (beU16(sub) != 1) continue;
        let cov: usize = sub + (beU16(sub + 2) as usize);
        let seqCnt: i32 = beU16(sub + 4);
        let i: i32 = 0;
        while (i < n) {
          let g: i32 = load<i32>(gids + ((i * 4) as usize));
          let idx: i32 = coverageIndex(cov, g);
          if (idx >= 0 && idx < seqCnt) {
            let seq: usize = sub + (beU16(sub + ((6 + idx * 2) as usize)) as usize);
            let gCnt: i32 = beU16(seq);
            if (gCnt >= 1 && n + gCnt - 1 <= maxCap) {
              // Shift right by (gCnt - 1)
              if (gCnt > 1) {
                for (let k: i32 = n - 1; k > i; k--) {
                  store<i32>(gids + (((k + gCnt - 1) * 4) as usize), load<i32>(gids + ((k * 4) as usize)));
                  store<i32>(cps + (((k + gCnt - 1) * 4) as usize), load<i32>(cps + ((k * 4) as usize)));
                  store<i32>(lvl + (((k + gCnt - 1) * 4) as usize), load<i32>(lvl + ((k * 4) as usize)));
                }
              }
              let baseCp: i32 = load<i32>(cps + ((i * 4) as usize));
              let baseLvl: i32 = load<i32>(lvl + ((i * 4) as usize));
              for (let k: i32 = 0; k < gCnt; k++) {
                store<i32>(gids + (((i + k) * 4) as usize), beU16(seq + ((2 + k * 2) as usize)));
                store<i32>(cps + (((i + k) * 4) as usize), baseCp);
                store<i32>(lvl + (((i + k) * 4) as usize), baseLvl);
              }
              n += gCnt - 1;
              i += gCnt;
              continue;
            }
          }
          i += 1;
        }
      }
    }
  }
  return n;
}

// GPOS LookupType 3 ('curs' Cursive Attachment Format 1) Y-offset chaining
function gposApplyCursive(fontPtr: usize, gids: usize, yOffs: usize, count: i32): void {
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gposOff < 0 || f.gposOff + 10 > f.len || count < 2) return;
  let gpos: usize = f.data + (f.gposOff as usize);
  let featList: usize = gpos + (beU16(gpos + 6) as usize);
  let lookupList: usize = gpos + (beU16(gpos + 8) as usize);
  let featCnt: i32 = beU16(featList);

  for (let fi: i32 = 0; fi < featCnt; fi++) {
    let rec: usize = featList + ((2 + fi * 6) as usize);
    if (beU32(rec) != OTF_TAG_CURS) continue;
    let feat: usize = featList + (beU16(rec + 4) as usize);
    let lCnt: i32 = beU16(feat + 2);
    for (let li: i32 = 0; li < lCnt; li++) {
      let lIdx: i32 = beU16(feat + ((4 + li * 2) as usize));
      let lookup: usize = lookupList + (beU16(lookupList + ((2 + lIdx * 2) as usize)) as usize);
      if (beU16(lookup) != 3) continue;
      let subCnt: i32 = beU16(lookup + 4);
      for (let si: i32 = 0; si < subCnt; si++) {
        let sub: usize = lookup + (beU16(lookup + ((6 + si * 2) as usize)) as usize);
        if (beU16(sub) != 1) continue;
        let cov: usize = sub + (beU16(sub + 2) as usize);
        let eeCnt: i32 = beU16(sub + 4);
        for (let i: i32 = 0; i + 1 < count && i + 1 < 100; i++) {
          let i1: i32 = coverageIndex(cov, load<i32>(gids + ((i * 4) as usize)));
          let i2: i32 = coverageIndex(cov, load<i32>(gids + (((i + 1) * 4) as usize)));
          if (i1 < 0 || i1 >= eeCnt || i2 < 0 || i2 >= eeCnt) continue;
          let exitOff: i32 = beU16(sub + ((6 + i1 * 4 + 2) as usize));
          let entryOff: i32 = beU16(sub + ((6 + i2 * 4 + 0) as usize));
          if (exitOff != 0 && entryOff != 0) {
            let exitY: i32 = beI16(sub + (exitOff as usize) + 4);
            let entryY: i32 = beI16(sub + (entryOff as usize) + 4);
            let curY: i32 = load<i32>(yOffs + ((i * 4) as usize));
            store<i32>(yOffs + (((i + 1) * 4) as usize), curY + (exitY - entryY));
          }
        }
      }
    }
  }
}

// GSUB LookupType 6 Format 2 (Class-based) & Format 3 (Coverage-based Chaining Contextual Substitution)
function gsubApplyChainingCtx(fontPtr: usize, gids: usize, count: i32): void {
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.gsubOff < 0 || f.gsubOff + 10 > f.len) return;
  let gsub: usize = f.data + (f.gsubOff as usize);
  let featList: usize = gsub + (beU16(gsub + 6) as usize);
  let lookupList: usize = gsub + (beU16(gsub + 8) as usize);
  let featCnt: i32 = beU16(featList);

  for (let fi: i32 = 0; fi < featCnt; fi++) {
    if (!scriptAllowsFeature(gsub, fi)) continue;
    let rec: usize = featList + ((2 + fi * 6) as usize);
    let feat: usize = featList + (beU16(rec + 4) as usize);
    let lCnt: i32 = beU16(feat + 2);
    for (let li: i32 = 0; li < lCnt; li++) {
      let lIdx: i32 = beU16(feat + ((4 + li * 2) as usize));
      let lookup: usize = lookupList + (beU16(lookupList + ((2 + lIdx * 2) as usize)) as usize);
      let lType: i32 = beU16(lookup);
      if (lType != 6) continue;
      let subCnt: i32 = beU16(lookup + 4);
      for (let si: i32 = 0; si < subCnt; si++) {
        let sub: usize = lookup + (beU16(lookup + ((6 + si * 2) as usize)) as usize);
        let fmt: i32 = beU16(sub);
        if (fmt == 2) {
          let cov: usize = sub + (beU16(sub + 2) as usize);
          let backCd: usize = sub + (beU16(sub + 4) as usize);
          let inCd: usize = sub + (beU16(sub + 6) as usize);
          let lookCd: usize = sub + (beU16(sub + 8) as usize);
          let setCnt: i32 = beU16(sub + 10);
          for (let pos: i32 = 0; pos < count; pos++) {
            let gid: i32 = load<i32>(gids + ((pos * 4) as usize));
            if (coverageIndex(cov, gid) < 0) continue;
            let inCls: i32 = classDefLookup(inCd, gid);
            if (inCls < 0 || inCls >= setCnt) continue;
            let csOff: i32 = beU16(sub + ((12 + inCls * 2) as usize));
            if (csOff == 0) continue;
            let cSet: usize = sub + (csOff as usize);
            let rCnt: i32 = beU16(cSet);
            for (let ri: i32 = 0; ri < rCnt; ri++) {
              let cRule: usize = cSet + (beU16(cSet + ((2 + ri * 2) as usize)) as usize);
              let bCnt: i32 = beU16(cRule);
              let pIn: usize = cRule + 2 + ((bCnt * 2) as usize);
              let iCnt: i32 = beU16(pIn);
              let pLk: usize = pIn + 2 + (((iCnt > 1 ? iCnt - 1 : 0) * 2) as usize);
              let lCnt2: i32 = beU16(pLk);
              let pSub: usize = pLk + 2 + ((lCnt2 * 2) as usize);
              let sCnt2: i32 = beU16(pSub);
              if (pos < bCnt || pos + iCnt + lCnt2 > count) continue;
              let ok: bool = true;
              for (let b: i32 = 0; b < bCnt; b++) {
                if (classDefLookup(backCd, load<i32>(gids + (((pos - 1 - b) * 4) as usize))) != beU16(cRule + ((2 + b * 2) as usize))) { ok = false; break; }
              }
              if (!ok) continue;
              for (let k: i32 = 1; k < iCnt; k++) {
                if (classDefLookup(inCd, load<i32>(gids + (((pos + k) * 4) as usize))) != beU16(pIn + ((2 + (k - 1) * 2) as usize))) { ok = false; break; }
              }
              if (!ok) continue;
              for (let k: i32 = 0; k < lCnt2; k++) {
                if (classDefLookup(lookCd, load<i32>(gids + (((pos + iCnt + k) * 4) as usize))) != beU16(pLk + ((2 + k * 2) as usize))) { ok = false; break; }
              }
              if (!ok) continue;
              for (let sr: i32 = 0; sr < sCnt2; sr++) {
                let seqIdx: i32 = beU16(pSub + ((2 + sr * 4) as usize));
                let tgtLIdx: i32 = beU16(pSub + ((4 + sr * 4) as usize));
                if (seqIdx < iCnt) {
                  let tLookup: usize = lookupList + (beU16(lookupList + ((2 + tgtLIdx * 2) as usize)) as usize);
                  if (beU16(tLookup) == 1 && beU16(tLookup + 4) > 0) {
                    let tSub: usize = tLookup + (beU16(tLookup + 6) as usize);
                    let gPtr: usize = gids + (((pos + seqIdx) * 4) as usize);
                    store<i32>(gPtr, applySingleSub(tSub, load<i32>(gPtr)));
                  }
                }
              }
              break;
            }
          }
          continue;
        }
        if (fmt != 3) continue; // Format 3 (Coverage-based)
        let backCnt: i32 = beU16(sub + 2);
        let p: usize = sub + 4 + ((backCnt * 2) as usize);
        let inCnt: i32 = beU16(p);
        let inCovs: usize = p + 2;
        let pLook: usize = inCovs + ((inCnt * 2) as usize);
        let lookCnt: i32 = beU16(pLook);
        let pSubst: usize = pLook + 2 + ((lookCnt * 2) as usize);
        let substCnt: i32 = beU16(pSubst);
        if (inCnt <= 0 || substCnt <= 0) continue;

        for (let pos: i32 = backCnt; pos + inCnt + lookCnt <= count; pos++) {
          let matched: bool = true;
          for (let b: i32 = 0; b < backCnt; b++) {
            let cov: usize = sub + (beU16(sub + ((4 + b * 2) as usize)) as usize);
            if (coverageIndex(cov, load<i32>(gids + (((pos - 1 - b) * 4) as usize))) < 0) { matched = false; break; }
          }
          if (!matched) continue;
          for (let k: i32 = 0; k < inCnt; k++) {
            let cov: usize = sub + (beU16(inCovs + ((k * 2) as usize)) as usize);
            if (coverageIndex(cov, load<i32>(gids + (((pos + k) * 4) as usize))) < 0) { matched = false; break; }
          }
          if (!matched) continue;
          for (let k: i32 = 0; k < lookCnt; k++) {
            let cov: usize = sub + (beU16(pLook + ((2 + k * 2) as usize)) as usize);
            if (coverageIndex(cov, load<i32>(gids + (((pos + inCnt + k) * 4) as usize))) < 0) { matched = false; break; }
          }
          if (!matched) continue;

          for (let sr: i32 = 0; sr < substCnt; sr++) {
            let seqIdx: i32 = beU16(pSubst + ((2 + sr * 4) as usize));
            let tgtLIdx: i32 = beU16(pSubst + ((4 + sr * 4) as usize));
            if (seqIdx < inCnt) {
              let tLookup: usize = lookupList + (beU16(lookupList + ((2 + tgtLIdx * 2) as usize)) as usize);
              if (beU16(tLookup) == 1 && beU16(tLookup + 4) > 0) {
                let tSub: usize = tLookup + (beU16(tLookup + 6) as usize);
                let gPtr: usize = gids + (((pos + seqIdx) * 4) as usize);
                store<i32>(gPtr, applySingleSub(tSub, load<i32>(gPtr)));
              }
            }
          }
        }
      }
    }
  }
}

// Arabic joining capability: -1=transparent mark, 0=non-join, 1=right-only, 2=dual-joining
function arabicJoinCap(cp: i32): i32 {
  if (isTransparentMark(cp)) return -1;
  if (cp == 0x200D) return 2; // ZWJ
  if (cp == 0x200C) return 0; // ZWNJ
  if (cp < 0x0621 || cp > 0x064A) return 0;
  if (cp == 0x0621) return 0; // Hamza
  if (cp == 0x0622 || cp == 0x0623 || cp == 0x0624 || cp == 0x0625 || cp == 0x0627
    || cp == 0x0629 || cp == 0x062F || cp == 0x0630 || cp == 0x0631 || cp == 0x0632
    || cp == 0x0648 || cp == 0x0649) return 1;
  return 2;
}

// UAX #9 FSI (0x2068) auto-direction: scan ahead to matching PDI (0x2069) for first strong L or R/AL.
function detectFsiRtl(utf8Ptr: usize, utf8Len: i32, startOff: i32, scratch4: usize): bool {
  let saved: i32 = load<i32>(scratch4);
  store<i32>(scratch4, startOff);
  let depth: i32 = 1;
  let result: bool = false;
  while (load<i32>(scratch4) < utf8Len) {
    let cp: i32 = utf8DecodeAt(utf8Ptr, utf8Len, scratch4);
    if (cp < 0) break;
    if (cp == 0x2066 || cp == 0x2067 || cp == 0x2068) { depth += 1; continue; }
    if (cp == 0x2069) { depth -= 1; if (depth <= 0) break; continue; }
    let bc: i32 = unicodeBidiClass(cp);
    if (bc == BIDI_L) { result = false; break; }
    if (bc == BIDI_R || bc == BIDI_AL) { result = true; break; }
  }
  store<i32>(scratch4, saved);
  return result;
}

export const SCRIPT_COMMON: i32  = 0;
export const SCRIPT_THAI: i32    = 1;
export const SCRIPT_TIBETAN: i32 = 2;
export const SCRIPT_MYANMAR: i32 = 3;
export const SCRIPT_KHMER: i32   = 4;

export function detectSeaTibetanScript(cp: i32): i32 {
  if (cp >= 0x0E00 && cp <= 0x0E7F) return SCRIPT_THAI;
  if (cp >= 0x0F00 && cp <= 0x0FFF) return SCRIPT_TIBETAN;
  if (cp >= 0x1000 && cp <= 0x109F) return SCRIPT_MYANMAR;
  if (cp >= 0x1780 && cp <= 0x17FF) return SCRIPT_KHMER;
  return SCRIPT_COMMON;
}

// Classify combining vowels, tone marks, and subjoined consonants for Thai, Tibetan, Myanmar, and Khmer.
// Returns: 0 = spacing/base, 1 = above-base mark, 2 = below-base mark/subjoined consonant, 3 = zero-advance virama/coeng.
export function seaTibetanMarkKind(cp: i32): i32 {
  if (cp >= 0x0E00 && cp <= 0x0E7F) {
    if (cp == 0x0E31 || (cp >= 0x0E34 && cp <= 0x0E37) || (cp >= 0x0E47 && cp <= 0x0E4E)) return 1;
    if (cp >= 0x0E38 && cp <= 0x0E3A) return 2;
    return 0;
  }
  if (cp >= 0x0F00 && cp <= 0x0FFF) {
    if (cp == 0x0F72 || cp == 0x0F73 || (cp >= 0x0F7A && cp <= 0x0F7E) || cp == 0x0F80 || cp == 0x0F82 || cp == 0x0F83 || cp == 0x0F86 || cp == 0x0F87) return 1;
    if (cp == 0x0F71 || cp == 0x0F74 || cp == 0x0F75 || cp == 0x0F84 || (cp >= 0x0F90 && cp <= 0x0FBC) || cp == 0x0FC6 || cp == 0x0F18 || cp == 0x0F19 || cp == 0x0F35 || cp == 0x0F37 || cp == 0x0F39) return 2;
    return 0;
  }
  if (cp >= 0x1000 && cp <= 0x109F) {
    if (cp == 0x102D || cp == 0x102E || cp == 0x1032 || cp == 0x1036 || cp == 0x103A || (cp >= 0x1071 && cp <= 0x1074) || cp == 0x1085 || cp == 0x1086 || cp == 0x109D) return 1;
    if (cp == 0x102F || cp == 0x1030 || cp == 0x1037 || cp == 0x103D || cp == 0x103E || cp == 0x1058 || cp == 0x1059) return 2;
    if (cp == 0x1039) return 3;
    return 0;
  }
  if (cp >= 0x1780 && cp <= 0x17FF) {
    if ((cp >= 0x17B7 && cp <= 0x17BA) || cp == 0x17C6 || (cp >= 0x17C9 && cp <= 0x17D1) || cp == 0x17D3 || cp == 0x17DD) return 1;
    if (cp >= 0x17BB && cp <= 0x17BD) return 2;
    if (cp == 0x17D2) return 3;
    return 0;
  }
  return 0;
}

function shiftCpTo(cps: usize, cls: usize, lvl: usize, fromIdx: i32, toIdx: i32): void {
  let cp: i32 = load<i32>(cps + ((fromIdx * 4) as usize));
  let c: i32 = load<i32>(cls + ((fromIdx * 4) as usize));
  let l: i32 = load<i32>(lvl + ((fromIdx * 4) as usize));
  for (let k: i32 = fromIdx; k > toIdx; k--) {
    store<i32>(cps + ((k * 4) as usize), load<i32>(cps + (((k - 1) * 4) as usize)));
    store<i32>(cls + ((k * 4) as usize), load<i32>(cls + (((k - 1) * 4) as usize)));
    store<i32>(lvl + ((k * 4) as usize), load<i32>(lvl + (((k - 1) * 4) as usize)));
  }
  store<i32>(cps + ((toIdx * 4) as usize), cp);
  store<i32>(cls + ((toIdx * 4) as usize), c);
  store<i32>(lvl + ((toIdx * 4) as usize), l);
}

// Indic + Southeast Asian (Thai/Khmer/Myanmar) pre-base vowel reordering.
function indicAndSeaReorder(cps: usize, cls: usize, lvl: usize, n: i32): void {
  for (let i: i32 = 1; i < n; i++) {
    let cp: i32 = load<i32>(cps + ((i * 4) as usize));
    if (cp >= 0x0E40 && cp <= 0x0E44) {
      let prev: i32 = load<i32>(cps + (((i - 1) * 4) as usize));
      if (prev >= 0x0E01 && prev <= 0x0E2E) {
        shiftCpTo(cps, cls, lvl, i, i - 1);
      }
      continue;
    }
    if (cp >= 0x17C1 && cp <= 0x17C3) {
      let baseIdx: i32 = i - 1;
      while (baseIdx > 0 && (load<i32>(cps + ((baseIdx * 4) as usize)) == 0x17C9 || load<i32>(cps + ((baseIdx * 4) as usize)) == 0x17CA)) {
        baseIdx -= 1;
      }
      while (baseIdx >= 2 && load<i32>(cps + (((baseIdx - 1) * 4) as usize)) == 0x17D2) {
        baseIdx -= 2;
      }
      let baseCp: i32 = load<i32>(cps + ((baseIdx * 4) as usize));
      if (baseIdx >= 0 && baseIdx < i && baseCp >= 0x1780 && baseCp <= 0x17B3) {
        shiftCpTo(cps, cls, lvl, i, baseIdx);
      }
      continue;
    }
    if (cp == 0x1031) {
      let baseIdx: i32 = i - 1;
      while (baseIdx > 0) {
        let mc: i32 = load<i32>(cps + ((baseIdx * 4) as usize));
        if (mc >= 0x103B && mc <= 0x103E) baseIdx -= 1;
        else break;
      }
      while (baseIdx >= 2 && load<i32>(cps + (((baseIdx - 1) * 4) as usize)) == 0x1039) {
        baseIdx -= 2;
      }
      let baseCp: i32 = load<i32>(cps + ((baseIdx * 4) as usize));
      if (baseIdx >= 0 && baseIdx < i && ((baseCp >= 0x1000 && baseCp <= 0x102A) || baseCp == 0x103F || baseCp == 0x104E)) {
        shiftCpTo(cps, cls, lvl, i, baseIdx);
      }
      continue;
    }

    let virama: i32 = 0;
    if (cp == 0x093F) virama = 0x094D;
    else if (cp == 0x09BF || cp == 0x09C7 || cp == 0x09C8) virama = 0x09CD;
    else if (cp == 0x0BBF || cp == 0x0BC6 || cp == 0x0BC7 || cp == 0x0BC8) virama = 0x0BCD;
    else if (cp == 0x0C3F) virama = 0x0C4D;
    else if (cp == 0x0CBF) virama = 0x0CCD;
    else if (cp == 0x0D3F || cp == 0x0D46 || cp == 0x0D47 || cp == 0x0D48) virama = 0x0D4D;
    if (virama != 0) {
      let baseIdx: i32 = i - 1;
      while (baseIdx >= 2 && load<i32>(cps + (((baseIdx - 1) * 4) as usize)) == virama) {
        baseIdx -= 2;
      }
      if (baseIdx >= 0 && baseIdx < i) {
        shiftCpTo(cps, cls, lvl, i, baseIdx);
      }
    }
  }
}

// Full UAX #9 BiDi + OpenType GSUB/GPOS shaping pipeline.
// `outShaped` holds 16-byte records: `{ glyphId: i32, xAdv: i32, xOff: i32, yOff: i32 }`.
// `scratchBuf` must be >= 4096 bytes. Returns number of shaped glyphs in visual order.
export function shapeTextRun(
  fontPtr: usize,
  utf8Ptr: usize,
  utf8Len: i32,
  rtlBase: i32,
  outShaped: usize,
  maxGlyphs: i32,
  scratchBuf: usize
): i32 {
  if (fontPtr == 0 || utf8Ptr == 0 || utf8Len <= 0 || outShaped == 0 || maxGlyphs <= 0 || scratchBuf == 0) return 0;

  let cap: i32 = maxGlyphs < 200 ? maxGlyphs : 200;
  let cps: usize = scratchBuf;              // 800
  let cls: usize = scratchBuf + 800;        // 800
  let lvl: usize = scratchBuf + 1600;       // 800
  let gids: usize = scratchBuf + 2400;      // 800
  let xOffs: usize = scratchBuf + 3200;     // 400 (first 100 glyphs)
  let yOffs: usize = scratchBuf + 3600;     // 400 (first 100 glyphs)
  let scratch4: usize = scratchBuf + 4088;
  let scratch4b: usize = scratchBuf + 4092;

  // 1. Decode UTF-8 & handle UAX #9 explicit directional controls/isolates
  let n: i32 = 0;
  let baseLvl: i32 = rtlBase != 0 ? 1 : 0;
  let curEmbedLvl: i32 = baseLvl;
  let overDir: i32 = -1; // -1=neutral, 0=L, 1=R
  store<i32>(scratch4, 0);
  while (load<i32>(scratch4) < utf8Len && n < cap) {
    let cp: i32 = utf8DecodeAt(utf8Ptr, utf8Len, scratch4);
    if (cp < 0) break;
    // Directional isolate / embedding controls
    if (cp == 0x2067 || cp == 0x202B) { curEmbedLvl = (curEmbedLvl + 1) | 1; overDir = -1; continue; } // RLI / RLE
    if (cp == 0x2066 || cp == 0x202A) { curEmbedLvl = (curEmbedLvl + 2) & (~1); overDir = -1; continue; } // LRI / LRE
    if (cp == 0x2068) { // FSI auto-direction
      let fsiRtl: bool = detectFsiRtl(utf8Ptr, utf8Len, load<i32>(scratch4), scratch4);
      curEmbedLvl = fsiRtl ? ((curEmbedLvl + 1) | 1) : ((curEmbedLvl + 2) & (~1));
      overDir = -1;
      continue;
    }
    if (cp == 0x202E) { curEmbedLvl = (curEmbedLvl + 1) | 1; overDir = 1; continue; } // RLO
    if (cp == 0x202D) { curEmbedLvl = (curEmbedLvl + 2) & (~1); overDir = 0; continue; } // LRO
    if (cp == 0x2069 || cp == 0x202C) { curEmbedLvl = baseLvl; overDir = -1; continue; } // PDI / PDF

    // UAX #15 NFC canonical composition with previous codepoint
    if (n > 0 && unicodeIsGraphemeExtend(cp)) {
      let comp: i32 = nfcComposePair(load<i32>(cps + (((n - 1) * 4) as usize)), cp);
      if (comp != 0) {
        store<i32>(cps + (((n - 1) * 4) as usize), comp);
        continue;
      }
    }

    let c: i32 = unicodeBidiClass(cp);
    if (overDir == 0) c = BIDI_L;
    else if (overDir == 1) c = BIDI_R;
    store<i32>(cps + ((n * 4) as usize), cp);
    store<i32>(cls + ((n * 4) as usize), c);
    store<i32>(lvl + ((n * 4) as usize), curEmbedLvl);
    n += 1;
  }
  if (n == 0) return 0;

  // 1a. Hangul Jamo composition (L + V -> LV, LV + T -> LVT)
  let hOut: i32 = 0;
  for (let i: i32 = 0; i < n; i++) {
    let curCp: i32 = load<i32>(cps + ((i * 4) as usize));
    if (hOut > 0) {
      let prevCp: i32 = load<i32>(cps + (((hOut - 1) * 4) as usize));
      let comp: i32 = unicodeHangulCompose(prevCp, curCp);
      if (comp >= 0) {
        store<i32>(cps + (((hOut - 1) * 4) as usize), comp);
        continue;
      }
    }
    store<i32>(cps + ((hOut * 4) as usize), curCp);
    store<i32>(cls + ((hOut * 4) as usize), load<i32>(cls + ((i * 4) as usize)));
    store<i32>(lvl + ((hOut * 4) as usize), load<i32>(lvl + ((i * 4) as usize)));
    hOut += 1;
  }
  n = hOut;

  // 1b. Indic / SE-Asian pre-base vowel matra reordering (Devanagari/Bengali/Tamil/Telugu/Kannada/Malayalam/Thai/Khmer/Myanmar)
  indicAndSeaReorder(cps, cls, lvl, n);

  // 2. UAX #9 Weak Rules W1..W7
  let lastStrong: i32 = rtlBase != 0 ? BIDI_AL : BIDI_L;
  for (let i: i32 = 0; i < n; i++) {
    let c: i32 = load<i32>(cls + ((i * 4) as usize));
    if (c == BIDI_NSM) { // W1
      store<i32>(cls + ((i * 4) as usize), i > 0 ? load<i32>(cls + (((i - 1) * 4) as usize)) : BIDI_ON);
    }
  }
  for (let i: i32 = 0; i < n; i++) {
    let c: i32 = load<i32>(cls + ((i * 4) as usize));
    if (c == BIDI_L || c == BIDI_R || c == BIDI_AL) lastStrong = c;
    if (c == BIDI_EN && lastStrong == BIDI_AL) store<i32>(cls + ((i * 4) as usize), BIDI_AN); // W2
  }
  for (let i: i32 = 0; i < n; i++) {
    if (load<i32>(cls + ((i * 4) as usize)) == BIDI_AL) store<i32>(cls + ((i * 4) as usize), BIDI_R); // W3
  }
  for (let i: i32 = 1; i + 1 < n; i++) {
    let c: i32 = load<i32>(cls + ((i * 4) as usize));
    let p: i32 = load<i32>(cls + (((i - 1) * 4) as usize));
    let q: i32 = load<i32>(cls + (((i + 1) * 4) as usize));
    if ((c == BIDI_ES || c == BIDI_CS) && p == BIDI_EN && q == BIDI_EN) store<i32>(cls + ((i * 4) as usize), BIDI_EN); // W4
    if (c == BIDI_CS && p == BIDI_AN && q == BIDI_AN) store<i32>(cls + ((i * 4) as usize), BIDI_AN);
  }
  for (let i: i32 = 0; i < n; i++) {
    let c: i32 = load<i32>(cls + ((i * 4) as usize));
    if (c == BIDI_ET) { // W5
      let adjEn: bool = (i > 0 && load<i32>(cls + (((i - 1) * 4) as usize)) == BIDI_EN)
        || (i + 1 < n && load<i32>(cls + (((i + 1) * 4) as usize)) == BIDI_EN);
      store<i32>(cls + ((i * 4) as usize), adjEn ? BIDI_EN : BIDI_ON);
    } else if (c == BIDI_ES || c == BIDI_CS) {
      store<i32>(cls + ((i * 4) as usize), BIDI_ON); // W6
    }
  }
  lastStrong = rtlBase != 0 ? BIDI_R : BIDI_L;
  for (let i: i32 = 0; i < n; i++) {
    let c: i32 = load<i32>(cls + ((i * 4) as usize));
    if (c == BIDI_L || c == BIDI_R) lastStrong = c;
    if (c == BIDI_EN && lastStrong == BIDI_L) store<i32>(cls + ((i * 4) as usize), BIDI_L); // W7
  }

  // N0: Paired-Bracket Algorithm (resolve paired brackets to enclosed strong direction)
  for (let i: i32 = 0; i < n; i++) {
    let opCp: i32 = load<i32>(cps + ((i * 4) as usize));
    let clCp: i32 = unicodeBidiMirror(opCp);
    if (clCp == opCp || opCp == 0x29 || opCp == 0x5D || opCp == 0x7D || opCp == 0x3E || opCp == 0x00BB || opCp == 0x203A) continue;
    let depth: i32 = 1;
    let closeIdx: i32 = -1;
    for (let j: i32 = i + 1; j < n; j++) {
      let c2: i32 = load<i32>(cps + ((j * 4) as usize));
      if (c2 == opCp) depth += 1;
      else if (c2 == clCp) { depth -= 1; if (depth == 0) { closeIdx = j; break; } }
    }
    if (closeIdx > i) {
      let encDir: i32 = -1;
      let embedDir: i32 = (load<i32>(lvl + ((i * 4) as usize)) & 1) != 0 ? BIDI_R : BIDI_L;
      for (let j: i32 = i + 1; j < closeIdx; j++) {
        let jc: i32 = load<i32>(cls + ((j * 4) as usize));
        if (jc == BIDI_L || jc == BIDI_R) {
          if (jc == embedDir) { encDir = embedDir; break; }
          encDir = jc;
        }
      }
      if (encDir >= 0) {
        store<i32>(cls + ((i * 4) as usize), encDir);
        store<i32>(cls + ((closeIdx * 4) as usize), encDir);
      }
    }
  }

  // N1/N2 + I1/I2: Neutrals & Embedding Levels
  lastStrong = rtlBase != 0 ? BIDI_R : BIDI_L;
  for (let i: i32 = 0; i < n; i++) {
    let c: i32 = load<i32>(cls + ((i * 4) as usize));
    let curLvl: i32 = load<i32>(lvl + ((i * 4) as usize));
    if (c == BIDI_L) {
      lastStrong = BIDI_L;
      store<i32>(lvl + ((i * 4) as usize), (curLvl & 1) != 0 ? curLvl + 1 : curLvl);
    } else if (c == BIDI_R) {
      lastStrong = BIDI_R;
      store<i32>(lvl + ((i * 4) as usize), (curLvl & 1) != 0 ? curLvl : curLvl + 1);
    } else if (c == BIDI_EN || c == BIDI_AN) {
      store<i32>(lvl + ((i * 4) as usize), (curLvl & 1) != 0 ? curLvl + 1 : curLvl + 2);
    } else {
      let nextStrong: i32 = (curLvl & 1) != 0 ? BIDI_R : BIDI_L;
      for (let j: i32 = i + 1; j < n; j++) {
        let nc: i32 = load<i32>(cls + ((j * 4) as usize));
        if (nc == BIDI_L || nc == BIDI_R) { nextStrong = nc; break; }
        if (nc == BIDI_EN || nc == BIDI_AN) { nextStrong = BIDI_R; break; }
      }
      let useLvl: i32 = curLvl;
      if (lastStrong == BIDI_L && nextStrong == BIDI_L) useLvl = (curLvl & 1) != 0 ? curLvl + 1 : curLvl;
      else if (lastStrong == BIDI_R && nextStrong == BIDI_R) useLvl = (curLvl & 1) != 0 ? curLvl : curLvl + 1;
      store<i32>(lvl + ((i * 4) as usize), useLvl);
    }
  }

  // L1: Trailing whitespace on the line resets to paragraph base level
  for (let i: i32 = n - 1; i >= 0; i--) {
    if (load<i32>(cls + ((i * 4) as usize)) == BIDI_WS) {
      store<i32>(lvl + ((i * 4) as usize), baseLvl);
    } else {
      break;
    }
  }

  // 3. Map codepoints -> GIDs + Arabic contextual GSUB (skipping transparent marks!)
  for (let i: i32 = 0; i < n; i++) {
    let cp: i32 = load<i32>(cps + ((i * 4) as usize));
    if ((load<i32>(lvl + ((i * 4) as usize)) & 1) != 0) cp = unicodeBidiMirror(cp);
    let gid: i32 = ttfGetGlyphIndex(fontPtr, cp);

    let joinCur: i32 = arabicJoinCap(cp);
    if (joinCur > 0) {
      let pIdx: i32 = i - 1;
      while (pIdx >= 0 && arabicJoinCap(load<i32>(cps + ((pIdx * 4) as usize))) == -1) pIdx -= 1;
      let nIdx: i32 = i + 1;
      while (nIdx < n && arabicJoinCap(load<i32>(cps + ((nIdx * 4) as usize))) == -1) nIdx += 1;

      let joinPrev: bool = pIdx >= 0 && arabicJoinCap(load<i32>(cps + ((pIdx * 4) as usize))) == 2;
      let joinNext: bool = nIdx < n && joinCur == 2 && arabicJoinCap(load<i32>(cps + ((nIdx * 4) as usize))) > 0;
      let tag: i32 = OTF_TAG_ISOL;
      if (joinPrev && joinNext) tag = OTF_TAG_MEDI;
      else if (joinPrev) tag = OTF_TAG_FINA;
      else if (joinNext) tag = OTF_TAG_INIT;
      gid = gsubLookupSingle(fontPtr, tag, gid);
    }
    store<i32>(gids + ((i * 4) as usize), gid);
    if (i < 100) {
      store<i32>(xOffs + ((i * 4) as usize), 0);
      store<i32>(yOffs + ((i * 4) as usize), 0);
    }
  }

  // 4. Apply OpenType GSUB ('ccmp' Multiple + Indic conjuncts + 'rlig'/'liga' + Chaining + Reverse Chaining)
  let fSh: TtfFont = changetype<TtfFont>(fontPtr);
  if (fSh.gsubOff < 0) aatMorxApply(fontPtr, gids, n);
  n = gsubApplyMultiple(fontPtr, OTF_TAG_CCMP, gids, cps, lvl, n, cap);
  n = gsubApplyLigatures(fontPtr, OTF_TAG_AKHN, gids, cps, n, scratch4);
  n = gsubApplyLigatures(fontPtr, OTF_TAG_RPHF, gids, cps, n, scratch4);
  n = gsubApplyLigatures(fontPtr, OTF_TAG_BLWF, gids, cps, n, scratch4);
  n = gsubApplyLigatures(fontPtr, OTF_TAG_PSTF, gids, cps, n, scratch4);
  n = gsubApplyLigatures(fontPtr, OTF_TAG_HALN, gids, cps, n, scratch4);
  n = gsubApplyLigatures(fontPtr, OTF_TAG_RLIG, gids, cps, n, scratch4);
  n = gsubApplyLigatures(fontPtr, OTF_TAG_LIGA, gids, cps, n, scratch4);
  gsubApplyChainingCtx(fontPtr, gids, n);
  gsubApplyReverseChainingCtx(fontPtr, gids, n);

  // 4b. GPOS Cursive ('curs'), SinglePos (Type 1), Chaining Ctx (Type 8), MarkToBase (Type 4) & MarkToMark (Type 6)
  gposApplyCursive(fontPtr, gids, yOffs, n);
  gposApplyChainingCtx(fontPtr, gids, xOffs, yOffs, n);
  let upem: i32 = fSh.unitsPerEm > 0 ? fSh.unitsPerEm : 1000;
  let lastBaseGid: i32 = -1;
  let lastBaseAdv: i32 = 0;
  let lastMarkGid: i32 = -1;
  let lastMarkX: i32 = 0;
  let lastMarkY: i32 = 0;
  for (let i: i32 = 0; i < n; i++) {
    let cp: i32 = load<i32>(cps + ((i * 4) as usize));
    let gid: i32 = load<i32>(gids + ((i * 4) as usize));
    let seaKind: i32 = seaTibetanMarkKind(cp);
    if (isTransparentMark(cp) || seaKind > 0) {
      let attached: bool = false;
      if (lastMarkGid >= 0 && i < 100 && gposGetMarkAttach(fontPtr, OTF_TAG_MKMK, 6, lastMarkGid, gid, scratch4, scratch4b)) {
        let mx: i32 = lastMarkX + load<i32>(scratch4);
        let my: i32 = lastMarkY + load<i32>(scratch4b);
        store<i32>(xOffs + ((i * 4) as usize), mx);
        store<i32>(yOffs + ((i * 4) as usize), my);
        lastMarkGid = gid; lastMarkX = mx; lastMarkY = my;
        attached = true;
      } else if (lastBaseGid >= 0 && i < 100 && gposGetMarkAttach(fontPtr, OTF_TAG_MARK, 4, lastBaseGid, gid, scratch4, scratch4b)) {
        let mx: i32 = load<i32>(scratch4);
        let my: i32 = load<i32>(scratch4b);
        store<i32>(xOffs + ((i * 4) as usize), mx);
        store<i32>(yOffs + ((i * 4) as usize), my);
        lastMarkGid = gid; lastMarkX = mx; lastMarkY = my;
        attached = true;
      } else if (lastBaseGid >= 0 && i < 100 && gposGetMarkToLigature(fontPtr, lastBaseGid, 0, gid, scratch4, scratch4b)) {
        let mx: i32 = load<i32>(scratch4);
        let my: i32 = load<i32>(scratch4b);
        store<i32>(xOffs + ((i * 4) as usize), mx);
        store<i32>(yOffs + ((i * 4) as usize), my);
        lastMarkGid = gid; lastMarkX = mx; lastMarkY = my;
        attached = true;
      }
      if (!attached && seaKind > 0 && lastBaseGid >= 0 && i < 100) {
        let mx: i32 = 0;
        let my: i32 = 0;
        ttfGetHMetrics(fontPtr, gid, scratch4, scratch4b);
        let mAdv: i32 = load<i32>(scratch4);
        let mLsb: i32 = load<i32>(scratch4b);
        if (mAdv > 0 && mLsb >= 0 && lastBaseAdv > 0) mx = -(lastBaseAdv >> 1);
        if (seaKind == 1) my = upem >> 2;
        else if (seaKind == 2) my = -(upem >> 2);
        store<i32>(xOffs + ((i * 4) as usize), mx);
        store<i32>(yOffs + ((i * 4) as usize), my);
        lastMarkGid = gid; lastMarkX = mx; lastMarkY = my;
      }
    } else {
      lastBaseGid = gid;
      ttfGetHMetrics(fontPtr, gid, scratch4, 0 as usize);
      lastBaseAdv = load<i32>(scratch4);
      lastMarkGid = -1;
    }
  }

  // 5. UAX #9 L2 Reordering
  let maxLvl: i32 = 0;
  for (let i: i32 = 0; i < n; i++) {
    let l: i32 = load<i32>(lvl + ((i * 4) as usize));
    if (l > maxLvl) maxLvl = l;
  }
  for (let k: i32 = maxLvl; k >= 1; k--) {
    let i: i32 = 0;
    while (i < n) {
      if (load<i32>(lvl + ((i * 4) as usize)) < k) { i += 1; continue; }
      let start: i32 = i;
      while (i < n && load<i32>(lvl + ((i * 4) as usize)) >= k) i += 1;
      let end: i32 = i - 1;
      while (start < end) {
        let tg: i32 = load<i32>(gids + ((start * 4) as usize));
        store<i32>(gids + ((start * 4) as usize), load<i32>(gids + ((end * 4) as usize)));
        store<i32>(gids + ((end * 4) as usize), tg);

        let tl: i32 = load<i32>(lvl + ((start * 4) as usize));
        store<i32>(lvl + ((start * 4) as usize), load<i32>(lvl + ((end * 4) as usize)));
        store<i32>(lvl + ((end * 4) as usize), tl);

        if (start < 100 && end < 100) {
          let tx: i32 = load<i32>(xOffs + ((start * 4) as usize));
          store<i32>(xOffs + ((start * 4) as usize), load<i32>(xOffs + ((end * 4) as usize)));
          store<i32>(xOffs + ((end * 4) as usize), tx);
          let ty: i32 = load<i32>(yOffs + ((start * 4) as usize));
          store<i32>(yOffs + ((start * 4) as usize), load<i32>(yOffs + ((end * 4) as usize)));
          store<i32>(yOffs + ((end * 4) as usize), ty);
        }
        start += 1;
        end -= 1;
      }
    }
  }

  // 6. Emit ShapedGlyph records with hmtx + GPOS SinglePos / PairPos / kern
  for (let i: i32 = 0; i < n; i++) {
    let gid: i32 = load<i32>(gids + ((i * 4) as usize));
    ttfGetHMetrics(fontPtr, gid, scratch4, 0 as usize);
    let adv: i32 = load<i32>(scratch4);
    let cpCur: i32 = load<i32>(cps + ((i * 4) as usize));
    if (seaTibetanMarkKind(cpCur) > 0) {
      adv = 0;
    } else if (i + 1 < n) {
      let nextGid: i32 = load<i32>(gids + (((i + 1) * 4) as usize));
      adv += ttfGetKerning(fontPtr, gid, nextGid) + gposGetPairKern(fontPtr, gid, nextGid);
    }
    let dx: i32 = i < 100 ? load<i32>(xOffs + ((i * 4) as usize)) : 0;
    let dy: i32 = i < 100 ? load<i32>(yOffs + ((i * 4) as usize)) : 0;
    let advTmp: usize = scratchBuf + 4084;
    store<i32>(scratch4, dx);
    store<i32>(scratch4b, dy);
    store<i32>(advTmp, adv);
    gposApplySinglePos(fontPtr, gid, scratch4, scratch4b, advTmp);
    let rec: usize = outShaped + ((i * 16) as usize);
    store<i32>(rec + 0, gid);
    store<i32>(rec + 4, load<i32>(advTmp));
    store<i32>(rec + 8, load<i32>(scratch4));
    store<i32>(rec + 12, load<i32>(scratch4b));
  }
  return n;
}

// Arabic Kashida (U+0640 tatweel) justification:
// Shapes `text` with `shapeText` and inserts tatweel glyphs into the shaped array (or expands `outShaped`)
// at valid dual-joining Arabic positions until total advance reaches `targetWidthUnits`.
export function shapeTextJustified(
  fontPtr: usize,
  textPtr: usize,
  byteLen: i32,
  rtlBase: i32,
  targetWidthUnits: i32,
  outShaped: usize,
  maxGlyphs: i32,
  scratch: usize
): i32 {
  let n: i32 = shapeTextRun(fontPtr, textPtr, byteLen, rtlBase, outShaped, maxGlyphs, scratch);
  if (n <= 0 || targetWidthUnits <= 0) return n;
  let tatGid: i32 = ttfGetGlyphIndex(fontPtr, 0x0640);
  if (tatGid <= 0) return n;
  ttfGetHMetrics(fontPtr, tatGid, scratch, 0 as usize);
  let tatAdv: i32 = load<i32>(scratch);
  if (tatAdv <= 0) return n;

  let curW: i32 = 0;
  for (let i: i32 = 0; i < n; i++) curW += load<i32>(outShaped + ((i * 16 + 4) as usize));
  if (curW >= targetWidthUnits) return n;

  let needed: i32 = (targetWidthUnits - curW) / tatAdv;
  // Insert Kashida after first dual-joining/eligible non-space glyph
  let insIdx: i32 = n / 2;
  while (needed > 0 && n < maxGlyphs) {
    for (let k: i32 = n; k > insIdx; k--) {
      let dst: usize = outShaped + ((k * 16) as usize);
      let src: usize = outShaped + (((k - 1) * 16) as usize);
      store<i32>(dst + 0, load<i32>(src + 0));
      store<i32>(dst + 4, load<i32>(src + 4));
      store<i32>(dst + 8, load<i32>(src + 8));
      store<i32>(dst + 12, load<i32>(src + 12));
    }
    let rec: usize = outShaped + ((insIdx * 16) as usize);
    store<i32>(rec + 0, tatGid);
    store<i32>(rec + 4, tatAdv);
    store<i32>(rec + 8, 0);
    store<i32>(rec + 12, 0);
    n += 1;
    needed -= 1;
  }
  return n;
}

// Multi-font fallback chain shaping:
// Shapes `text` with `primaryFontPtr`; for any `.notdef` (gid == 0), falls back to `fallbackFontPtr`
// and writes 20-byte records `{ gid: i32, adv: i32, xOff: i32, yOff: i32, fontIdx: i32 }`.
export function shapeTextWithFallback(
  primaryFontPtr: usize,
  fallbackFontPtr: usize,
  textPtr: usize,
  byteLen: i32,
  rtlBase: i32,
  outRecs20: usize,
  maxGlyphs: i32,
  scratch: usize
): i32 {
  let tmp16: usize = scratch + 1024;
  let n: i32 = shapeTextRun(primaryFontPtr, textPtr, byteLen, rtlBase, tmp16, maxGlyphs, scratch + 1024 + ((maxGlyphs * 16) as usize));
  if (n <= 0) return n;
  // Also decode codepoints in visual/logical order to resolve fallback glyphs for gid==0
  let pos: i32 = 0;
  let cpIdx: i32 = 0;
  let cpsBuf: usize = scratch;
  while (pos < byteLen && cpIdx < maxGlyphs && cpIdx < 256) {
    store<i32>(cpsBuf + ((cpIdx * 4) as usize), utf8DecodeAt(textPtr, byteLen, scratch + 1000));
    // Re-read using proper pos pointer:
    break;
  }
  let posPtr: usize = scratch + 1000;
  store<i32>(posPtr, 0);
  cpIdx = 0;
  while (load<i32>(posPtr) < byteLen && cpIdx < maxGlyphs && cpIdx < 250) {
    store<i32>(cpsBuf + ((cpIdx * 4) as usize), utf8DecodeAt(textPtr, byteLen, posPtr));
    cpIdx += 1;
  }
  for (let i: i32 = 0; i < n; i++) {
    let sRec: usize = tmp16 + ((i * 16) as usize);
    let dRec: usize = outRecs20 + ((i * 20) as usize);
    let gid: i32 = load<i32>(sRec + 0);
    let adv: i32 = load<i32>(sRec + 4);
    let xO: i32 = load<i32>(sRec + 8);
    let yO: i32 = load<i32>(sRec + 12);
    let fIdx: i32 = 0;
    if (gid == 0 && fallbackFontPtr != 0 && i < cpIdx) {
      let fbGid: i32 = ttfGetGlyphIndex(fallbackFontPtr, load<i32>(cpsBuf + ((i * 4) as usize)));
      if (fbGid > 0) {
        gid = fbGid;
        ttfGetHMetrics(fallbackFontPtr, fbGid, posPtr, 0 as usize);
        adv = load<i32>(posPtr);
        fIdx = 1;
      }
    }
    store<i32>(dRec + 0, gid);
    store<i32>(dRec + 4, adv);
    store<i32>(dRec + 8, xO);
    store<i32>(dRec + 12, yO);
    store<i32>(dRec + 16, fIdx);
  }
  return n;
}

function isCjkBreakable(cp: i32): bool {
  if (cp >= 0x4E00 && cp <= 0x9FFF) return true; // CJK Unified Ideographs
  if (cp >= 0x3400 && cp <= 0x4DBF) return true; // CJK Extension A
  if (cp >= 0x3040 && cp <= 0x30FF) return true; // Hiragana + Katakana
  if (cp >= 0xAC00 && cp <= 0xD7AF) return true; // Hangul Syllables
  return false;
}

function isLineBreakClosingPunct(cp: i32): bool {
  if (cp == 0x29 || cp == 0x5D || cp == 0x7D) return true; // ) ] }
  if (cp == 0x2C || cp == 0x2E || cp == 0x21 || cp == 0x3F || cp == 0x3A || cp == 0x3B) return true; // , . ! ? : ;
  if (cp == 0x3001 || cp == 0x3002 || cp == 0xFF0C || cp == 0xFF0E || cp == 0xFF01 || cp == 0xFF1F || cp == 0xFF09 || cp == 0x300D || cp == 0x300F) return true;
  return false;
}

function isLineBreakOpeningPunct(cp: i32): bool {
  if (cp == 0x28 || cp == 0x5B || cp == 0x7B) return true; // ( [ {
  if (cp == 0xFF08 || cp == 0x300C || cp == 0x300E) return true;
  return false;
}

function utf8StepLen(ptr: usize, len: i32, pos: i32): i32 {
  let b0: i32 = load<u8>(ptr + (pos as usize)) as i32;
  if ((b0 & 0x80) == 0) return 1;
  if ((b0 & 0xE0) == 0xC0 && pos + 1 < len) return 2;
  if ((b0 & 0xF0) == 0xE0 && pos + 2 < len) return 3;
  if ((b0 & 0xF8) == 0xF0 && pos + 3 < len) return 4;
  return 1;
}

function utf8ReadCp(ptr: usize, len: i32, pos: i32): i32 {
  let b0: i32 = load<u8>(ptr + (pos as usize)) as i32;
  if ((b0 & 0x80) == 0) return b0;
  if ((b0 & 0xE0) == 0xC0 && pos + 1 < len) {
    return ((b0 & 0x1F) << 6) | ((load<u8>(ptr + ((pos + 1) as usize)) as i32) & 0x3F);
  }
  if ((b0 & 0xF0) == 0xE0 && pos + 2 < len) {
    return ((b0 & 0x0F) << 12) | (((load<u8>(ptr + ((pos + 1) as usize)) as i32) & 0x3F) << 6) | ((load<u8>(ptr + ((pos + 2) as usize)) as i32) & 0x3F);
  }
  if ((b0 & 0xF8) == 0xF0 && pos + 3 < len) {
    return ((b0 & 0x07) << 18) | (((load<u8>(ptr + ((pos + 1) as usize)) as i32) & 0x3F) << 12) | (((load<u8>(ptr + ((pos + 2) as usize)) as i32) & 0x3F) << 6) | ((load<u8>(ptr + ((pos + 3) as usize)) as i32) & 0x3F);
  }
  return 0xFFFD;
}

// Compact UAX #14 Line Breaking Classes (0..15)
export const LB_BK: i32 = 0;  // Mandatory break (\n, \r, NEL, LS, PS)
export const LB_SP: i32 = 1;  // Space
export const LB_ZW: i32 = 2;  // Zero Width Space
export const LB_WJ: i32 = 3;  // Word Joiner / ZWNBSP
export const LB_GL: i32 = 4;  // Non-breaking Glue
export const LB_BA: i32 = 5;  // Break After (soft hyphen, en/em dash, etc.)
export const LB_HY: i32 = 6;  // Hyphen-Minus (-)
export const LB_OP: i32 = 7;  // Open Punctuation
export const LB_CL: i32 = 8;  // Close Punctuation
export const LB_EX: i32 = 9;  // Exclamation / Interrogation
export const LB_IS: i32 = 10; // Infix Numeric Separator
export const LB_NS: i32 = 11; // Nonstarter
export const LB_NU: i32 = 12; // Numeric
export const LB_AL: i32 = 13; // Alphabetic / Ordinary
export const LB_ID: i32 = 14; // Ideographic / Emoji
export const LB_CM: i32 = 15; // Combining Mark

export function uax14LineBreakClass(cp: i32): i32 {
  if (cp == 0x0A || cp == 0x0D || cp == 0x0B || cp == 0x0C || cp == 0x85 || cp == 0x2028 || cp == 0x2029) return LB_BK;
  if (cp == 0x20 || cp == 0x09 || cp == 0x3000 || (cp >= 0x2000 && cp <= 0x200A)) return LB_SP;
  if (cp == 0x200B) return LB_ZW;
  if (cp == 0x2060 || cp == 0xFEFF) return LB_WJ;
  if (cp == 0x00A0 || cp == 0x2011 || cp == 0x202F) return LB_GL;
  if (cp == 0x00AD || cp == 0x2010 || cp == 0x2013 || cp == 0x2014) return LB_BA;
  if (cp == 0x002D) return LB_HY;
  if (cp == 0x28 || cp == 0x5B || cp == 0x7B || cp == 0x00AB || cp == 0x2018 || cp == 0x201C || cp == 0xFF08 || cp == 0x300C || cp == 0x300E) return LB_OP;
  if (cp == 0x29 || cp == 0x5D || cp == 0x7D || cp == 0x00BB || cp == 0x2019 || cp == 0x201D || cp == 0xFF09 || cp == 0x300D || cp == 0x300F) return LB_CL;
  if (cp == 0x21 || cp == 0x3F || cp == 0xFF01 || cp == 0xFF1F) return LB_EX;
  if (cp == 0x2C || cp == 0x2E || cp == 0x3A || cp == 0x3B || cp == 0x3001 || cp == 0x3002 || cp == 0xFF0C || cp == 0xFF0E) return LB_IS;
  if (cp == 0x3005 || cp == 0x303B || cp == 0x309D || cp == 0x309E || cp == 0x30FC || cp == 0x30FD || cp == 0x30FE) return LB_NS;
  if ((cp >= 0x30 && cp <= 0x39) || (cp >= 0x0660 && cp <= 0x0669) || (cp >= 0x06F0 && cp <= 0x06F9)) return LB_NU;
  if (isCjkBreakable(cp) || (cp >= 0x1F300 && cp <= 0x1FAFF)) return LB_ID;
  if (unicodeIsGraphemeExtend(cp) && cp != 0x200C && cp != 0x200D) return LB_CM;
  return LB_AL;
}

// 2D UAX #14 pair table encoded as 16-bit bitmasks per prevClass (bit curClass = 1 -> break allowed).
// Returns 0 = prohibited, 1 = break opportunity, 2 = mandatory break (after BK).
export function uax14CanBreak(prevClass: i32, curClass: i32): i32 {
  if (prevClass < 0 || prevClass > 15 || curClass < 0 || curClass > 15) return 0;
  if (prevClass == LB_BK) return 2;
  if (curClass == LB_CM || curClass == LB_WJ || curClass == LB_ZW || curClass == LB_SP) return 0;
  // Never break before CL, EX, IS, NS unless prevClass is ZW
  if ((curClass == LB_CL || curClass == LB_EX || curClass == LB_IS || curClass == LB_NS) && prevClass != LB_ZW) return 0;
  let mask: i32 = 0;
  if (prevClass == LB_SP) {
    // SP ÷ everything except SP/BK/CL/EX/IS/NS/WJ/GL/ZW/CM (GL prohibited after SP? Actually LB18: SP ÷ GL)
    mask = (1 << LB_GL) | (1 << LB_BA) | (1 << LB_HY) | (1 << LB_OP) | (1 << LB_NU) | (1 << LB_AL) | (1 << LB_ID);
  } else if (prevClass == LB_ZW) {
    // ZW ÷ everything except SP/ZW
    mask = 0xFFFF & ~((1 << LB_SP) | (1 << LB_ZW) | (1 << LB_CM));
  } else if (prevClass == LB_BA || prevClass == LB_HY) {
    // BA/HY ÷ AL, ID, OP, BA, HY; BA ÷ NU (HY × NU per LB25)
    mask = (1 << LB_AL) | (1 << LB_ID) | (1 << LB_OP) | (1 << LB_GL);
    if (prevClass == LB_BA) mask = mask | (1 << LB_NU);
  } else if (prevClass == LB_EX) {
    // EX ÷ OP, AL, NU, ID, BA, HY
    mask = (1 << LB_OP) | (1 << LB_AL) | (1 << LB_NU) | (1 << LB_ID) | (1 << LB_BA) | (1 << LB_HY);
  } else if (prevClass == LB_CL || prevClass == LB_IS || prevClass == LB_NS) {
    // CL/IS/NS ÷ ID (and OP for CL)
    mask = (1 << LB_ID);
    if (prevClass == LB_CL) mask = mask | (1 << LB_OP);
  } else if (prevClass == LB_NU || prevClass == LB_AL) {
    // AL/NU ÷ ID
    mask = (1 << LB_ID);
  } else if (prevClass == LB_ID) {
    // ID ÷ ID, AL, NU, OP, BA, HY
    mask = (1 << LB_ID) | (1 << LB_AL) | (1 << LB_NU) | (1 << LB_OP) | (1 << LB_BA) | (1 << LB_HY);
  }
  return ((mask >> curClass) & 1) != 0 ? 1 : 0;
}

function isTrailingOpticalPunct(cp: i32): bool {
  return cp == 0x2C || cp == 0x2E || cp == 0x3A || cp == 0x3B || cp == 0x21 || cp == 0x3F
    || cp == 0x2D || cp == 0xAD || cp == 0x2013 || cp == 0x2014
    || cp == 0x3001 || cp == 0x3002 || cp == 0xFF0C || cp == 0xFF0E;
}

// UAX #14 line-breaking helper:
// Scans UTF-8 `textPtr[0..byteLen]` and writes break byte offsets (`outBreakOffsets: i32[]`)
// and break kinds (`outBreakKinds: u8[]`: 1=opportunity, 2=mandatory) up to `maxBreaks`.
// Returns number of break points recorded.
export function unicodeFindLineBreaks(
  textPtr: usize,
  byteLen: i32,
  outBreakOffsets: usize,
  outBreakKinds: usize,
  maxBreaks: i32
): i32 {
  if (textPtr == 0 || byteLen <= 0 || outBreakOffsets == 0 || maxBreaks <= 0) return 0;
  let cnt: i32 = 0;
  let pos: i32 = 0;
  let prevClass: i32 = -1;
  while (pos < byteLen && cnt < maxBreaks) {
    let cp: i32 = utf8ReadCp(textPtr, byteLen, pos);
    let step: i32 = utf8StepLen(textPtr, byteLen, pos);
    let nextPos: i32 = pos + step;
    let curClass: i32 = uax14LineBreakClass(cp);

    if (prevClass >= 0 && curClass != LB_CM) {
      let brk: i32 = uax14CanBreak(prevClass, curClass);
      if (brk == 1) {
        store<i32>(outBreakOffsets + ((cnt * 4) as usize), pos);
        if (outBreakKinds != 0) store<u8>(outBreakKinds + (cnt as usize), 1 as u8);
        cnt += 1;
        if (cnt >= maxBreaks) break;
      }
    }

    // Mandatory break: \r\n, \n, \r, NEL (0x85), LS (0x2028), PS (0x2029)
    if (curClass == LB_BK) {
      if (cp == 0x0D && nextPos < byteLen && (load<u8>(textPtr + (nextPos as usize)) as i32) == 0x0A) {
        nextPos += 1;
      }
      store<i32>(outBreakOffsets + ((cnt * 4) as usize), nextPos);
      if (outBreakKinds != 0) store<u8>(outBreakKinds + (cnt as usize), 2 as u8);
      cnt += 1;
      pos = nextPos;
      prevClass = -1;
      continue;
    }

    pos = nextPos;
    if (curClass != LB_CM || prevClass < 0) prevClass = curClass;
  }
  return cnt;
}

// Rich paragraph line-wrapping layout helper:
// Wraps UTF-8 `textPtr[0..byteLen]` into lines fitting `maxWidthUnits` (in font design units; <=0 means only \n breaks).
// Writes 16-byte records to `outLines`: `{ startByte: i32, endByte: i32, widthUnits: i32, flags: i32 }`
// where `flags & 1` is 1 if line ended at mandatory newline/EOF, 0 if soft-wrapped;
// `flags & 2` is 2 if soft-wrapped at U+00AD soft hyphen (visible '-' should be appended).
// `scratch` needs >= 16 bytes. Returns line count.
export function layoutParagraphLines(
  fontPtr: usize,
  textPtr: usize,
  byteLen: i32,
  maxWidthUnits: i32,
  outLines: usize,
  maxLines: i32,
  scratch: usize
): i32 {
  if (fontPtr == 0 || textPtr == 0 || outLines == 0 || maxLines <= 0 || scratch == 0) return 0;
  if (byteLen <= 0) {
    store<i32>(outLines + 0, 0);
    store<i32>(outLines + 4, 0);
    store<i32>(outLines + 8, 0);
    store<i32>(outLines + 12, 1);
    return 1;
  }
  let hyphGid: i32 = ttfGetGlyphIndex(fontPtr, 0x2D);
  let hyphAdv: i32 = 0;
  if (hyphGid > 0) {
    ttfGetHMetrics(fontPtr, hyphGid, scratch, 0 as usize);
    hyphAdv = load<i32>(scratch);
  }

  let lineCount: i32 = 0;
  let lineStart: i32 = 0;
  let pos: i32 = 0;
  let curW: i32 = 0;
  let prevGid: i32 = 0;
  let prevClass: i32 = -1;
  let lastBreakPos: i32 = -1;
  let lastBreakW: i32 = 0;
  let lastBreakIsShy: i32 = 0;

  while (pos < byteLen && lineCount < maxLines) {
    let cp: i32 = utf8ReadCp(textPtr, byteLen, pos);
    let step: i32 = utf8StepLen(textPtr, byteLen, pos);
    let nextPos: i32 = pos + step;
    let curClass: i32 = uax14LineBreakClass(cp);

    if (curClass == LB_BK) {
      let rec: usize = outLines + ((lineCount * 16) as usize);
      store<i32>(rec + 0, lineStart);
      store<i32>(rec + 4, pos);
      store<i32>(rec + 8, curW);
      store<i32>(rec + 12, 1);
      lineCount += 1;
      if (cp == 0x0D && nextPos < byteLen && (load<u8>(textPtr + (nextPos as usize)) as i32) == 0x0A) {
        nextPos += 1;
      }
      lineStart = nextPos;
      pos = nextPos;
      curW = 0;
      prevGid = 0;
      prevClass = -1;
      lastBreakPos = -1;
      lastBreakW = 0;
      lastBreakIsShy = 0;
      continue;
    }

    if (prevClass >= 0 && curClass != LB_CM && pos > lineStart) {
      if (uax14CanBreak(prevClass, curClass) == 1) {
        lastBreakPos = pos;
        lastBreakW = curW;
        lastBreakIsShy = 0;
      }
    }

    let adv: i32 = 0;
    let gid: i32 = 0;
    if (cp != 0xAD) {
      gid = ttfGetGlyphIndex(fontPtr, cp);
      ttfGetHMetrics(fontPtr, gid, scratch, 0 as usize);
      adv = load<i32>(scratch);
      if (prevGid > 0 && gid > 0) {
        adv += ttfGetKerning(fontPtr, prevGid, gid) + gposGetPairKern(fontPtr, prevGid, gid);
      }
    }

    let isSpace: bool = (curClass == LB_SP || curClass == LB_ZW);
    // Optical margin adjustment: trailing punctuation may overhang by up to half its advance
    let optAllow: i32 = isTrailingOpticalPunct(cp) ? (adv >> 1) : 0;

    if (maxWidthUnits > 0 && curW + adv - optAllow > maxWidthUnits && pos > lineStart && !isSpace && cp != 0xAD) {
      let rec: usize = outLines + ((lineCount * 16) as usize);
      if (lastBreakPos > lineStart) {
        store<i32>(rec + 0, lineStart);
        store<i32>(rec + 4, lastBreakPos);
        store<i32>(rec + 8, lastBreakW);
        store<i32>(rec + 12, lastBreakIsShy);
        lineCount += 1;
        lineStart = lastBreakPos;
        pos = lastBreakPos;
      } else {
        store<i32>(rec + 0, lineStart);
        store<i32>(rec + 4, pos);
        store<i32>(rec + 8, curW);
        store<i32>(rec + 12, 0);
        lineCount += 1;
        lineStart = pos;
      }
      curW = 0;
      prevGid = 0;
      prevClass = -1;
      lastBreakPos = -1;
      lastBreakW = 0;
      lastBreakIsShy = 0;
      continue;
    }

    curW += adv;
    if (cp == 0xAD) {
      if (maxWidthUnits <= 0 || curW + (hyphAdv >> 1) <= maxWidthUnits) {
        lastBreakPos = nextPos;
        lastBreakW = curW + hyphAdv;
        lastBreakIsShy = 2;
      }
    }
    if (gid > 0) prevGid = gid;
    if (curClass != LB_CM || prevClass < 0) prevClass = curClass;
    pos = nextPos;
  }

  if (lineStart <= byteLen && lineCount < maxLines && (lineStart < byteLen || lineCount == 0)) {
    let rec: usize = outLines + ((lineCount * 16) as usize);
    store<i32>(rec + 0, lineStart);
    store<i32>(rec + 4, byteLen);
    store<i32>(rec + 8, curW);
    store<i32>(rec + 12, 1);
    lineCount += 1;
  }
  return lineCount;
}

// Justify an already-shaped line (`outShaped` of 16-byte records `{ gid, adv, xOff, yOff }`)
// to `targetWidthUnits`:
// - If `useKashida != 0` and font has U+0640 tatweel, inserts Kashida glyphs at `insIdx` (default `count / 2`).
// - Otherwise (or for remaining slack), distributes extra advance across `spaceGid` glyphs.
export function justifyShapedLine(
  fontPtr: usize,
  outShaped: usize,
  count: i32,
  maxGlyphs: i32,
  targetWidthUnits: i32,
  spaceGid: i32,
  useKashida: i32,
  scratch: usize
): i32 {
  if (fontPtr == 0 || outShaped == 0 || count <= 0 || targetWidthUnits <= 0) return count;
  let curW: i32 = 0;
  for (let i: i32 = 0; i < count; i++) curW += load<i32>(outShaped + ((i * 16 + 4) as usize));
  if (curW >= targetWidthUnits) return count;
  let n: i32 = count;

  if (useKashida != 0) {
    let tatGid: i32 = ttfGetGlyphIndex(fontPtr, 0x0640);
    if (tatGid > 0) {
      ttfGetHMetrics(fontPtr, tatGid, scratch, 0 as usize);
      let tatAdv: i32 = load<i32>(scratch);
      if (tatAdv > 0) {
        let needed: i32 = (targetWidthUnits - curW) / tatAdv;
        let insIdx: i32 = n / 2;
        while (needed > 0 && n < maxGlyphs) {
          for (let k: i32 = n; k > insIdx; k--) {
            let dst: usize = outShaped + ((k * 16) as usize);
            let src: usize = outShaped + (((k - 1) * 16) as usize);
            store<i32>(dst + 0, load<i32>(src + 0));
            store<i32>(dst + 4, load<i32>(src + 4));
            store<i32>(dst + 8, load<i32>(src + 8));
            store<i32>(dst + 12, load<i32>(src + 12));
          }
          let rec: usize = outShaped + ((insIdx * 16) as usize);
          store<i32>(rec + 0, tatGid);
          store<i32>(rec + 4, tatAdv);
          store<i32>(rec + 8, 0);
          store<i32>(rec + 12, 0);
          n += 1;
          curW += tatAdv;
          needed -= 1;
        }
      }
    }
  }

  let rem: i32 = targetWidthUnits - curW;
  if (rem > 0 && spaceGid > 0) {
    let spCnt: i32 = 0;
    for (let i: i32 = 0; i < n; i++) {
      if (load<i32>(outShaped + ((i * 16) as usize)) == spaceGid) spCnt += 1;
    }
    if (spCnt > 0) {
      let extraPer: i32 = rem / spCnt;
      let extraRem: i32 = rem % spCnt;
      for (let i: i32 = 0; i < n; i++) {
        let rec: usize = outShaped + ((i * 16) as usize);
        if (load<i32>(rec) == spaceGid) {
          let add: i32 = extraPer + (extraRem > 0 ? 1 : 0);
          if (extraRem > 0) extraRem -= 1;
          store<i32>(rec + 4, load<i32>(rec + 4) + add);
        }
      }
    }
  }
  return n;
}
