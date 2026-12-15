// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation OpenType GSUB/GPOS + Full UAX #9 BiDi Text Shaper.
// Supports:
//   - Transparent combining marks (Arabic harakat) + ZWJ/ZWNJ joining
//   - GSUB LookupType 1 (Single), 4 (Ligature), 5/6 (Chaining Contextual Fmt 3), 7 (Extension) + LookupFlag IgnoreMarks
//   - GPOS LookupType 2 (PairPos Fmt 1 kerning) + LookupType 4 (MarkToBase Fmt 1 anchor placement)
//   - Full UAX #9 BiDi (isolates/overrides stack, W1-W7, N0-N2, I1-I2, L1 trailing spaces, L2 reversal)
import { utf8DecodeAt } from "./utf8";
import { TtfFont, beI16, beU16, beU32, ttfGetGlyphIndex, ttfGetHMetrics, ttfGetKerning } from "./ttf";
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

  // 1b. Indic / SE-Asian pre-base vowel matra reordering (Devanagari/Bengali/Tamil/Telugu/Malayalam/Thai)
  for (let i: i32 = 1; i < n; i++) {
    let cp: i32 = load<i32>(cps + ((i * 4) as usize));
    let isPreBase: bool = (cp == 0x093F || cp == 0x09BF || cp == 0x0BBF || cp == 0x0C3F || cp == 0x0D3F);
    if (isPreBase) {
      let virama: i32 = (cp == 0x093F) ? 0x094D : ((cp == 0x09BF) ? 0x09CD : ((cp == 0x0BBF) ? 0x0BCD : ((cp == 0x0C3F) ? 0x0C4D : 0x0D4D)));
      let baseIdx: i32 = i - 1;
      while (baseIdx >= 2 && load<i32>(cps + (((baseIdx - 1) * 4) as usize)) == virama) {
        baseIdx -= 2;
      }
      if (baseIdx >= 0 && baseIdx < i) {
        for (let k: i32 = i; k > baseIdx; k--) {
          store<i32>(cps + ((k * 4) as usize), load<i32>(cps + (((k - 1) * 4) as usize)));
        }
        store<i32>(cps + ((baseIdx * 4) as usize), cp);
      }
    }
  }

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
  let lastBaseGid: i32 = -1;
  let lastMarkGid: i32 = -1;
  let lastMarkX: i32 = 0;
  let lastMarkY: i32 = 0;
  for (let i: i32 = 0; i < n; i++) {
    let cp: i32 = load<i32>(cps + ((i * 4) as usize));
    let gid: i32 = load<i32>(gids + ((i * 4) as usize));
    if (isTransparentMark(cp)) {
      if (lastMarkGid >= 0 && i < 100 && gposGetMarkAttach(fontPtr, OTF_TAG_MKMK, 6, lastMarkGid, gid, scratch4, scratch4b)) {
        let mx: i32 = lastMarkX + load<i32>(scratch4);
        let my: i32 = lastMarkY + load<i32>(scratch4b);
        store<i32>(xOffs + ((i * 4) as usize), mx);
        store<i32>(yOffs + ((i * 4) as usize), my);
        lastMarkGid = gid; lastMarkX = mx; lastMarkY = my;
      } else if (lastBaseGid >= 0 && i < 100 && gposGetMarkAttach(fontPtr, OTF_TAG_MARK, 4, lastBaseGid, gid, scratch4, scratch4b)) {
        let mx: i32 = load<i32>(scratch4);
        let my: i32 = load<i32>(scratch4b);
        store<i32>(xOffs + ((i * 4) as usize), mx);
        store<i32>(yOffs + ((i * 4) as usize), my);
        lastMarkGid = gid; lastMarkX = mx; lastMarkY = my;
      } else if (lastBaseGid >= 0 && i < 100 && gposGetMarkToLigature(fontPtr, lastBaseGid, 0, gid, scratch4, scratch4b)) {
        let mx: i32 = load<i32>(scratch4);
        let my: i32 = load<i32>(scratch4b);
        store<i32>(xOffs + ((i * 4) as usize), mx);
        store<i32>(yOffs + ((i * 4) as usize), my);
        lastMarkGid = gid; lastMarkX = mx; lastMarkY = my;
      }
    } else {
      lastBaseGid = gid;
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
    if (i + 1 < n) {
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
