// SPDX-License-Identifier: AGPL-3.0-or-later
// Whole-program static escape, alias, and allocation-placement analysis (`passes/alloc-analysis.ms`).
//
// Runs after `monomorphProgram` and before `lowerNewExprs` / `lowerRaii` / `deferLowerProgram`:
//   1. Resolves `@alloc(Stack | Scratch | Arena | Heap | NoRetain)` annotations contextually from `enum Alloc`.
//   2. Builds a closed-world call graph (direct calls, class inheritance, traits/impls, indirect calls, externs).
//   3. Computes fixed-point interprocedural summaries (`paramEscapes`, `retAliasesParam`, `retAllocatesFresh`).
//   4. Classifies every allocation site (`NewExpr`, `alloc`, `allocUninit`, fresh-returning calls) into:
//        - Stack (`__stackAlloc` via `__sp`, target-aware size cutoff, auto-reclaimed on loop/fn exit)
//        - Scratch (auto-managed dual-scratch pool via `defer scratchResetPool`)
//        - Heap + RAII (`Heap_allocate` + `LET_FLAG_HEAP_OWNED` -> `Heap_deallocate` in `raii.ms`)
//        - Arena (default persistent fallback for global/shared/opaque/laundered escapes)
//   5. Verifies `@alloc(...)` assertions (errors on unsafe overrides; lints on redundant/suboptimal overrides).
//   6. Specializes mixed-site fresh-allocating callees (`fn__ms_scratch`) to allocate directly into the caller's
//      scratch pool (pool 1) with zero memory copies.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { printError } from "@modelscript/std/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import {
  AstNode,
  DECL_FLAG_DECLARE,
  DECL_FLAG_EXPORT,
  NodeKind,
  appendChild,
  makeBlock,
  makeCall,
  makeIdent,
  makeIdentView,
  makeInt,
  makeLetView,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import { diagErrorAtFileId, diagFilePathForId, diagWarnAtFileId } from "../diag";
import { cloneAstSubstIdent } from "../elaborate/util";
import {
  TK_ANDAND,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PLUS,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";
import {
  ALLOC_FALLBACK_HEAP,
  ALLOC_FALLBACK_RC,
  getAllocFallback,
  getAutoPlacementEnabled,
  getExplainAlloc,
  getStackAllocLimit,
  getWarnPtrLaunder,
  getWarnRcCycle,
  getWarnRedundantStackGuard,
} from "./alloc-config";
import { inferExprTypeNode } from "./monomorph";

// Placement tier constants matching `enum Alloc` in `@modelscript/std/mem/arena`.
export const ALLOC_TIER_UNSET: i32 = 0;
export const ALLOC_TIER_STACK: i32 = 1;
export const ALLOC_TIER_SCRATCH: i32 = 2;
export const ALLOC_TIER_ARENA: i32 = 3;
export const ALLOC_TIER_HEAP: i32 = 4;
export const ALLOC_TIER_NORETAIN: i32 = 5;
export const ALLOC_TIER_SCRATCH_B: i32 = 6; // Dual-scratch pool 1 (caller-frame return region)
export const ALLOC_TIER_STACK_BUF_A: i32 = 7; // Stack header + ByteBuffer backing buffer in scratch pool 0
export const ALLOC_TIER_STACK_BUF_B: i32 = 8; // Stack header + ByteBuffer backing buffer in scratch pool 1
export const ALLOC_TIER_RC: i32 = 9; // Intrusive refcounted heap (`rcAlloc` / `rcRelease`)

// Bit flags set on `NodeKind.Let.op` for RAII cleanup in `raii.ms`.
export const LET_FLAG_HEAP_OWNED: i32 = 4;
export const LET_FLAG_RC_OWNED: i32 = 8;
export const LET_FLAG_ESCAPES: i32 = 16;

// Escape reason codes for diagnostics and `--explain-alloc`.
const ESC_NONE: i32 = 0;
const ESC_RETURN: i32 = 1;
const ESC_GLOBAL: i32 = 2;
const ESC_FIELD: i32 = 3;
const ESC_PTR_STORE: i32 = 4;
const ESC_CALL: i32 = 5;
const ESC_EXTERN: i32 = 6;
const ESC_PTR_LAUNDER: i32 = 7;
const ESC_LOOP_OUTER: i32 = 8;
const ESC_INDIRECT: i32 = 9;
const ESC_EXPORT_RET: i32 = 10;
const ESC_CONSTRUCTOR: i32 = 11;
const ESC_REASSIGNED: i32 = 12;

const MAX_TRACKED_PARAMS: i32 = 30;
const MAX_LOCALS_PER_FN: i32 = 512;
const MAX_SITES_PER_FN: i32 = 256;
const MAX_FN_COUNT: i32 = 4096;
const MAX_SUBTYPE_EDGES: i32 = 2048;
const MAX_SPECIALIZE_CLONES: i32 = 256;
const MAX_CLONE_BODY_STMTS: i32 = 80;

// Allocation site kinds
const SITE_NEW_EXPR: i32 = 1;
const SITE_ALLOC_CALL: i32 = 2;
const SITE_FRESH_CALL: i32 = 3;

function tierNameStr(tier: i32): u8* {
  if (tier == ALLOC_TIER_STACK || tier == ALLOC_TIER_STACK_BUF_A || tier == ALLOC_TIER_STACK_BUF_B) return "Stack" as u8*;
  if (tier == ALLOC_TIER_SCRATCH || tier == ALLOC_TIER_SCRATCH_B) return "Scratch" as u8*;
  if (tier == ALLOC_TIER_ARENA) return "Arena" as u8*;
  if (tier == ALLOC_TIER_HEAP) return "Heap" as u8*;
  if (tier == ALLOC_TIER_RC) return "Rc" as u8*;
  if (tier == ALLOC_TIER_NORETAIN) return "NoRetain" as u8*;
  return "Unknown" as u8*;
}

function escapeReasonStr(reason: i32): u8* {
  if (reason == ESC_NONE) return "non-escaping local" as u8*;
  if (reason == ESC_RETURN) return "returned from function" as u8*;
  if (reason == ESC_GLOBAL) return "stored in global" as u8*;
  if (reason == ESC_FIELD) return "stored in escaping object field" as u8*;
  if (reason == ESC_PTR_STORE) return "stored through pointer" as u8*;
  if (reason == ESC_CALL) return "passed to retaining callee" as u8*;
  if (reason == ESC_EXTERN) return "passed to unannotated extern" as u8*;
  if (reason == ESC_PTR_LAUNDER) return "pointer cast to usize stored in memory" as u8*;
  if (reason == ESC_LOOP_OUTER) return "escapes loop iteration into outer binding" as u8*;
  if (reason == ESC_INDIRECT) return "passed to indirect/unknown callee" as u8*;
  if (reason == ESC_EXPORT_RET) return "returned from exported/address-taken function" as u8*;
  if (reason == ESC_CONSTRUCTOR) return "retained by constructor" as u8*;
  if (reason == ESC_REASSIGNED) return "reassigned across multiple lifetimes" as u8*;
  return "conservative escape" as u8*;
}

function svEqLit(sv: StringView, lit: u8*, litLen: i32): bool {
  return sv.len == (litLen as isize) && bytesSliceEqual(sv.data as usize, sv.len as i32, lit as usize, litLen);
}

function nodeNameEq(n: AstNode, lit: u8*, litLen: i32): bool {
  return n.nameLen == litLen && bytesSliceEqual(n.namePtr, n.nameLen, lit as usize, litLen);
}

function makeJoinedName(a: StringView, suffix: u8*, suffixLen: i32): StringView {
  let b = new ByteBuffer(a.len + (suffixLen as isize) + 1);
  b.writeView(a);
  b.writeBytes(suffix, suffixLen as isize);
  b.writeByte(0);
  return StringView.fromBytes(b.data, a.len + (suffixLen as isize));
}

function makeMethodName(typeName: StringView, methodName: StringView): StringView {
  let b = new ByteBuffer(typeName.len + 1 + methodName.len + 1);
  b.writeView(typeName);
  b.writeByte(95); // '_'
  b.writeView(methodName);
  b.writeByte(0);
  return StringView.fromBytes(b.data, typeName.len + 1 + methodName.len);
}

class AllocAnnParseResult {
  tier: i32;
  annNode: AstNode?;

  constructor(tier: i32, annNode: AstNode?) {
    this.tier = tier;
    this.annNode = annNode;
  }
}

// Parse `@alloc(...)` from a linked list of `NodeKind.Annotation` nodes.
// Resolves both contextual bare variants (`@alloc(Stack)`) and qualified (`@alloc(Alloc.Stack)`).
// Returns ALLOC_TIER_UNSET if no `@alloc` annotation is present, or -1 if an error was emitted.
function parseAllocAnnotation(annHead: AstNode?, isFnTarget: bool): AllocAnnParseResult {
  let cur = annHead;
  let result = ALLOC_TIER_UNSET;
  let annNode: AstNode? = null;
  let seen = 0;
  while (cur != null) {
    let an = cur;
    if (an.kind == NodeKind.Annotation && nodeNameEq(an, "alloc" as u8*, 5)) {
      annNode = an;
      if (seen > 0) {
        diagErrorAtFileId(an.fileId, an.line, an.col, StringView.fromCString("duplicate @alloc annotation" as usize));
        return new AllocAnnParseResult(-1, annNode);
      }
      seen = 1;
      let arg = an.firstChild;
      if (arg == null || arg.next != null) {
        diagErrorAtFileId(
          an.fileId,
          an.line,
          an.col,
          StringView.fromCString("@alloc expects exactly one Alloc variant (Stack, Scratch, Arena, Heap, or NoRetain)" as usize)
        );
        return new AllocAnnParseResult(-1, annNode);
      }
      let variant = StringView.new(0, 0);
      if (arg.kind == NodeKind.Ident) {
        variant = arg.nameView();
      } else if (arg.kind == NodeKind.Member) {
        let lhs = arg.left;
        if (lhs != null && lhs.kind == NodeKind.Ident && nodeNameEq(lhs, "Alloc" as u8*, 5)) {
          variant = arg.nameView();
        } else {
          diagErrorAtFileId(
            arg.fileId if arg.fileId > 0 else an.fileId,
            arg.line if arg.line > 0 else an.line,
            arg.col if arg.col > 0 else an.col,
            StringView.fromCString("invalid @alloc argument; expected Alloc.<Variant> or bare variant name" as usize)
          );
          return new AllocAnnParseResult(-1, annNode);
        }
      } else {
        diagErrorAtFileId(
          an.fileId,
          an.line,
          an.col,
          StringView.fromCString("invalid @alloc argument; expected Alloc enum variant (Stack, Scratch, Arena, Heap, or NoRetain)" as usize)
        );
        return new AllocAnnParseResult(-1, annNode);
      }

      if (svEqLit(variant, "Stack" as u8*, 5)) result = ALLOC_TIER_STACK;
      else if (svEqLit(variant, "Scratch" as u8*, 7)) result = ALLOC_TIER_SCRATCH;
      else if (svEqLit(variant, "Arena" as u8*, 5)) result = ALLOC_TIER_ARENA;
      else if (svEqLit(variant, "Heap" as u8*, 4)) result = ALLOC_TIER_HEAP;
      else if (svEqLit(variant, "NoRetain" as u8*, 8)) result = ALLOC_TIER_NORETAIN;
      else {
        let mb = new ByteBuffer(128);
        mb.writeString("unknown Alloc variant '" as u8*);
        mb.writeView(variant);
        mb.writeString("'; expected Stack, Scratch, Arena, Heap, or NoRetain" as u8*);
        diagErrorAtFileId(an.fileId, an.line, an.col, mb.toView());
        return new AllocAnnParseResult(-1, annNode);
      }

      if (isFnTarget && result != ALLOC_TIER_NORETAIN) {
        let mb = new ByteBuffer(128);
        mb.writeString("@alloc(" as u8*);
        mb.writeString(tierNameStr(result));
        mb.writeString(") is only valid on variable bindings; use @alloc(NoRetain) on functions" as u8*);
        diagErrorAtFileId(an.fileId, an.line, an.col, mb.toView());
        return new AllocAnnParseResult(-1, annNode);
      }
      if (!isFnTarget && result == ALLOC_TIER_NORETAIN) {
        diagErrorAtFileId(
          an.fileId,
          an.line,
          an.col,
          StringView.fromCString("@alloc(NoRetain) is only valid on functions, not variable bindings" as usize)
        );
        return new AllocAnnParseResult(-1, annNode);
      }
    }
    cur = an.next;
  }
  return new AllocAnnParseResult(result, annNode);
}

class StructSizeEntry {
  namePtr: usize;
  nameLen: i32;
  byteSize: i32;
  isClass: i32;
  isRefStruct: i32;
  hasDtor: i32;
  isScoped: i32;
  declNode: AstNode?;
  next: StructSizeEntry?;
}

class GlobalNameEntry {
  namePtr: usize;
  nameLen: i32;
  next: GlobalNameEntry?;
}

class SubtypeEdge {
  parentPtr: usize;
  parentLen: i32;
  childPtr: usize;
  childLen: i32;
}

class LoopPoolMark {
  loopNode: AstNode;
  poolId: i32;
  next: LoopPoolMark?;
}

class RcCycleEdge {
  toIdx: i32;
  next: RcCycleEdge?;
}

class AllocSite {
  id: i32;
  kind: i32; // SITE_NEW_EXPR | SITE_ALLOC_CALL | SITE_FRESH_CALL
  node: AstNode;
  letNode: AstNode?; // enclosing Let binding, if direct initializer
  loopNode: AstNode?; // innermost enclosing While/For loop, if inside loop
  loopDepth: i32;
  knownSize: i32; // > 0 if compile-time known byte size, -1 if dynamic
  explicitTier: i32; // from `@alloc(...)` on `letNode`
  explicitAnnNode: AstNode?;
  escapesReturn: i32;
  escapesPersistent: i32;
  escapesLoopOuter: i32;
  isReassigned: i32;
  escapeReason: i32;
  escapeLine: i32;
  escapeFileId: i32;
  inferredTier: i32;
  finalTier: i32;
  targetFnIdx: i32; // for SITE_FRESH_CALL: callee FnSummary index
  next: AllocSite?;
}

class LocalSlot {
  namePtr: usize;
  nameLen: i32;
  typeNamePtr: usize;
  typeNameLen: i32;
  scopeLoopDepth: i32;
  isParam: i32;
  paramIdx: i32;
  declNode: AstNode?;
  paramMask: u32; // bitmask of parameters this local may alias
  siteIdx: i32; // >= 0 if uniquely aliases a single AllocSite in this fn, -2 if multi/merged, -1 if none
  siteMask: u32; // bitmask of AllocSite indices (0..31) flowing into this local
  isPtrDerivedUsize: i32;
  isGlobalOrStatic: i32;
  isReassigned: i32;
  explicitTier: i32;
  escapesReturn: i32;
  escapesPersistent: i32;
}

class FnSummary {
  idx: i32;
  node: AstNode;
  namePtr: usize;
  nameLen: i32;
  isExtern: i32;
  isExport: i32;
  isAddressTaken: i32;
  isAllocatorInternal: i32;
  isScratchClone: i32;
  hasNoRetainAnn: i32;
  noRetainAnnNode: AstNode?;
  paramCount: i32;
  paramNamePtrs: usize; // usize[MAX_TRACKED_PARAMS]
  paramNameLens: usize; // i32[MAX_TRACKED_PARAMS]
  paramEscapes: u32;
  paramEscapeLines: usize; // i32[MAX_TRACKED_PARAMS]
  paramEscapeReasons: usize; // i32[MAX_TRACKED_PARAMS]
  retAliasesParam: u32;
  retAllocatesFresh: i32;
  retFreshSiteCount: i32;
  retFreshSite: AllocSite?;
  retFreshSiteNode: AstNode?;
  retTypeNamePtr: usize;
  retTypeNameLen: i32;
  retEscapesGlobal: i32;
  bodyStmtCount: i32;
  isRecursive: i32;
  hasManualScratch: i32;
  usesPool0Auto: i32;
  usesPool1Auto: i32;
  scratchCloneIdx: i32; // index of `fn__ms_scratch` clone, or -1
  poolCloneIdx: i32; // index of `fn__ms_pool(..., __allocPool: i32)` clone, or -1
  sitesHead: AllocSite?;
  sitesTail: AllocSite?;
  siteCount: i32;
}

// Value provenance returned by expression analysis
class ExprProv {
  paramMask: u32;
  siteIdx: i32; // -1 = none, >= 0 = unique site, -2 = multiple
  siteMask: u32;
  isPtrDerivedUsize: i32;
  isGlobalOrStatic: i32;
  isLocalObj: i32;
  localIdx: i32;
  typeNamePtr: usize;
  typeNameLen: i32;
}

function makeEmptyProv(): ExprProv {
  return ExprProv {
    paramMask: 0 as u32,
    siteIdx: -1,
    siteMask: 0 as u32,
    isPtrDerivedUsize: 0,
    isGlobalOrStatic: 0,
    isLocalObj: 0,
    localIdx: -1,
    typeNamePtr: 0,
    typeNameLen: 0,
  };
}

function mergeProv(a: ExprProv, b: ExprProv): ExprProv {
  let out = makeEmptyProv();
  out.paramMask = a.paramMask | b.paramMask;
  out.siteMask = a.siteMask | b.siteMask;
  out.isPtrDerivedUsize = 1 if (a.isPtrDerivedUsize != 0 || b.isPtrDerivedUsize != 0) else 0;
  out.isGlobalOrStatic = 1 if (a.isGlobalOrStatic != 0 || b.isGlobalOrStatic != 0) else 0;
  if (a.typeNameLen > 0) {
    out.typeNamePtr = a.typeNamePtr;
    out.typeNameLen = a.typeNameLen;
  } else if (b.typeNameLen > 0) {
    out.typeNamePtr = b.typeNamePtr;
    out.typeNameLen = b.typeNameLen;
  }
  if (a.siteIdx == -1) out.siteIdx = b.siteIdx;
  else if (b.siteIdx == -1) out.siteIdx = a.siteIdx;
  else if (a.siteIdx == b.siteIdx) out.siteIdx = a.siteIdx;
  else out.siteIdx = -2;
  return out;
}

class AllocAnalysisPass {
  private prog: AstNode;
  private fns: usize; // FnSummary[MAX_FN_COUNT] pointer array
  private fnCount: i32;
  private structsHead: StructSizeEntry?;
  private globalsHead: GlobalNameEntry?;
  private subtypes: usize; // SubtypeEdge[MAX_SUBTYPE_EDGES] pointer array
  private subtypeCount: i32;
  private hasHeapRuntime: i32;
  private hasRcRuntime: i32;
  private hasRcSetRawDtor: i32;
  private hasScratchRuntime: i32;
  private hasAllocInPoolRuntime: i32;
  private markCounter: i32;
  private cloneCount: i32;
  private rcTmpCounter: i32;
  private checkingScoped: i32;

  // Per-function scratch analysis state
  private locals: usize; // LocalSlot[MAX_LOCALS_PER_FN] pointer array
  private localCount: i32;
  private sitesArr: usize; // AllocSite[MAX_SITES_PER_FN] pointer array
  private curFn: FnSummary?;
  private curLoopDepth: i32;
  private curLoopNode: AstNode?;
  private collectingSites: i32;
  private changed: i32;

  // Output slots for `checkBuiltinSummary` / `queryClosedWorldCallee` (avoids per-call scratchAlloc boxes)
  private qBuiltinRetAlias: u32;
  private qParamEscapes: u32;
  private qRetAliasesParam: u32;
  private qRetFresh: i32;
  private qIsExtern: i32;
  private qPrimaryFnIdx: i32;
  private qHasManualScratch: i32;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.fns = alloc((MAX_FN_COUNT * 8) as usize);
    this.fnCount = 0;
    this.structsHead = null;
    this.globalsHead = null;
    this.subtypes = alloc((MAX_SUBTYPE_EDGES * 8) as usize);
    this.subtypeCount = 0;
    this.hasHeapRuntime = 0;
    this.hasRcRuntime = 0;
    this.hasRcSetRawDtor = 0;
    this.hasScratchRuntime = 0;
    this.hasAllocInPoolRuntime = 0;
    this.markCounter = 0;
    this.cloneCount = 0;
    this.rcTmpCounter = 0;
    this.checkingScoped = 0;
    this.locals = alloc((MAX_LOCALS_PER_FN * 8) as usize);
    this.localCount = 0;
    this.sitesArr = alloc((MAX_SITES_PER_FN * 8) as usize);
    this.curFn = null;
    this.curLoopDepth = 0;
    this.curLoopNode = null;
    this.collectingSites = 0;
    this.changed = 0;
    this.qBuiltinRetAlias = 0 as u32;
    this.qParamEscapes = 0 as u32;
    this.qRetAliasesParam = 0 as u32;
    this.qRetFresh = 0;
    this.qIsExtern = 0;
    this.qPrimaryFnIdx = -1;
    this.qHasManualScratch = 0;
  }

  private getFn(idx: i32): FnSummary {
    return ((this.fns as usize*)[idx]) as FnSummary;
  }

  private setFn(idx: i32, f: FnSummary): void {
    (this.fns as usize*)[idx] = f as usize;
  }

  private getLocal(idx: i32): LocalSlot {
    return ((this.locals as usize*)[idx]) as LocalSlot;
  }

  private setLocal(idx: i32, l: LocalSlot): void {
    (this.locals as usize*)[idx] = l as usize;
  }

  private getSite(idx: i32): AllocSite {
    return ((this.sitesArr as usize*)[idx]) as AllocSite;
  }

  private setSite(idx: i32, s: AllocSite): void {
    (this.sitesArr as usize*)[idx] = s as usize;
  }

  private findFnIdx(namePtr: usize, nameLen: i32): i32 {
    let i = 0;
    while (i < this.fnCount) {
      let f = this.getFn(i);
      if (f.nameLen == nameLen && bytesSliceEqual(f.namePtr, f.nameLen, namePtr, nameLen)) {
        return i;
      }
      i += 1;
    }
    return -1;
  }

  private findFnIdxView(sv: StringView): i32 {
    return this.findFnIdx(sv.data as usize, sv.len as i32);
  }

  private isGlobalName(namePtr: usize, nameLen: i32): bool {
    let cur = this.globalsHead;
    while (cur != null) {
      let g = cur;
      if (g.nameLen == nameLen && bytesSliceEqual(g.namePtr, g.nameLen, namePtr, nameLen)) return true;
      cur = g.next;
    }
    return false;
  }

  private findStructEntry(namePtr: usize, nameLen: i32): StructSizeEntry? {
    let cur = this.structsHead;
    while (cur != null) {
      let e = cur;
      if (e.nameLen == nameLen && bytesSliceEqual(e.namePtr, e.nameLen, namePtr, nameLen)) return e;
      cur = e.next;
    }
    return null;
  }

  private estimateFieldSize(tyNode: AstNode?): i32 {
    if (tyNode == null) return 8;
    if (tyNode.kind == NodeKind.TypeNamed) {
      if (nodeNameEq(tyNode, "f64" as u8*, 3) || nodeNameEq(tyNode, "i64" as u8*, 3) || nodeNameEq(tyNode, "u64" as u8*, 3)) {
        return 8;
      }
      if (nodeNameEq(tyNode, "u8" as u8*, 2) || nodeNameEq(tyNode, "i8" as u8*, 2) || nodeNameEq(tyNode, "bool" as u8*, 4)) {
        return 4;
      }
      if (nodeNameEq(tyNode, "StringView" as u8*, 10)) return 8;
    }
    return 4;
  }

  private stripModuleManglePrefix(sv: StringView): StringView {
    if (sv.len >= 4 && sv.data[0] == 95u8 && sv.data[1] == 109u8) { // "_m"
      let i: isize = 2;
      while (i < sv.len && sv.data[i] >= 48u8 && sv.data[i] <= 57u8) i += 1;
      if (i > 2 && i < sv.len && sv.data[i] == 95u8) {
        return sv.slice(i + 1, sv.len);
      }
    }
    return sv;
  }

  private isAllocatorInternalName(rawSv: StringView): bool {
    let sv = this.stripModuleManglePrefix(rawSv);
    return (
      svEqLit(sv, "alloc" as u8*, 5) ||
      svEqLit(sv, "allocUninit" as u8*, 11) ||
      svEqLit(sv, "allocInPool" as u8*, 11) ||
      svEqLit(sv, "allocInPoolUninit" as u8*, 17) ||
      svEqLit(sv, "allocAligned" as u8*, 12) ||
      svEqLit(sv, "arenaInit" as u8*, 9) ||
      svEqLit(sv, "arenaMark" as u8*, 9) ||
      svEqLit(sv, "arenaReset" as u8*, 10) ||
      svEqLit(sv, "arenaAllocatedBytes" as u8*, 19) ||
      svEqLit(sv, "scratchMark" as u8*, 11) ||
      svEqLit(sv, "scratchAlloc" as u8*, 12) ||
      svEqLit(sv, "scratchAllocUninit" as u8*, 18) ||
      svEqLit(sv, "scratchReset" as u8*, 12) ||
      svEqLit(sv, "scratchMarkPool" as u8*, 15) ||
      svEqLit(sv, "scratchAllocPool" as u8*, 16) ||
      svEqLit(sv, "scratchAllocPoolUninit" as u8*, 22) ||
      svEqLit(sv, "scratchResetPool" as u8*, 16) ||
      svEqLit(sv, "scratchAllocatedBytes" as u8*, 21) ||
      svEqLit(sv, "poolCreate" as u8*, 10) ||
      svEqLit(sv, "poolAllocSlow" as u8*, 13) ||
      svEqLit(sv, "poolReset" as u8*, 9) ||
      svEqLit(sv, "getScratchPool" as u8*, 14) ||
      svEqLit(sv, "Arena_allocate" as u8*, 14) ||
      svEqLit(sv, "Scratch_allocate" as u8*, 16) ||
      svEqLit(sv, "Heap_allocate" as u8*, 13) ||
      svEqLit(sv, "Heap_deallocate" as u8*, 15) ||
      svEqLit(sv, "rcAlloc" as u8*, 7) ||
      svEqLit(sv, "rcAllocDtor" as u8*, 11) ||
      svEqLit(sv, "rcSetRawDtor" as u8*, 12) ||
      svEqLit(sv, "rcRetain" as u8*, 8) ||
      svEqLit(sv, "rcRelease" as u8*, 9) ||
      svEqLit(sv, "rcStrongCount" as u8*, 13) ||
      svEqLit(sv, "rcWeakCount" as u8*, 11) ||
      svEqLit(sv, "rcWeakRetain" as u8*, 12) ||
      svEqLit(sv, "rcWeakRelease" as u8*, 13) ||
      svEqLit(sv, "rcWeakUpgrade" as u8*, 13) ||
      svEqLit(sv, "invokeRcDtor" as u8*, 12) ||
      svEqLit(sv, "ByteBuffer_allocBuf" as u8*, 19) ||
      svEqLit(sv, "ByteBuffer_initWithPool" as u8*, 23) ||
      sv.startsWith(StringView.fromCString("HeapAllocator_" as usize)) ||
      sv.startsWith(StringView.fromCString("ArenaAllocator_" as usize))
    );
  }

  private countStmts(n: AstNode?, depth: i32): i32 {
    if (n == null || depth > 64) return 0;
    let c = 1;
    let k = n.kind;
    if (k == NodeKind.Block) {
      let ch = n.firstChild;
      while (ch != null) {
        c += this.countStmts(ch, depth + 1);
        ch = ch.next;
      }
    } else if (k == NodeKind.If) {
      c += this.countStmts(n.right, depth + 1);
      c += this.countStmts(n.extra, depth + 1);
    } else if (k == NodeKind.While) {
      c += this.countStmts(n.right, depth + 1);
    } else if (k == NodeKind.For) {
      c += this.countStmts(n.firstChild, depth + 1);
    }
    return c;
  }

  // Phase 1: Index all functions, globals, structs/classes, subtype edges, and parse `@alloc(...)` on top-level decls.
  private indexProgram(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.GlobalLet) {
        let g = GlobalNameEntry { namePtr: d.namePtr, nameLen: d.nameLen, next: this.globalsHead };
        this.globalsHead = g;
        // Validate `@alloc(...)` on global `let` if present
        let gAnn = parseAllocAnnotation(d.extra, false);
        let gTier = gAnn.tier;
        if (gTier == ALLOC_TIER_STACK || gTier == ALLOC_TIER_SCRATCH) {
          let an = gAnn.annNode;
          let errFileId = d.fileId;
          let errLine = d.line;
          let errCol = d.col;
          if (an != null) {
            if (an.fileId > 0) errFileId = an.fileId;
            if (an.line > 0) errLine = an.line;
            if (an.col > 0) errCol = an.col;
          }
          let mb = new ByteBuffer(128);
          mb.writeString("cannot place global '" as u8*);
          mb.writeView(d.nameView());
          mb.writeString("' in " as u8*);
          mb.writeString(tierNameStr(gTier));
          mb.writeString(": globals have program lifetime" as u8*);
          diagErrorAtFileId(errFileId, errLine, errCol, mb.toView());
        }
      } else if (d.kind == NodeKind.Struct || d.kind == NodeKind.Class) {
        let sz = 0;
        let f = d.firstChild;
        while (f != null) {
          if (f.kind == NodeKind.Field) {
            sz += this.estimateFieldSize(f.typeNode);
          }
          f = f.next;
        }
        if (sz < 8) sz = 8;
        let isRef = 0;
        let isScoped = 0;
        let a = d.extra;
        while (a != null) {
          if (a.kind == NodeKind.Annotation) {
            if (d.kind == NodeKind.Struct && nodeNameEq(a, "reference" as u8*, 9)) {
              isRef = 1;
            } else if (nodeNameEq(a, "scoped" as u8*, 6)) {
              isScoped = 1;
            }
          }
          a = a.next;
        }
        let ta = d.typeNode;
        while (ta != null) {
          if (ta.kind == NodeKind.Annotation && nodeNameEq(ta, "scoped" as u8*, 6)) {
            isScoped = 1;
          }
          ta = ta.next;
        }
        let se = StructSizeEntry {
          namePtr: d.namePtr,
          nameLen: d.nameLen,
          byteSize: sz,
          isClass: 1 if d.kind == NodeKind.Class else 0,
          isRefStruct: isRef,
          hasDtor: 0,
          isScoped: isScoped,
          declNode: d,
          next: this.structsHead,
        };
        this.structsHead = se;

        // Class inheritance edge: `sub extends base`
        if (d.kind == NodeKind.Class) {
          let baseTy = d.right;
          if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.nameLen > 0) {
            this.addSubtypeEdge(baseTy.namePtr, baseTy.nameLen, d.namePtr, d.nameLen);
          }
        }
        // `implements` trait edges
        let trTy = d.typeNode;
        while (trTy != null) {
          if (trTy.kind == NodeKind.TypeNamed && trTy.nameLen > 0) {
            this.addSubtypeEdge(trTy.namePtr, trTy.nameLen, d.namePtr, d.nameLen);
          }
          trTy = trTy.next;
        }
      } else if (d.kind == NodeKind.Impl && d.nameLen > 0) {
        let tyNode = d.typeNode;
        if (tyNode != null && tyNode.kind == NodeKind.TypeNamed && tyNode.nameLen > 0) {
          this.addSubtypeEdge(d.namePtr, d.nameLen, tyNode.namePtr, tyNode.nameLen);
        }
      } else if (d.kind == NodeKind.Fn) {
        if (this.fnCount < MAX_FN_COUNT) {
          let f = new FnSummary();
          f.idx = this.fnCount;
          f.node = d;
          f.namePtr = d.namePtr;
          f.nameLen = d.nameLen;
          f.isExtern = 1 if ((d.op & DECL_FLAG_DECLARE) != 0 || d.right == null) else 0;
          f.isExport = 1 if (d.op & DECL_FLAG_EXPORT) != 0 else 0;
          f.isAddressTaken = 0;
          f.isAllocatorInternal = 1 if this.isAllocatorInternalName(d.nameView()) else 0;
          f.isScratchClone = 0;
          f.paramNamePtrs = alloc((MAX_TRACKED_PARAMS * 8) as usize);
          f.paramNameLens = alloc((MAX_TRACKED_PARAMS * 4) as usize);
          f.paramEscapeLines = alloc((MAX_TRACKED_PARAMS * 4) as usize);
          f.paramEscapeReasons = alloc((MAX_TRACKED_PARAMS * 4) as usize);
          f.paramCount = 0;
          f.paramEscapes = 0 as u32;
          f.retAliasesParam = 0 as u32;
          f.retAllocatesFresh = 0;
          f.retFreshSiteCount = 0;
          f.retFreshSite = null;
          f.retFreshSiteNode = null;
          f.retTypeNamePtr = 0;
          f.retTypeNameLen = 0;
          let retTy = d.extra;
          if (retTy != null && retTy.kind == NodeKind.TypeNamed && nodeNameEq(retTy, "opt" as u8*, 3) && retTy.firstChild != null) {
            retTy = retTy.firstChild;
          }
          if (retTy != null && retTy.kind == NodeKind.TypeNamed && retTy.nameLen > 0) {
            if (nodeNameEq(retTy, "ptr" as u8*, 3) && this.isPureScalarTypeNode(retTy.firstChild)) {
              f.retTypeNamePtr = "__scalar_ptr" as usize;
              f.retTypeNameLen = 12;
            } else {
              f.retTypeNamePtr = retTy.namePtr;
              f.retTypeNameLen = retTy.nameLen;
            }
          }
          f.retEscapesGlobal = 0;
          f.bodyStmtCount = this.countStmts(d.right, 0) if d.right != null else 0;
          f.isRecursive = 0;
          f.hasManualScratch = 0;
          f.usesPool0Auto = 0;
          f.usesPool1Auto = 0;
          f.scratchCloneIdx = -1;
          f.poolCloneIdx = -1;
          f.sitesHead = null;
          f.sitesTail = null;
          f.siteCount = 0;

          let p = d.firstChild;
          while (p != null) {
            if (p.kind == NodeKind.Param && f.paramCount < MAX_TRACKED_PARAMS) {
              (f.paramNamePtrs as usize*)[f.paramCount] = p.namePtr;
              (f.paramNameLens as i32*)[f.paramCount] = p.nameLen;
              f.paramCount += 1;
            }
            p = p.next;
          }

          // Parse `@alloc(...)` on function
          let fnAnn = parseAllocAnnotation(d.typeNode, true);
          if (fnAnn.tier == ALLOC_TIER_NORETAIN) {
            f.hasNoRetainAnn = 1;
            f.noRetainAnnNode = fnAnn.annNode;
          }

          // Extern default: conservative RetainsAll unless annotated `@alloc(NoRetain)`
          if (f.isExtern != 0) {
            if (f.hasNoRetainAnn == 0) {
              let pi = 0;
              while (pi < f.paramCount) {
                f.paramEscapes = f.paramEscapes | ((1 as u32) << (pi as u32));
                (f.paramEscapeLines as i32*)[pi] = d.line;
                (f.paramEscapeReasons as i32*)[pi] = ESC_EXTERN;
                pi += 1;
              }
            }
            f.retEscapesGlobal = 1;
          }

          if (nodeNameEq(d, "Heap_allocate" as u8*, 13)) this.hasHeapRuntime = 1;
          if (nodeNameEq(d, "rcAlloc" as u8*, 7)) this.hasRcRuntime = 1;
          if (nodeNameEq(d, "rcSetRawDtor" as u8*, 12)) this.hasRcSetRawDtor = 1;
          if (nodeNameEq(d, "scratchAllocPool" as u8*, 16)) this.hasScratchRuntime = 1;
          if (nodeNameEq(d, "allocInPool" as u8*, 11)) this.hasAllocInPoolRuntime = 1;

          this.setFn(this.fnCount, f);
          this.fnCount += 1;
        }
      }
      cur = d.next;
    }

    // Mark structs/classes that have custom destructors
    let dtorSuffix = StringView.fromCString("_destructor" as usize);
    let fi = 0;
    while (fi < this.fnCount) {
      let fnS = this.getFn(fi);
      let fnName = StringView.new(fnS.namePtr, fnS.nameLen as isize);
      if (fnName.len > dtorSuffix.len && fnName.endsWith(dtorSuffix)) {
        let base = fnName.slice(0, fnName.len - dtorSuffix.len);
        let se = this.findStructEntry(base.data as usize, base.len as i32);
        if (se != null) se.hasDtor = 1;
      }
      fi += 1;
    }
  }

  private addSubtypeEdge(parentPtr: usize, parentLen: i32, childPtr: usize, childLen: i32): void {
    if (this.subtypeCount >= MAX_SUBTYPE_EDGES) return;
    let e = SubtypeEdge {
      parentPtr: parentPtr,
      parentLen: parentLen,
      childPtr: childPtr,
      childLen: childLen,
    };
    (this.subtypes as usize*)[this.subtypeCount] = e as usize;
    this.subtypeCount += 1;
  }

  // Builtin stdlib summary for low-level non-retaining memory/string operations.
  // Returns: 1 = handled as builtin, 0 = not a known builtin.
  // Sets `this.qBuiltinRetAlias` (bitmask of params aliased by return).
  private checkBuiltinSummary(name: StringView): i32 {
    this.qBuiltinRetAlias = 0 as u32;
    if (
      svEqLit(name, "sizeof" as u8*, 6) ||
      svEqLit(name, "copyBytes" as u8*, 9) ||
      svEqLit(name, "moveBytes" as u8*, 9) ||
      svEqLit(name, "zeroBytes" as u8*, 9) ||
      svEqLit(name, "setBytes" as u8*, 8) ||
      svEqLit(name, "bytesEqual" as u8*, 10) ||
      svEqLit(name, "bytesSliceEqual" as u8*, 15) ||
      svEqLit(name, "compareBytes" as u8*, 12) ||
      svEqLit(name, "cStringLength" as u8*, 13) ||
      svEqLit(name, "findByte" as u8*, 8) ||
      svEqLit(name, "isAsciiSpace" as u8*, 12) ||
      svEqLit(name, "isAsciiDigit" as u8*, 12) ||
      svEqLit(name, "StringView_equals" as u8*, 17) ||
      svEqLit(name, "StringView_compare" as u8*, 18) ||
      svEqLit(name, "StringView_startsWith" as u8*, 21) ||
      svEqLit(name, "StringView_endsWith" as u8*, 19) ||
      svEqLit(name, "StringView_indexOf" as u8*, 18) ||
      svEqLit(name, "StringView_find" as u8*, 15) ||
      svEqLit(name, "StringView_contains" as u8*, 19) ||
      svEqLit(name, "StringView_hash" as u8*, 15) ||
      svEqLit(name, "StringView_isValid" as u8*, 18) ||
      svEqLit(name, "StringView_isEmpty" as u8*, 18) ||
      svEqLit(name, "printError" as u8*, 10) ||
      svEqLit(name, "print" as u8*, 5) ||
      svEqLit(name, "writeStderr" as u8*, 11) ||
      svEqLit(name, "writeStdout" as u8*, 11)
    ) {
      return 1;
    }
    if (
      svEqLit(name, "StringView_new" as u8*, 14) ||
      svEqLit(name, "StringView_fromBytes" as u8*, 20) ||
      svEqLit(name, "StringView_fromCString" as u8*, 22) ||
      svEqLit(name, "StringView_slice" as u8*, 16) ||
      svEqLit(name, "StringView_trim" as u8*, 15)
    ) {
      this.qBuiltinRetAlias = 1 as u32; // return aliases param 0 (ptr / this)
      return 1;
    }
    return 0;
  }

  private findLocalIdx(namePtr: usize, nameLen: i32): i32 {
    let i = this.localCount - 1;
    while (i >= 0) {
      let l = this.getLocal(i);
      if (l.nameLen == nameLen && bytesSliceEqual(l.namePtr, l.nameLen, namePtr, nameLen)) {
        return i;
      }
      i -= 1;
    }
    return -1;
  }

  private addLocalSlot(namePtr: usize, nameLen: i32, typeNamePtr: usize, typeNameLen: i32, isParam: i32, paramIdx: i32, declNode: AstNode?): i32 {
    if (this.localCount >= MAX_LOCALS_PER_FN) return -1;
    let slot = LocalSlot {
      namePtr: namePtr,
      nameLen: nameLen,
      typeNamePtr: typeNamePtr,
      typeNameLen: typeNameLen,
      scopeLoopDepth: this.curLoopDepth,
      isParam: isParam,
      paramIdx: paramIdx,
      declNode: declNode,
      paramMask: ((1 as u32) << (paramIdx as u32)) if (isParam != 0 && paramIdx < MAX_TRACKED_PARAMS) else (0 as u32),
      siteIdx: -1,
      siteMask: 0 as u32,
      isPtrDerivedUsize: 0,
      isGlobalOrStatic: 0,
      isReassigned: 0,
      explicitTier: ALLOC_TIER_UNSET,
      escapesReturn: 0,
      escapesPersistent: 0,
    };
    let idx = this.localCount;
    this.setLocal(idx, slot);
    this.localCount += 1;
    return idx;
  }

  private findOrCreateSite(
    fnS: FnSummary,
    kind: i32,
    node: AstNode,
    letNode: AstNode?,
    knownSize: i32,
    targetFnIdx: i32
  ): i32 {
    let cur = fnS.sitesHead;
    while (cur != null) {
      if (cur.node == node) return cur.id;
      cur = cur.next;
    }
    if (fnS.siteCount >= MAX_SITES_PER_FN) return -1;
    let s = new AllocSite();
    s.id = fnS.siteCount;
    s.kind = kind;
    s.node = node;
    s.letNode = letNode;
    s.loopNode = this.curLoopNode;
    s.loopDepth = this.curLoopDepth;
    s.knownSize = knownSize;
    s.explicitTier = ALLOC_TIER_UNSET;
    s.explicitAnnNode = null;
    s.escapesReturn = 0;
    s.escapesPersistent = 0;
    s.escapesLoopOuter = 0;
    s.isReassigned = 0;
    s.escapeReason = ESC_NONE;
    s.escapeLine = 0;
    s.escapeFileId = node.fileId;
    s.inferredTier = ALLOC_TIER_ARENA;
    s.finalTier = ALLOC_TIER_ARENA;
    s.targetFnIdx = targetFnIdx;
    s.next = null;

    if (letNode != null && letNode.extra != null) {
      let tAnn = parseAllocAnnotation(letNode.extra, false);
      if (tAnn.tier > 0) {
        s.explicitTier = tAnn.tier;
        s.explicitAnnNode = tAnn.annNode;
      }
    }

    if (fnS.sitesTail == null) {
      fnS.sitesHead = s;
      fnS.sitesTail = s;
    } else {
      let tl = fnS.sitesTail;
      if (tl != null) tl.next = s;
      fnS.sitesTail = s;
    }
    this.setSite(s.id, s);
    fnS.siteCount += 1;
    return s.id;
  }

  private markProvEscaping(prov: ExprProv, reason: i32, line: i32, fileId: i32, toReturn: bool): void {
    let fnS = this.curFn;
    if (fnS == null) return;

    // Enforce `@scoped` during the dedicated post-fixed-point check pass
    if (this.checkingScoped != 0) {
      if (prov.typeNameLen > 0) {
        let se = this.findStructEntry(prov.typeNamePtr, prov.typeNameLen);
        if (se != null && se.isScoped != 0) {
          let fnName = StringView.new(fnS.namePtr, fnS.nameLen as isize);
          let isOwnCtorRet = toReturn && fnName.endsWith(StringView.fromCString("_constructor" as usize));
          if (!isOwnCtorRet) {
            let dispName = this.stripModuleManglePrefix(StringView.new(se.namePtr, se.nameLen as isize));
            let mb = new ByteBuffer(160);
            mb.writeString("cannot escape @scoped value of type '" as u8*);
            mb.writeView(dispName);
            mb.writeString("' (" as u8*);
            mb.writeString(escapeReasonStr(reason));
            mb.writeString(")" as u8*);
            diagErrorAtFileId(fileId, line, 1, mb.toView());
          }
        }
      }
      return;
    }

    // 0. Mark originating local slot as escaping so subsequent reassignments propagate too
    if (prov.localIdx >= 0 && prov.localIdx < this.localCount) {
      let loc = this.getLocal(prov.localIdx);
      if (toReturn) {
        loc.escapesReturn = 1;
      } else {
        loc.escapesPersistent = 1;
        if (
          reason == ESC_GLOBAL ||
          reason == ESC_FIELD ||
          reason == ESC_PTR_STORE ||
          reason == ESC_PTR_LAUNDER
        ) {
          let dn = loc.declNode;
          if (dn != null && dn.kind == NodeKind.Let) {
            dn.op = dn.op | LET_FLAG_ESCAPES;
          }
        }
      }
    }

    // 1. Propagate to function parameters
    if (prov.paramMask != (0 as u32)) {
      if (toReturn) {
        let prev = fnS.retAliasesParam;
        fnS.retAliasesParam = fnS.retAliasesParam | prov.paramMask;
        if (fnS.retAliasesParam != prev) this.changed = 1;
      } else {
        let pi = 0;
        while (pi < fnS.paramCount) {
          let bit = (1 as u32) << (pi as u32);
          if ((prov.paramMask & bit) != (0 as u32)) {
            if ((fnS.paramEscapes & bit) == (0 as u32)) {
              fnS.paramEscapes = fnS.paramEscapes | bit;
              (fnS.paramEscapeLines as i32*)[pi] = line;
              (fnS.paramEscapeReasons as i32*)[pi] = reason;
              this.changed = 1;
            }
          }
          pi += 1;
        }
      }
    }

    // 2. Propagate to local allocation sites
    if (prov.siteMask != (0 as u32)) {
      let si = 0;
      let limit = fnS.siteCount if fnS.siteCount < 32 else 32;
      while (si < limit) {
        if ((prov.siteMask & ((1 as u32) << (si as u32))) != (0 as u32)) {
          let s = this.getSite(si);
          if (toReturn) {
            if (s.escapesReturn == 0) {
              s.escapesReturn = 1;
              if (s.escapeReason == ESC_NONE) {
                s.escapeReason = ESC_RETURN;
                s.escapeLine = line;
                s.escapeFileId = fileId;
              }
              this.changed = 1;
            }
          } else {
            if (s.escapesPersistent == 0) {
              s.escapesPersistent = 1;
              s.escapeReason = reason;
              s.escapeLine = line;
              s.escapeFileId = fileId;
              this.changed = 1;
            }
          }
        }
        si += 1;
      }
    } else if (prov.siteIdx >= 0 && prov.siteIdx < fnS.siteCount) {
      let s = this.getSite(prov.siteIdx);
      if (toReturn) {
        if (s.escapesReturn == 0) {
          s.escapesReturn = 1;
          if (s.escapeReason == ESC_NONE) {
            s.escapeReason = ESC_RETURN;
            s.escapeLine = line;
            s.escapeFileId = fileId;
          }
          this.changed = 1;
        }
      } else {
        if (s.escapesPersistent == 0) {
          s.escapesPersistent = 1;
          s.escapeReason = reason;
          s.escapeLine = line;
          s.escapeFileId = fileId;
          this.changed = 1;
        }
      }
    }
  }

  private markSiteLoopOuter(prov: ExprProv, targetLoopDepth: i32, line: i32, fileId: i32): void {
    let fnS = this.curFn;
    if (fnS == null) return;
    if (prov.siteMask != (0 as u32)) {
      let si = 0;
      let limit = fnS.siteCount if fnS.siteCount < 32 else 32;
      while (si < limit) {
        if ((prov.siteMask & ((1 as u32) << (si as u32))) != (0 as u32)) {
          let s = this.getSite(si);
          if (s.loopDepth > targetLoopDepth && s.escapesLoopOuter == 0) {
            s.escapesLoopOuter = 1;
            if (s.escapeReason == ESC_NONE) {
              s.escapeReason = ESC_LOOP_OUTER;
              s.escapeLine = line;
              s.escapeFileId = fileId;
            }
            this.changed = 1;
          }
        }
        si += 1;
      }
    } else if (prov.siteIdx >= 0 && prov.siteIdx < fnS.siteCount) {
      let s = this.getSite(prov.siteIdx);
      if (s.loopDepth > targetLoopDepth && s.escapesLoopOuter == 0) {
        s.escapesLoopOuter = 1;
        if (s.escapeReason == ESC_NONE) {
          s.escapeReason = ESC_LOOP_OUTER;
          s.escapeLine = line;
          s.escapeFileId = fileId;
        }
        this.changed = 1;
      }
    }
  }

  // Union summaries across a callee and all closed-world subclass/trait overrides (`Prefix_method`).
  private queryClosedWorldCallee(calleeName: StringView): void {
    this.qParamEscapes = 0 as u32;
    this.qRetAliasesParam = 0 as u32;
    this.qRetFresh = 0;
    this.qIsExtern = 0;
    this.qPrimaryFnIdx = -1;
    this.qHasManualScratch = 0;

    if (this.checkBuiltinSummary(calleeName) != 0) {
      this.qRetAliasesParam = this.qBuiltinRetAlias;
      return;
    }

    let primaryIdx = this.findFnIdxView(calleeName);
    this.qPrimaryFnIdx = primaryIdx;
    let foundAny = 0;
    if (primaryIdx >= 0) {
      let f = this.getFn(primaryIdx);
      this.qParamEscapes = this.qParamEscapes | f.paramEscapes;
      this.qRetAliasesParam = this.qRetAliasesParam | f.retAliasesParam;
      if (f.isAllocatorInternal == 0 && f.hasManualScratch != 0) this.qHasManualScratch = 1;
      let freshSite = f.retFreshSite;
      if (
        f.retAllocatesFresh != 0 &&
        f.retEscapesGlobal == 0 &&
        f.retAliasesParam == (0 as u32) &&
        freshSite != null &&
        freshSite.escapesPersistent == 0 &&
        freshSite.isReassigned == 0
      ) {
        this.qRetFresh = 1;
      }
      if (f.isExtern != 0) this.qIsExtern = 1;
      foundAny = 1;
    }

    // Closed-world virtual / trait dispatch: if `calleeName` is `Type_method`, union every subtype's `Sub_method`.
    let underIdx: isize = -1;
    let ci: isize = 0;
    while (ci < calleeName.len) {
      if (calleeName.data[ci] == 95u8) { // '_'
        underIdx = ci;
        break;
      }
      ci += 1;
    }
    if (underIdx > 0 && underIdx + 1 < calleeName.len && this.subtypeCount > 0) {
      let basePart = calleeName.slice(0, underIdx);
      let methodSuffix = calleeName.slice(underIdx, calleeName.len);
      // BFS/walk up to 4 inheritance hops over subtype edges
      let ei = 0;
      while (ei < this.subtypeCount) {
        let edge = ((this.subtypes as usize*)[ei]) as SubtypeEdge;
        if (edge.parentLen == (basePart.len as i32) && bytesSliceEqual(edge.parentPtr, edge.parentLen, basePart.data as usize, basePart.len as i32)) {
          let subMethod = makeJoinedName(
            StringView.new(edge.childPtr, edge.childLen as isize),
            methodSuffix.data,
            methodSuffix.len as i32
          );
          let subIdx = this.findFnIdxView(subMethod);
          if (subIdx >= 0) {
            let sf = this.getFn(subIdx);
            this.qParamEscapes = this.qParamEscapes | sf.paramEscapes;
            this.qRetAliasesParam = this.qRetAliasesParam | sf.retAliasesParam;
            if (sf.isAllocatorInternal == 0 && sf.hasManualScratch != 0) this.qHasManualScratch = 1;
            // Mixed implementations disable single-target fresh cloning
            this.qRetFresh = 0;
            foundAny = 1;
          }
        }
        ei += 1;
      }
    }

    if (foundAny == 0) {
      // Unknown callee (compiler intrinsic or unresolved): conservative retain except known safe intrinsics
      if (
        svEqLit(calleeName, "__stackAlloc" as u8*, 12) ||
        svEqLit(calleeName, "scratchMark" as u8*, 11) ||
        svEqLit(calleeName, "scratchReset" as u8*, 12) ||
        svEqLit(calleeName, "scratchMarkPool" as u8*, 15) ||
        svEqLit(calleeName, "scratchResetPool" as u8*, 16) ||
        svEqLit(calleeName, "scratchAlloc" as u8*, 12) ||
        svEqLit(calleeName, "scratchAllocPool" as u8*, 16) ||
        svEqLit(calleeName, "scratchAllocUninit" as u8*, 18) ||
        svEqLit(calleeName, "scratchAllocPoolUninit" as u8*, 22) ||
        svEqLit(calleeName, "load" as u8*, 4) ||
        svEqLit(calleeName, "store" as u8*, 5) ||
        svEqLit(calleeName, "changetype" as u8*, 10) ||
        svEqLit(calleeName, "memory_grow" as u8*, 11) ||
        svEqLit(calleeName, "Heap_deallocate" as u8*, 15)
      ) {
        return;
      }
      this.qParamEscapes = 0x3fffffff as u32;
    }
  }

  private isPureScalarTypeNode(ty: AstNode?): bool {
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return false;
    // Exclude `usize` (often used as a raw pointer in low-level code); include pure numeric/bool scalars.
    return (
      nodeNameEq(ty, "i32" as u8*, 3) ||
      nodeNameEq(ty, "i64" as u8*, 3) ||
      nodeNameEq(ty, "u32" as u8*, 3) ||
      nodeNameEq(ty, "u64" as u8*, 3) ||
      nodeNameEq(ty, "u8" as u8*, 2) ||
      nodeNameEq(ty, "i8" as u8*, 2) ||
      nodeNameEq(ty, "u16" as u8*, 3) ||
      nodeNameEq(ty, "i16" as u8*, 3) ||
      nodeNameEq(ty, "f32" as u8*, 3) ||
      nodeNameEq(ty, "f64" as u8*, 3) ||
      nodeNameEq(ty, "bool" as u8*, 4) ||
      nodeNameEq(ty, "isize" as u8*, 5)
    );
  }

  private isFieldPureScalar(typeNamePtr: usize, typeNameLen: i32, fieldPtr: usize, fieldLen: i32): bool {
    if (typeNameLen <= 0) return false;
    let se = this.findStructEntry(typeNamePtr, typeNameLen);
    if (se == null || se.declNode == null) return false;
    let f = se.declNode.firstChild;
    while (f != null) {
      if (f.kind == NodeKind.Field && f.nameLen == fieldLen && bytesSliceEqual(f.namePtr, f.nameLen, fieldPtr, fieldLen)) {
        return this.isPureScalarTypeNode(f.typeNode);
      }
      f = f.next;
    }
    return false;
  }

  private evalConstIntExpr(n: AstNode?): i32 {
    if (n == null) return -1;
    if (n.kind == NodeKind.Int) return n.intVal;
    if (n.kind == NodeKind.Cast) return this.evalConstIntExpr(n.left);
    if (n.kind == NodeKind.Call) {
      let cal = n.left;
      let a0 = n.firstChild;
      if (cal != null && cal.kind == NodeKind.Ident && nodeNameEq(cal, "sizeof" as u8*, 6) && a0 != null && a0.kind == NodeKind.Ident) {
        let se = this.findStructEntry(a0.namePtr, a0.nameLen);
        if (se != null) return se.byteSize;
      }
    }
    if (n.kind == NodeKind.Binary) {
      let lv = this.evalConstIntExpr(n.left);
      let rv = this.evalConstIntExpr(n.right);
      if (lv >= 0 && rv >= 0) {
        if (n.op == TK_PLUS) return lv + rv;
        if (n.op == TK_STAR) return lv * rv;
        if (n.op == TK_MINUS && lv >= rv) return lv - rv;
      }
    }
    return -1;
  }

  // Returns true if `s` is `alloc(sizeof(T))` where `T` is the value struct returned by value by `fnS`
  // (so `emit/stmts.ms` copies its bytes into the caller's shadow stack on return and `this` never escapes).
  private isReturnedValueStructSelfAlloc(fnS: FnSummary, s: AllocSite): bool {
    if (s.kind != SITE_ALLOC_CALL || s.escapesPersistent != 0 || fnS.retTypeNameLen <= 0) return false;
    let retSe = this.findStructEntry(fnS.retTypeNamePtr, fnS.retTypeNameLen);
    if (retSe == null || retSe.isClass != 0 || retSe.isRefStruct != 0) return false;
    let szArg = s.node.firstChild;
    if (szArg == null || szArg.kind != NodeKind.Call) return false;
    let szCal = szArg.left;
    let szTy = szArg.firstChild;
    if (szCal == null || szCal.kind != NodeKind.Ident || !nodeNameEq(szCal, "sizeof" as u8*, 6)) return false;
    if (szTy == null || szTy.kind != NodeKind.Ident) return false;
    return szTy.nameLen == fnS.retTypeNameLen && bytesSliceEqual(szTy.namePtr, szTy.nameLen, fnS.retTypeNamePtr, fnS.retTypeNameLen);
  }

  private analyzeExpr(node: AstNode?, enclosingLet: AstNode?, depth: i32): ExprProv {
    if (node == null || depth > 128) return makeEmptyProv();
    let fnS = this.curFn;
    if (fnS == null) return makeEmptyProv();
    let k = node.kind;

    if (k == NodeKind.Int || k == NodeKind.Float || k == NodeKind.Bool || k == NodeKind.Null) {
      return makeEmptyProv();
    }
    if (k == NodeKind.Str) {
      let p = makeEmptyProv();
      p.isGlobalOrStatic = 1;
      return p;
    }
    if (k == NodeKind.Ident) {
      let lIdx = this.findLocalIdx(node.namePtr, node.nameLen);
      if (lIdx >= 0) {
        let l = this.getLocal(lIdx);
        let p = makeEmptyProv();
        p.paramMask = l.paramMask;
        p.siteIdx = l.siteIdx;
        p.siteMask = l.siteMask;
        p.isPtrDerivedUsize = l.isPtrDerivedUsize;
        p.isGlobalOrStatic = l.isGlobalOrStatic;
        p.isLocalObj = 1;
        p.localIdx = lIdx;
        p.typeNamePtr = l.typeNamePtr;
        p.typeNameLen = l.typeNameLen;
        return p;
      }
      if (this.isGlobalName(node.namePtr, node.nameLen)) {
        let p = makeEmptyProv();
        p.isGlobalOrStatic = 1;
        return p;
      }
      // Address-taken function identifier
      let fi = this.findFnIdx(node.namePtr, node.nameLen);
      if (fi >= 0) {
        let tf = this.getFn(fi);
        tf.isAddressTaken = 1;
      }
      return makeEmptyProv();
    }
    if (k == NodeKind.Cast) {
      let inner = this.analyzeExpr(node.left, enclosingLet, depth + 1);
      let ty = node.typeNode;
      if (ty != null && ty.kind == NodeKind.TypeNamed && ty.nameLen > 0) {
        if (this.isPureScalarTypeNode(ty)) {
          // Preserve provenance across `_lmb_*` trampoline `(fwdCall as i64)` casts
          // so storing into `framePtr[0]` marks the returned allocation as escaping.
          if (
            fnS.nameLen > 5 &&
            bytesSliceEqual(fnS.namePtr, 5, "_lmb_" as usize, 5) &&
            nodeNameEq(ty, "i64" as u8*, 3)
          ) {
            if (inner.paramMask != (0 as u32) || inner.siteMask != (0 as u32) || inner.siteIdx >= 0) {
              inner.isPtrDerivedUsize = 1;
            }
            return inner;
          }
          // Casting to a pure scalar (e.g. `u8 as i32`, `buf[0] as i32`) drops pointer provenance
          return makeEmptyProv();
        }
        if (nodeNameEq(ty, "usize" as u8*, 5)) {
          if (inner.paramMask != (0 as u32) || inner.siteMask != (0 as u32) || inner.siteIdx >= 0) {
            inner.isPtrDerivedUsize = 1;
          }
        } else if (nodeNameEq(ty, "ptr" as u8*, 3)) {
          // Preserve pointer provenance; tag element type if scalar pointer (e.g. `i32*`, `u8*`)
          let elem = ty.firstChild;
          if (elem != null && this.isPureScalarTypeNode(elem)) {
            inner.typeNamePtr = "__scalar_ptr" as usize;
            inner.typeNameLen = 12;
          }
        } else {
          inner.typeNamePtr = ty.namePtr;
          inner.typeNameLen = ty.nameLen;
        }
      }
      return inner;
    }
    if (k == NodeKind.Member) {
      // Accessing `obj.field`: scalar fields (e.g. `p.a`, `s.len`) carry no pointer provenance!
      let objProv = this.analyzeExpr(node.left, null, depth + 1);
      if (objProv.typeNameLen > 0 && this.isFieldPureScalar(objProv.typeNamePtr, objProv.typeNameLen, node.namePtr, node.nameLen)) {
        return makeEmptyProv();
      }
      // Common scalar field `len` / `cap` on StringView / ByteBuffer
      if (nodeNameEq(node, "len" as u8*, 3) || nodeNameEq(node, "cap" as u8*, 3)) {
        return makeEmptyProv();
      }
      // A field read `obj.field` on a `@scoped` type has the field's type, not the `@scoped` wrapper type
      if (objProv.typeNameLen > 0) {
        let objSe = this.findStructEntry(objProv.typeNamePtr, objProv.typeNameLen);
        if (objSe != null && objSe.isScoped != 0) {
          objProv.typeNamePtr = 0;
          objProv.typeNameLen = 0;
        }
      }
      return objProv;
    }
    if (k == NodeKind.Index) {
      // Reading `arr[idx]`: indexing a scalar pointer (`u8*`, `i32*`, `f64*`) produces a scalar!
      this.analyzeExpr(node.right, null, depth + 1);
      let baseProv = this.analyzeExpr(node.left, null, depth + 1);
      if (baseProv.typeNameLen == 12 && bytesSliceEqual(baseProv.typeNamePtr, 12, "__scalar_ptr" as usize, 12)) {
        return makeEmptyProv();
      }
      // Indexing `StringView.data[i]` (`u8*`) produces a `u8` scalar
      let lNode = node.left;
      if (lNode != null && lNode.kind == NodeKind.Member && nodeNameEq(lNode, "data" as u8*, 4)) {
        return makeEmptyProv();
      }
      return baseProv;
    }
    if (k == NodeKind.Unary) {
      return this.analyzeExpr(node.left, null, depth + 1);
    }
    if (k == NodeKind.Try) {
      let lp = this.analyzeExpr(node.left, enclosingLet, depth + 1);
      let r = node.right;
      if (r != null) {
        if (node.op == 1) {
          this.analyzeStmt(r, depth + 1);
        } else {
          let rp = this.analyzeExpr(r, enclosingLet, depth + 1);
          return mergeProv(lp, rp);
        }
      }
      return lp;
    }
    if (k == NodeKind.Binary) {
      let lp = this.analyzeExpr(node.left, null, depth + 1);
      let rp = this.analyzeExpr(node.right, null, depth + 1);
      let op = node.op;
      if (
        op == TK_EQEQ ||
        op == TK_NEQ ||
        op == TK_LT ||
        op == TK_LTE ||
        op == TK_GT ||
        op == TK_GTE ||
        op == TK_ANDAND ||
        op == TK_OROR ||
        op == TK_STAR ||
        op == TK_SLASH ||
        op == TK_PERCENT
      ) {
        return makeEmptyProv();
      }
      // Preserve pointer provenance across `(ptr as usize) + offset`
      return mergeProv(lp, rp);
    }
    if (k == NodeKind.Ternary) {
      // AST layout: left = condition, right = thenExpr, extra = elseExpr
      this.analyzeExpr(node.left, null, depth + 1);
      let tp = this.analyzeExpr(node.right, enclosingLet, depth + 1);
      let fp = this.analyzeExpr(node.extra, enclosingLet, depth + 1);
      return mergeProv(tp, fp);
    }
    if (k == NodeKind.Assign) {
      let lhs = node.left;
      let rhs = node.right;
      let rp = this.analyzeExpr(rhs, null, depth + 1);
      if (node.op != TK_EQ) {
        // Compound arithmetic assignment (`+=`, `-=`, etc.) operates on scalars
        if (lhs != null) this.analyzeExpr(lhs, null, depth + 1);
        return makeEmptyProv();
      }
      if (lhs != null) {
        if (lhs.kind == NodeKind.Ident) {
          let lIdx = this.findLocalIdx(lhs.namePtr, lhs.nameLen);
          if (lIdx >= 0) {
            let l = this.getLocal(lIdx);
            l.isReassigned = 1;
            l.paramMask = l.paramMask | rp.paramMask;
            l.siteMask = l.siteMask | rp.siteMask;
            if (rp.isPtrDerivedUsize != 0) l.isPtrDerivedUsize = 1;
            if (rp.isGlobalOrStatic != 0) l.isGlobalOrStatic = 1;
            if (l.siteIdx == -1) l.siteIdx = rp.siteIdx;
            else if (rp.siteIdx != -1 && rp.siteIdx != l.siteIdx) l.siteIdx = -2;
            // Propagate `@alloc(Heap)` from a Heap-owned local to fresh RHS allocations assigned to it
            if (l.explicitTier == ALLOC_TIER_HEAP && rp.siteIdx >= 0 && rp.siteIdx < fnS.siteCount) {
              let rhsSite = this.getSite(rp.siteIdx);
              if (rhsSite.explicitTier == ALLOC_TIER_UNSET && (rhsSite.kind == SITE_NEW_EXPR || rhsSite.kind == SITE_ALLOC_CALL)) {
                rhsSite.explicitTier = ALLOC_TIER_HEAP;
              }
            }
            // If RHS allocation was inside a deeper loop than LHS declaration, mark escapesLoopOuter
            this.markSiteLoopOuter(rp, l.scopeLoopDepth, node.line, node.fileId);
            // If LHS already escaped, propagate to RHS too
            if (l.escapesPersistent != 0) {
              this.markProvEscaping(rp, ESC_REASSIGNED, node.line, node.fileId, false);
            }
            if (l.escapesReturn != 0) {
              this.markProvEscaping(rp, ESC_RETURN, node.line, node.fileId, true);
            }
          } else if (this.isGlobalName(lhs.namePtr, lhs.nameLen)) {
            let reason = ESC_PTR_LAUNDER if rp.isPtrDerivedUsize != 0 else ESC_GLOBAL;
            this.markProvEscaping(rp, reason, node.line, node.fileId, false);
          }
        } else if (lhs.kind == NodeKind.Member) {
          let objProv = this.analyzeExpr(lhs.left, null, depth + 1);
          // Storing `val` into `obj.field`:
          // If `obj` (or its aliased allocation site) is global, a parameter, or escapes -> `val` escapes!
          let objSiteEscapes = false;
          if (objProv.siteIdx >= 0 && objProv.siteIdx < fnS.siteCount) {
            let os = this.getSite(objProv.siteIdx);
            if (os.escapesPersistent != 0 || os.escapesReturn != 0) objSiteEscapes = true;
          }
          if (!objSiteEscapes && objProv.siteMask != (0 as u32)) {
            let nSites = fnS.siteCount if fnS.siteCount < 32 else 32;
            for (let si = 0; si < nSites; si += 1) {
              if ((objProv.siteMask & ((1 as u32) << (si as u32))) != (0 as u32)) {
                let os = this.getSite(si);
                if (os.escapesPersistent != 0 || os.escapesReturn != 0) {
                  objSiteEscapes = true;
                  break;
                }
              }
            }
          }
          let objEscapes =
            objSiteEscapes ||
            objProv.isGlobalOrStatic != 0 ||
            objProv.paramMask != (0 as u32) ||
            (objProv.localIdx >= 0 && this.getLocal(objProv.localIdx).escapesPersistent != 0) ||
            (objProv.localIdx >= 0 && this.getLocal(objProv.localIdx).escapesReturn != 0);
          if (objEscapes) {
            let reason = ESC_PTR_LAUNDER if rp.isPtrDerivedUsize != 0 else ESC_FIELD;
            this.markProvEscaping(rp, reason, node.line, node.fileId, false);
          } else if (objProv.localIdx >= 0) {
            // Even into a local object: if the local object lives outside this loop, mark loop-outer
            let objLoc = this.getLocal(objProv.localIdx);
            this.markSiteLoopOuter(rp, objLoc.scopeLoopDepth, node.line, node.fileId);
            // Merge stored provenance into the owning local object so if `obj` later escapes, `val` escapes too!
            objLoc.paramMask = objLoc.paramMask | rp.paramMask;
            objLoc.siteMask = objLoc.siteMask | rp.siteMask;
          } else {
            let reason = ESC_PTR_LAUNDER if rp.isPtrDerivedUsize != 0 else ESC_FIELD;
            this.markProvEscaping(rp, reason, node.line, node.fileId, false);
          }
        } else if (lhs.kind == NodeKind.Index) {
          let arrProv = this.analyzeExpr(lhs.left, null, depth + 1);
          this.analyzeExpr(lhs.right, null, depth + 1);
          let arrEscapes =
            arrProv.isGlobalOrStatic != 0 ||
            arrProv.paramMask != (0 as u32) ||
            (arrProv.localIdx >= 0 && (this.getLocal(arrProv.localIdx).escapesPersistent != 0 || this.getLocal(arrProv.localIdx).escapesReturn != 0));
          if (arrEscapes || arrProv.localIdx < 0) {
            let reason = ESC_PTR_LAUNDER if rp.isPtrDerivedUsize != 0 else ESC_PTR_STORE;
            this.markProvEscaping(rp, reason, node.line, node.fileId, false);
          } else {
            let arrLoc = this.getLocal(arrProv.localIdx);
            this.markSiteLoopOuter(rp, arrLoc.scopeLoopDepth, node.line, node.fileId);
            arrLoc.paramMask = arrLoc.paramMask | rp.paramMask;
            arrLoc.siteMask = arrLoc.siteMask | rp.siteMask;
          }
        } else {
          this.analyzeExpr(lhs, null, depth + 1);
          this.markProvEscaping(rp, ESC_PTR_STORE, node.line, node.fileId, false);
        }
      }
      return rp;
    }
    if (k == NodeKind.NewExpr) {
      // Explicit `new<Alloc> T(...)` is user-pinned; still analyze args
      let ty = node.typeNode;
      let knownSz = 32;
      let ctorFnIdx = -1;
      if (ty != null && ty.kind == NodeKind.TypeNamed) {
        let se = this.findStructEntry(ty.namePtr, ty.nameLen);
        if (se != null) knownSz = se.byteSize;
        let ctorName = makeJoinedName(ty.nameView(), "_constructor" as u8*, 12);
        ctorFnIdx = this.findFnIdxView(ctorName);
      }

      let siteIdx = -1;
      if (node.extra == null) {
        siteIdx = this.findOrCreateSite(fnS, SITE_NEW_EXPR, node, enclosingLet, knownSz, ctorFnIdx);
      } else if (
        fnS.isAllocatorInternal == 0 &&
        fnS.hasManualScratch == 0 &&
        node.extra.kind == NodeKind.Ident &&
        nodeNameEq(node.extra, "Scratch" as u8*, 7)
      ) {
        fnS.hasManualScratch = 1;
        this.changed = 1;
      }

      let p = makeEmptyProv();
      if (ty != null && ty.kind == NodeKind.TypeNamed && ty.nameLen > 0) {
        p.typeNamePtr = ty.namePtr;
        p.typeNameLen = ty.nameLen;
      }
      if (siteIdx >= 0) {
        p.siteIdx = siteIdx;
        if (siteIdx < 32) p.siteMask = (1 as u32) << (siteIdx as u32);
      }

      // Check constructor summary (`this` is param 0, args are params 1..k)
      let ctorEscapes: u32 = 0 as u32;
      if (ctorFnIdx >= 0) {
        let cf = this.getFn(ctorFnIdx);
        if (cf.isAllocatorInternal == 0 && cf.hasManualScratch != 0 && fnS.isAllocatorInternal == 0 && fnS.hasManualScratch == 0) {
          fnS.hasManualScratch = 1;
          this.changed = 1;
        }
        ctorEscapes = cf.paramEscapes;
        if ((ctorEscapes & (1 as u32)) != (0 as u32)) {
          this.markProvEscaping(p, ESC_CONSTRUCTOR, node.line, node.fileId, false);
        }
      }
      let arg = node.firstChild;
      let argIdx = 1;
      while (arg != null) {
        let ap = this.analyzeExpr(arg, null, depth + 1);
        if (ctorFnIdx >= 0 && argIdx < MAX_TRACKED_PARAMS) {
          if ((ctorEscapes & ((1 as u32) << (argIdx as u32))) != (0 as u32)) {
            this.markProvEscaping(ap, ESC_CONSTRUCTOR, node.line, node.fileId, false);
          }
        } else if (ctorFnIdx < 0) {
          // No constructor found: conservative if arg is pointer
          this.markProvEscaping(ap, ESC_CONSTRUCTOR, node.line, node.fileId, false);
        }
        arg = arg.next;
        argIdx += 1;
      }
      return p;
    }
    if (k == NodeKind.RecordLit) {
      let out = makeEmptyProv();
      let prop = node.firstChild;
      while (prop != null) {
        let pp = this.analyzeExpr(prop.right, null, depth + 1);
        out = mergeProv(out, pp);
        prop = prop.next;
      }
      if (node.nameLen > 0) {
        out.typeNamePtr = node.namePtr;
        out.typeNameLen = node.nameLen;
      }
      return out;
    }
    if (k == NodeKind.ArrayLit) {
      let out = makeEmptyProv();
      let el = node.firstChild;
      while (el != null) {
        let ep = this.analyzeExpr(el, null, depth + 1);
        this.markProvEscaping(ep, ESC_FIELD, node.line, node.fileId, false);
        out = mergeProv(out, ep);
        el = el.next;
      }
      return out;
    }
    if (k == NodeKind.Call) {
      let callee = node.left;
      if (callee != null && callee.kind == NodeKind.Ident) {
        let cname = callee.nameView();

        // Detect manual scratch usage inside function body
        if (
          fnS.isAllocatorInternal == 0 &&
          (
            svEqLit(cname, "scratchMark" as u8*, 11) ||
            svEqLit(cname, "scratchAlloc" as u8*, 12) ||
            svEqLit(cname, "scratchAllocUninit" as u8*, 18) ||
            svEqLit(cname, "scratchReset" as u8*, 12) ||
            svEqLit(cname, "scratchMarkPool" as u8*, 15) ||
            svEqLit(cname, "scratchAllocPool" as u8*, 16) ||
            svEqLit(cname, "scratchAllocPoolUninit" as u8*, 22) ||
            svEqLit(cname, "scratchResetPool" as u8*, 16)
          )
        ) {
          if (fnS.hasManualScratch == 0) {
            fnS.hasManualScratch = 1;
            this.changed = 1;
          }
        }

        // Direct `alloc(n)` / `allocUninit(n)` site
        if (svEqLit(cname, "alloc" as u8*, 5) || svEqLit(cname, "allocUninit" as u8*, 11)) {
          let arg0 = node.firstChild;
          let knownSz = this.evalConstIntExpr(arg0);
          if (arg0 != null) this.analyzeExpr(arg0, null, depth + 1);
          let siteIdx = this.findOrCreateSite(fnS, SITE_ALLOC_CALL, node, enclosingLet, knownSz, -1);
          let p = makeEmptyProv();
          if (siteIdx >= 0) {
            p.siteIdx = siteIdx;
            if (siteIdx < 32) p.siteMask = (1 as u32) << (siteIdx as u32);
          }
          return p;
        }

        // Query closed-world callee summary
        this.queryClosedWorldCallee(cname);

        let pEsc = this.qParamEscapes;
        let rAlias = this.qRetAliasesParam;
        let rFresh = this.qRetFresh;
        let isExt = this.qIsExtern;
        let primIdx = this.qPrimaryFnIdx;
        if (this.qHasManualScratch != 0 && fnS.isAllocatorInternal == 0 && fnS.hasManualScratch == 0) {
          fnS.hasManualScratch = 1;
          this.changed = 1;
        }

        let retProv = makeEmptyProv();
        if (primIdx >= 0) {
          if (primIdx == fnS.idx) fnS.isRecursive = 1;
          let pf = this.getFn(primIdx);
          retProv.typeNamePtr = pf.retTypeNamePtr;
          retProv.typeNameLen = pf.retTypeNameLen;
          if (pf.retEscapesGlobal != 0) retProv.isGlobalOrStatic = 1;
        }
        let arg = node.firstChild;
        let ai = 0;
        while (arg != null) {
          let ap = this.analyzeExpr(arg, null, depth + 1);
          if (ai < MAX_TRACKED_PARAMS) {
            let bit = (1 as u32) << (ai as u32);
            if ((pEsc & bit) != (0 as u32)) {
              let reason = ESC_EXTERN if isExt != 0 else ESC_CALL;
              this.markProvEscaping(ap, reason, node.line, node.fileId, false);
            }
            if ((rAlias & bit) != (0 as u32)) {
              retProv = mergeProv(retProv, ap);
            }
          } else {
            this.markProvEscaping(ap, ESC_CALL, node.line, node.fileId, false);
          }
          arg = arg.next;
          ai += 1;
        }

        // If callee returns a fresh allocation, register a SITE_FRESH_CALL for context-sensitive specialization!
        if (rFresh != 0 && primIdx >= 0) {
          let fSiteIdx = this.findOrCreateSite(fnS, SITE_FRESH_CALL, node, enclosingLet, -1, primIdx);
          if (fSiteIdx >= 0) {
            let fp = makeEmptyProv();
            fp.siteIdx = fSiteIdx;
            if (fSiteIdx < 32) fp.siteMask = (1 as u32) << (fSiteIdx as u32);
            retProv = mergeProv(retProv, fp);
          }
        }
        return retProv;
      } else if (callee != null && callee.kind == NodeKind.Member) {
        let baseExpr = callee.left;
        let methName = callee.nameView();

        // Special builtin: `memory.grow(pages)`
        if (
          baseExpr != null &&
          baseExpr.kind == NodeKind.Ident &&
          nodeNameEq(baseExpr, "memory" as u8*, 6) &&
          svEqLit(methName, "grow" as u8*, 4)
        ) {
          let arg = node.firstChild;
          while (arg != null) {
            this.analyzeExpr(arg, null, depth + 1);
            arg = arg.next;
          }
          return makeEmptyProv();
        }

        // Determine static call (`Type.method(...)`) vs instance call (`obj.method(...)`)
        let isStaticCall = false;
        let resolvedTypeName = StringView.new(0, 0);
        if (
          baseExpr != null &&
          baseExpr.kind == NodeKind.Ident &&
          this.findLocalIdx(baseExpr.namePtr, baseExpr.nameLen) < 0 &&
          !this.isGlobalName(baseExpr.namePtr, baseExpr.nameLen)
        ) {
          let bName = baseExpr.nameView();
          if (
            this.findStructEntry(baseExpr.namePtr, baseExpr.nameLen) != null ||
            svEqLit(bName, "StringView" as u8*, 10) ||
            svEqLit(bName, "Path" as u8*, 4) ||
            svEqLit(bName, "Heap" as u8*, 4) ||
            svEqLit(bName, "Arena" as u8*, 5) ||
            svEqLit(bName, "Scratch" as u8*, 7)
          ) {
            isStaticCall = true;
            resolvedTypeName = bName;
          }
        }

        if (!isStaticCall && baseExpr != null) {
          if (baseExpr.kind == NodeKind.Ident) {
            let blIdx = this.findLocalIdx(baseExpr.namePtr, baseExpr.nameLen);
            if (blIdx >= 0) {
              let bl = this.getLocal(blIdx);
              if (bl.typeNameLen > 0) {
                resolvedTypeName = StringView.new(bl.typeNamePtr, bl.typeNameLen as isize);
              }
            }
          }
          if (resolvedTypeName.len == 0) {
            let recTy = inferExprTypeNode(this.prog, fnS.node, baseExpr, 0);
            if (recTy != null && recTy.kind == NodeKind.TypeNamed && recTy.nameLen > 0) {
              resolvedTypeName = recTy.nameView();
            }
          }
        }

        if (resolvedTypeName.len > 0) {
          let fullName = makeMethodName(resolvedTypeName, methName);
          this.queryClosedWorldCallee(fullName);

          let pEsc = this.qParamEscapes;
          let rAlias = this.qRetAliasesParam;
          let rFresh = this.qRetFresh;
          let isExt = this.qIsExtern;
          let primIdx = this.qPrimaryFnIdx;
          if (
            fnS.isAllocatorInternal == 0 &&
            fnS.hasManualScratch == 0 &&
            (this.qHasManualScratch != 0 || svEqLit(fullName, "Scratch_allocate" as u8*, 16))
          ) {
            fnS.hasManualScratch = 1;
            this.changed = 1;
          }

          let retProv = makeEmptyProv();
          if (primIdx >= 0) {
            let pf = this.getFn(primIdx);
            retProv.typeNamePtr = pf.retTypeNamePtr;
            retProv.typeNameLen = pf.retTypeNameLen;
          } else if (svEqLit(resolvedTypeName, "StringView" as u8*, 10) && (svEqLit(methName, "new" as u8*, 3) || svEqLit(methName, "fromBytes" as u8*, 9) || svEqLit(methName, "fromCString" as u8*, 11) || svEqLit(methName, "slice" as u8*, 5) || svEqLit(methName, "trim" as u8*, 4) || svEqLit(methName, "add" as u8*, 3))) {
            retProv.typeNamePtr = "StringView" as usize;
            retProv.typeNameLen = 10;
          }
          let ai = 0;

          if (!isStaticCall && baseExpr != null) {
            let recProv = this.analyzeExpr(baseExpr, null, depth + 1);
            let bit0 = 1 as u32;
            if ((pEsc & bit0) != (0 as u32)) {
              let reason = ESC_EXTERN if isExt != 0 else ESC_CALL;
              this.markProvEscaping(recProv, reason, node.line, node.fileId, false);
            }
            if ((rAlias & bit0) != (0 as u32)) {
              retProv = mergeProv(retProv, recProv);
            }
            ai = 1;
          }

          let arg = node.firstChild;
          while (arg != null) {
            let ap = this.analyzeExpr(arg, null, depth + 1);
            if (ai < MAX_TRACKED_PARAMS) {
              let bit = (1 as u32) << (ai as u32);
              if ((pEsc & bit) != (0 as u32)) {
                let reason = ESC_EXTERN if isExt != 0 else ESC_CALL;
                this.markProvEscaping(ap, reason, node.line, node.fileId, false);
              }
              if ((rAlias & bit) != (0 as u32)) {
                retProv = mergeProv(retProv, ap);
              }
            } else {
              this.markProvEscaping(ap, ESC_CALL, node.line, node.fileId, false);
            }
            arg = arg.next;
            ai += 1;
          }

          // Static method calls (`Type.method(...)`) returning a fresh allocation can also be specialized
          // directly to `Type_method__ms_scratch(...)`!
          if (rFresh != 0 && primIdx >= 0 && isStaticCall) {
            let fSiteIdx = this.findOrCreateSite(fnS, SITE_FRESH_CALL, node, enclosingLet, -1, primIdx);
            if (fSiteIdx >= 0) {
              let fp = makeEmptyProv();
              fp.siteIdx = fSiteIdx;
              if (fSiteIdx < 32) fp.siteMask = (1 as u32) << (fSiteIdx as u32);
              retProv = mergeProv(retProv, fp);
            }
          }
          return retProv;
        }

        // Unresolved receiver type: conservative indirect call
        if (baseExpr != null) {
          let bp = this.analyzeExpr(baseExpr, null, depth + 1);
          this.markProvEscaping(bp, ESC_INDIRECT, node.line, node.fileId, false);
        }
        let arg = node.firstChild;
        while (arg != null) {
          let ap = this.analyzeExpr(arg, null, depth + 1);
          this.markProvEscaping(ap, ESC_INDIRECT, node.line, node.fileId, false);
          arg = arg.next;
        }
        let rp = makeEmptyProv();
        rp.isGlobalOrStatic = 1;
        return rp;
      } else {
        // Indirect call (function pointer / closure): conservatively assume all arguments escape
        if (callee != null) this.analyzeExpr(callee, null, depth + 1);
        let arg = node.firstChild;
        while (arg != null) {
          let ap = this.analyzeExpr(arg, null, depth + 1);
          this.markProvEscaping(ap, ESC_INDIRECT, node.line, node.fileId, false);
          arg = arg.next;
        }
        let rp = makeEmptyProv();
        rp.isGlobalOrStatic = 1;
        return rp;
      }
    }
    if (k == NodeKind.Block) {
      let lastProv = makeEmptyProv();
      let st = node.firstChild;
      while (st != null) {
        if (st.next == null && st.kind != NodeKind.Let && st.kind != NodeKind.Return && st.kind != NodeKind.ExprStmt) {
          lastProv = this.analyzeExpr(st, enclosingLet, depth + 1);
        } else {
          this.analyzeStmt(st, depth + 1);
        }
        st = st.next;
      }
      return lastProv;
    }

    // Generic fallback walk
    if (node.left != null) this.analyzeExpr(node.left, null, depth + 1);
    if (node.right != null) this.analyzeExpr(node.right, null, depth + 1);
    return makeEmptyProv();
  }

  private analyzeStmt(stmt: AstNode?, depth: i32): void {
    if (stmt == null || depth > 128) return;
    let fnS = this.curFn;
    if (fnS == null) return;
    let k = stmt.kind;

    if (k == NodeKind.Block) {
      let savedLocalCount = this.localCount;
      let c = stmt.firstChild;
      while (c != null) {
        this.analyzeStmt(c, depth + 1);
        c = c.next;
      }
      this.localCount = savedLocalCount;
      return;
    }
    if (k == NodeKind.Let) {
      // Validate `@alloc(...)` on any `Let` even if its initializer is not an allocation site
      let letTier = ALLOC_TIER_UNSET;
      if (stmt.extra != null && this.collectingSites != 0) {
        letTier = parseAllocAnnotation(stmt.extra, false).tier;
      }

      let initProv = makeEmptyProv();
      if (stmt.right != null) {
        initProv = this.analyzeExpr(stmt.right, stmt, depth + 1);
      }

      if (stmt.nameLen > 0) {
        let tPtr: usize = initProv.typeNamePtr;
        let tLen: i32 = initProv.typeNameLen;
        let tn = stmt.typeNode;
        if (tn != null && tn.kind == NodeKind.TypeNamed && nodeNameEq(tn, "opt" as u8*, 3) && tn.firstChild != null) {
          tn = tn.firstChild;
        }
        if (tn != null && tn.kind == NodeKind.TypeNamed && tn.nameLen > 0) {
          if (nodeNameEq(tn, "ptr" as u8*, 3) && this.isPureScalarTypeNode(tn.firstChild)) {
            tPtr = "__scalar_ptr" as usize;
            tLen = 12;
          } else {
            tPtr = tn.namePtr;
            tLen = tn.nameLen;
          }
        }
        let lIdx = this.addLocalSlot(stmt.namePtr, stmt.nameLen, tPtr, tLen, 0, -1, stmt);
        if (lIdx >= 0) {
          let l = this.getLocal(lIdx);
          l.paramMask = initProv.paramMask;
          l.siteIdx = initProv.siteIdx;
          l.siteMask = initProv.siteMask;
          l.isPtrDerivedUsize = initProv.isPtrDerivedUsize;
          l.isGlobalOrStatic = initProv.isGlobalOrStatic;
          if (letTier > 0) l.explicitTier = letTier;
          else if (initProv.siteIdx >= 0 && initProv.siteIdx < fnS.siteCount) {
            l.explicitTier = this.getSite(initProv.siteIdx).explicitTier;
          }
        }
        // Borrowed aliases (`let x = gGlobal`, `let x = param`, `let x = otherLocal`, `let x = obj.field`, `let x = arr[i]`)
        // do not own the value and must not run a scope-exit destructor in `raii.ms`.
        let rNode = stmt.right;
        if (
          rNode != null &&
          (rNode.kind == NodeKind.Ident || rNode.kind == NodeKind.Member || rNode.kind == NodeKind.Index) &&
          (initProv.isGlobalOrStatic != 0 || initProv.paramMask != (0 as u32) || initProv.isLocalObj != 0)
        ) {
          stmt.op = stmt.op | LET_FLAG_ESCAPES;
        }
        // `Weak<T>.upgrade()` returns a newly rcRetain'd strong reference: tag as `LET_FLAG_RC_OWNED`
        // so `raii.ms` releases it via `rcRelease` rather than calling `T_destructor` directly.
        if (this.hasRcRuntime != 0 && rNode != null && rNode.kind == NodeKind.Call && rNode.left != null) {
          let rCal = rNode.left;
          let isWeakUpgrade = false;
          if (rCal.kind == NodeKind.Member && nodeNameEq(rCal, "upgrade" as u8*, 7)) {
            isWeakUpgrade = true;
          } else if (rCal.kind == NodeKind.Ident) {
            let cView = this.stripModuleManglePrefix(rCal.nameView());
            if (
              cView.startsWith(StringView.fromCString("Weak__" as usize)) &&
              cView.endsWith(StringView.fromCString("_upgrade" as usize))
            ) {
              isWeakUpgrade = true;
            }
          }
          if (isWeakUpgrade) {
            stmt.op = stmt.op | LET_FLAG_RC_OWNED;
          }
        }
      }
      return;
    }
    if (k == NodeKind.ExprStmt) {
      if (stmt.left != null) this.analyzeExpr(stmt.left, null, depth + 1);
      return;
    }
    if (k == NodeKind.Return) {
      if (stmt.left != null) {
        let rp = this.analyzeExpr(stmt.left, null, depth + 1);
        this.markProvEscaping(rp, ESC_RETURN, stmt.line, stmt.fileId, true);
        if (rp.isGlobalOrStatic != 0) {
          if (fnS.retEscapesGlobal == 0) {
            fnS.retEscapesGlobal = 1;
            this.changed = 1;
          }
        }
        // Check if return value directly returns a fresh local allocation
        if (rp.siteIdx >= 0 && rp.siteIdx < fnS.siteCount && rp.paramMask == (0 as u32) && rp.isGlobalOrStatic == 0) {
          let s = this.getSite(rp.siteIdx);
          if ((s.kind == SITE_ALLOC_CALL || s.kind == SITE_NEW_EXPR) && s.escapesPersistent == 0) {
            if (fnS.retAllocatesFresh == 0 && fnS.retEscapesGlobal == 0) {
              fnS.retAllocatesFresh = 1;
              fnS.retFreshSite = s;
              fnS.retFreshSiteNode = s.node;
              fnS.retFreshSiteCount = 1;
              this.changed = 1;
            } else if (fnS.retFreshSiteNode != s.node) {
              fnS.retFreshSiteCount += 1;
            }
          } else if (s.escapesPersistent != 0 && fnS.retAllocatesFresh != 0) {
            fnS.retAllocatesFresh = 0;
            this.changed = 1;
          }
        } else if (rp.siteIdx == -2 || rp.paramMask != (0 as u32) || rp.isGlobalOrStatic != 0) {
          if (fnS.retAllocatesFresh != 0) {
            fnS.retAllocatesFresh = 0;
            this.changed = 1;
          }
        }
      }
      return;
    }
    if (k == NodeKind.If) {
      if (stmt.left != null) this.analyzeExpr(stmt.left, null, depth + 1);
      if (stmt.right != null) this.analyzeStmt(stmt.right, depth + 1);
      if (stmt.extra != null) this.analyzeStmt(stmt.extra, depth + 1);
      return;
    }
    if (k == NodeKind.While) {
      if (stmt.left != null) this.analyzeExpr(stmt.left, null, depth + 1);
      let prevDepth = this.curLoopDepth;
      let prevLoop = this.curLoopNode;
      this.curLoopDepth = prevDepth + 1;
      this.curLoopNode = stmt;
      // Analyze loop body twice so loop-carried assignments propagate within a single pass
      if (stmt.right != null) {
        this.analyzeStmt(stmt.right, depth + 1);
        if (this.checkingScoped == 0) {
          this.analyzeStmt(stmt.right, depth + 1);
        }
      }
      this.curLoopDepth = prevDepth;
      this.curLoopNode = prevLoop;
      return;
    }
    if (k == NodeKind.For) {
      let savedLocalCount = this.localCount;
      if (stmt.extra != null) this.analyzeStmt(stmt.extra, depth + 1);
      if (stmt.left != null) this.analyzeExpr(stmt.left, null, depth + 1);
      let prevDepth = this.curLoopDepth;
      let prevLoop = this.curLoopNode;
      this.curLoopDepth = prevDepth + 1;
      this.curLoopNode = stmt;
      if (stmt.firstChild != null) {
        this.analyzeStmt(stmt.firstChild, depth + 1);
        if (stmt.right != null) this.analyzeExpr(stmt.right, null, depth + 1);
        if (this.checkingScoped == 0) {
          this.analyzeStmt(stmt.firstChild, depth + 1);
        }
      } else if (stmt.right != null) {
        this.analyzeExpr(stmt.right, null, depth + 1);
      }
      this.curLoopDepth = prevDepth;
      this.curLoopNode = prevLoop;
      this.localCount = savedLocalCount;
      return;
    }
    if (k == NodeKind.Defer) {
      if (stmt.left != null) this.analyzeStmt(stmt.left, depth + 1);
      return;
    }
    if (k == NodeKind.Try) {
      if (stmt.left != null) this.analyzeStmt(stmt.left, depth + 1);
      if (stmt.right != null) this.analyzeStmt(stmt.right, depth + 1);
      return;
    }
    if (k == NodeKind.Throw) {
      if (stmt.left != null) {
        let tp = this.analyzeExpr(stmt.left, null, depth + 1);
        this.markProvEscaping(tp, ESC_RETURN, stmt.line, stmt.fileId, false);
      }
      return;
    }
    if (k == NodeKind.DeleteStmt) {
      if (stmt.left != null) this.analyzeExpr(stmt.left, null, depth + 1);
      return;
    }
  }

  private analyzeFunction(fnS: FnSummary, isFirstPass: bool): void {
    if (fnS.isExtern != 0 || fnS.node.right == null) return;
    this.curFn = fnS;
    this.localCount = 0;
    this.curLoopDepth = 0;
    this.curLoopNode = null;
    this.collectingSites = 1 if isFirstPass else 0;

    // Reload existing sites into `sitesArr`
    let sc = fnS.sitesHead;
    while (sc != null) {
      if (sc.id < MAX_SITES_PER_FN) this.setSite(sc.id, sc);
      sc = sc.next;
    }

    // Populate parameter slots (including parameter type names for method receiver resolution)
    let pNode = fnS.node.firstChild;
    let pi = 0;
    while (pNode != null && pi < fnS.paramCount) {
      if (pNode.kind == NodeKind.Param) {
        let ptPtr: usize = 0;
        let ptLen: i32 = 0;
        let ptn = pNode.typeNode;
        if (ptn != null && ptn.kind == NodeKind.TypeNamed && nodeNameEq(ptn, "opt" as u8*, 3) && ptn.firstChild != null) {
          ptn = ptn.firstChild;
        }
        if (ptn != null && ptn.kind == NodeKind.TypeNamed && ptn.nameLen > 0) {
          if (nodeNameEq(ptn, "ptr" as u8*, 3) && this.isPureScalarTypeNode(ptn.firstChild)) {
            ptPtr = "__scalar_ptr" as usize;
            ptLen = 12;
          } else {
            ptPtr = ptn.namePtr;
            ptLen = ptn.nameLen;
          }
        }
        this.addLocalSlot(pNode.namePtr, pNode.nameLen, ptPtr, ptLen, 1, pi, pNode);
        pi += 1;
      }
      pNode = pNode.next;
    }

    this.analyzeStmt(fnS.node.right, 0);

    // Sync reassigned flag from locals back to their owning AllocSite
    let li = 0;
    while (li < this.localCount) {
      let l = this.getLocal(li);
      if (l.isReassigned != 0 && l.siteIdx >= 0 && l.siteIdx < fnS.siteCount) {
        this.getSite(l.siteIdx).isReassigned = 1;
      }
      li += 1;
    }

    this.curFn = null;
  }

  private runFixedPoint(): void {
    let iter = 0;
    while (iter < 10) {
      this.changed = 0;
      let i = 0;
      while (i < this.fnCount) {
        this.analyzeFunction(this.getFn(i), iter == 0);
        i += 1;
      }
      if (this.changed == 0 && iter >= 1) break;
      iter += 1;
    }
  }

  private isClassWithDtor(ty: AstNode?): bool {
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.nameLen <= 0) return false;
    let se = this.findStructEntry(ty.namePtr, ty.nameLen);
    return se != null && se.isClass != 0 && se.hasDtor != 0;
  }

  private checkScopedEscapes(): void {
    let hasAnyScoped = false;
    let sc = this.structsHead;
    while (sc != null) {
      if (sc.isScoped != 0) {
        hasAnyScoped = true;
        break;
      }
      sc = sc.next;
    }
    if (!hasAnyScoped) return;
    this.checkingScoped = 1;
    let i = 0;
    while (i < this.fnCount) {
      let fnS = this.getFn(i);
      if (fnS.isExtern == 0 && fnS.isAllocatorInternal == 0 && fnS.node.right != null) {
        this.analyzeFunction(fnS, false);
      }
      i += 1;
    }
    this.checkingScoped = 0;
  }

  private getOrCreateRcDtorTrampoline(typeName: StringView): StringView {
    let b = new ByteBuffer(typeName.len + 12);
    b.writeString("__rc_dtor_" as u8*);
    b.writeView(typeName);
    b.writeByte(0);
    let trampName = StringView.fromBytes(b.data, typeName.len + 10);
    if (this.findFnIdxView(trampName) >= 0) return trampName;

    let dtorName = makeJoinedName(typeName, "_destructor" as u8*, 11);
    let fnNode = newNode(NodeKind.Fn, 1, 1);
    fnNode.setNameView(trampName);

    let param = newNode(NodeKind.Param, 1, 1);
    param.namePtr = "__p" as usize;
    param.nameLen = 3;
    param.typeNode = makeType("usize" as usize, 5, 1, 1);
    appendChild(fnNode, param);

    fnNode.extra = makeType("i32" as usize, 3, 1, 1);

    let body = makeBlock(1, 1);
    let castArg = newNode(NodeKind.Cast, 1, 1);
    castArg.left = makeIdent("__p" as usize, 3, 1, 1);
    castArg.typeNode = makeTypeView(typeName, 1, 1);
    let dtorCall = makeCall(makeIdentView(dtorName, 1, 1), 1, 1);
    appendChild(dtorCall, castArg);
    let callStmt = newNode(NodeKind.ExprStmt, 1, 1);
    callStmt.left = dtorCall;
    appendChild(body, callStmt);

    let retStmt = newNode(NodeKind.Return, 1, 1);
    retStmt.left = makeInt(0, 1, 1);
    appendChild(body, retStmt);
    fnNode.right = body;

    appendChild(this.prog, fnNode);

    if (this.fnCount < MAX_FN_COUNT) {
      let tf = new FnSummary();
      tf.idx = this.fnCount;
      tf.node = fnNode;
      tf.namePtr = trampName.data as usize;
      tf.nameLen = trampName.len as i32;
      tf.isAllocatorInternal = 1;
      tf.scratchCloneIdx = -1;
      tf.poolCloneIdx = -1;
      this.setFn(this.fnCount, tf);
      this.fnCount += 1;
    }
    return trampName;
  }

  private attachRcDtorToSite(s: AllocSite, ty: AstNode): void {
    let trampName = this.getOrCreateRcDtorTrampoline(ty.nameView());
    let ln = s.letNode;
    let n = s.node;
    let line = n.line;
    let col = n.col;
    if (ln != null && ln.kind == NodeKind.Let && ln.nameLen > 0 && ln.right == n) {
      let call = makeCall(makeIdent("rcSetRawDtor" as usize, 12, line, col), line, col);
      let ptrCast = newNode(NodeKind.Cast, line, col);
      ptrCast.left = makeIdentView(ln.nameView(), line, col);
      ptrCast.typeNode = makeType("usize" as usize, 5, line, col);
      appendChild(call, ptrCast);
      let fnAddrCall = makeCall(makeIdent("fnAddr" as usize, 6, line, col), line, col);
      appendChild(fnAddrCall, makeIdentView(trampName, line, col));
      let fnCast = newNode(NodeKind.Cast, line, col);
      fnCast.left = fnAddrCall;
      fnCast.typeNode = makeType("usize" as usize, 5, line, col);
      appendChild(call, fnCast);
      let es = newNode(NodeKind.ExprStmt, line, col);
      es.left = call;
      es.next = ln.next;
      ln.next = es;
    } else {
      let innerNew = newNode(NodeKind.NewExpr, line, col);
      innerNew.op = n.op;
      innerNew.typeNode = n.typeNode;
      innerNew.extra = n.extra;
      innerNew.firstChild = n.firstChild;

      let tb = new ByteBuffer(20);
      tb.writeString("__rc_t" as u8*);
      tb.writeDecimalI32(this.rcTmpCounter);
      this.rcTmpCounter += 1;
      let tmpName = tb.toView();

      let tmpLet = makeLetView(tmpName, innerNew, line, col);
      tmpLet.typeNode = makeTypeView(ty.nameView(), line, col);

      let call = makeCall(makeIdent("rcSetRawDtor" as usize, 12, line, col), line, col);
      let ptrCast = newNode(NodeKind.Cast, line, col);
      ptrCast.left = makeIdentView(tmpName, line, col);
      ptrCast.typeNode = makeType("usize" as usize, 5, line, col);
      appendChild(call, ptrCast);
      let fnAddrCall = makeCall(makeIdent("fnAddr" as usize, 6, line, col), line, col);
      appendChild(fnAddrCall, makeIdentView(trampName, line, col));
      let fnCast = newNode(NodeKind.Cast, line, col);
      fnCast.left = fnAddrCall;
      fnCast.typeNode = makeType("usize" as usize, 5, line, col);
      appendChild(call, fnCast);
      let es = newNode(NodeKind.ExprStmt, line, col);
      es.left = call;

      let resIdent = makeIdentView(tmpName, line, col);

      n.kind = NodeKind.Block;
      n.op = 0;
      n.left = null;
      n.right = null;
      n.extra = null;
      n.typeNode = null;
      n.firstChild = null;
      appendChild(n, tmpLet);
      appendChild(n, es);
      appendChild(n, resIdent);
    }
  }

  // Phase 3: Compute inferred placement tiers, verify `@alloc(...)` assertions, emit lints and `--explain-alloc`.
  private classifyAndVerify(): void {
    let stackLimit = getStackAllocLimit();
    let fallbackMode = getAllocFallback();
    let explain = getExplainAlloc();
    let warnRedundantStack = getWarnRedundantStackGuard();
    let warnPtrLaunder = getWarnPtrLaunder();
    let autoEnabled = getAutoPlacementEnabled();

    let fi = 0;
    while (fi < this.fnCount) {
      let fnS = this.getFn(fi);

      // 1. Verify `@alloc(NoRetain)` on non-extern functions
      if (fnS.isExtern == 0 && fnS.hasNoRetainAnn != 0 && fnS.paramEscapes != (0 as u32)) {
        let pi = 0;
        while (pi < fnS.paramCount) {
          let bit = (1 as u32) << (pi as u32);
          if ((fnS.paramEscapes & bit) != (0 as u32)) {
            let pName = StringView.new((fnS.paramNamePtrs as usize*)[pi], (fnS.paramNameLens as i32*)[pi] as isize);
            let escLine = (fnS.paramEscapeLines as i32*)[pi];
            let escReason = (fnS.paramEscapeReasons as i32*)[pi];
            let an = fnS.noRetainAnnNode;
            let mb = new ByteBuffer(192);
            mb.writeString("function '" as u8*);
            mb.writeView(StringView.new(fnS.namePtr, fnS.nameLen as isize));
            mb.writeString("' marked @alloc(NoRetain) retains parameter '" as u8*);
            mb.writeView(pName);
            mb.writeString("' at line " as u8*);
            mb.writeDecimalI32(escLine);
            mb.writeString(" (" as u8*);
            mb.writeString(escapeReasonStr(escReason));
            mb.writeString(")" as u8*);
            let fid = an.fileId if (an != null && an.fileId > 0) else fnS.node.fileId;
            let ln = an.line if (an != null && an.line > 0) else fnS.node.line;
            let cl = an.col if (an != null && an.col > 0) else fnS.node.col;
            diagErrorAtFileId(fid, ln, cl, mb.toView());
            break;
          }
          pi += 1;
        }
      }

      // 2. Classify each allocation site in `fnS`
      let s = fnS.sitesHead;
      while (s != null) {
        let escapes = s.escapesReturn != 0 || s.escapesPersistent != 0;
        let inferred = ALLOC_TIER_ARENA;

        if (fnS.isAllocatorInternal != 0) {
          inferred = ALLOC_TIER_ARENA;
        } else if (this.isReturnedValueStructSelfAlloc(fnS, s) && s.knownSize > 0 && s.knownSize <= stackLimit) {
          // Value struct constructor `this = alloc(sizeof(T))`: copied by value into caller frame on return!
          inferred = ALLOC_TIER_STACK;
        } else if (!escapes) {
          // Non-escaping local!
          if (s.kind == SITE_FRESH_CALL) {
            // Fresh-allocating callee (`joinPaths`, `readFileToStringView`) called from non-escaping site:
            // specialize callee to allocate directly in caller's dual-scratch pool 1 (zero copies!),
            // unless it escapes its enclosing loop iteration (which may reset pool 1 per iteration).
            if (s.escapesLoopOuter != 0) {
              inferred = ALLOC_TIER_ARENA;
            } else {
              inferred = ALLOC_TIER_SCRATCH_B if this.hasScratchRuntime != 0 else ALLOC_TIER_ARENA;
            }
          } else if (s.escapesLoopOuter != 0) {
            // Escapes loop iteration into outer local: cannot use loop-reclaimed __sp or a loop-reset pool.
            inferred = ALLOC_TIER_ARENA;
          } else if (s.knownSize > 0 && s.knownSize <= stackLimit) {
            inferred = ALLOC_TIER_STACK;
          } else if (this.hasScratchRuntime != 0) {
            inferred = ALLOC_TIER_SCRATCH;
          } else {
            inferred = ALLOC_TIER_STACK;
          }
        } else if (
          s.escapesPersistent == 0 &&
          s.escapesReturn != 0 &&
          fallbackMode == ALLOC_FALLBACK_HEAP &&
          this.hasHeapRuntime != 0 &&
          fnS.isExport == 0 &&
          fnS.isAddressTaken == 0
        ) {
          // Single-owner return under `--alloc-fallback=heap`
          inferred = ALLOC_TIER_HEAP;
        } else if (
          fallbackMode == ALLOC_FALLBACK_RC &&
          this.hasRcRuntime != 0 &&
          (s.kind == SITE_NEW_EXPR || s.kind == SITE_ALLOC_CALL)
        ) {
          // Shared / escaping Tier-4 fallback under `--alloc-fallback=rc` (Perceus-style elided RC)
          inferred = ALLOC_TIER_RC;
        } else if (
          this.hasRcRuntime != 0 &&
          s.kind == SITE_NEW_EXPR &&
          this.isClassWithDtor(s.node.typeNode)
        ) {
          // Escaping class with `destructor()` auto-promotes to intrusive RC
          inferred = ALLOC_TIER_RC;
        } else {
          inferred = ALLOC_TIER_ARENA;
        }

        if (warnPtrLaunder && fnS.isAllocatorInternal == 0 && s.escapeReason == ESC_PTR_LAUNDER) {
          let mb = new ByteBuffer(192);
          mb.writeString("pointer cast to usize stored in memory at line " as u8*);
          mb.writeDecimalI32(s.escapeLine);
          mb.writeString("; consider typed pointers so static analysis can track lifetime" as u8*);
          diagWarnAtFileId(s.node.fileId, s.node.line, s.node.col, mb.toView());
        }

        s.inferredTier = inferred;
        s.finalTier = inferred if autoEnabled else ALLOC_TIER_ARENA;

        // 3. Verify explicit `@alloc(...)` override and emit lints
        if (s.explicitTier != ALLOC_TIER_UNSET) {
          let ex = s.explicitTier;
          let an = s.explicitAnnNode;
          let fid = an.fileId if (an != null && an.fileId > 0) else s.node.fileId;
          let ln = an.line if (an != null && an.line > 0) else s.node.line;
          let cl = an.col if (an != null && an.col > 0) else s.node.col;
          let bindName = s.letNode.nameView() if s.letNode != null else StringView.fromCString("<alloc>" as usize);

          if ((ex == ALLOC_TIER_STACK || ex == ALLOC_TIER_SCRATCH) && escapes) {
            // Compile error: unsafe stack/scratch annotation on escaping value
            let mb = new ByteBuffer(224);
            mb.writeString("cannot place '" as u8*);
            mb.writeView(bindName);
            mb.writeString("' in " as u8*);
            mb.writeString(tierNameStr(ex));
            mb.writeString(": value escapes at line " as u8*);
            mb.writeDecimalI32(s.escapeLine);
            mb.writeString(" (" as u8*);
            mb.writeString(escapeReasonStr(s.escapeReason));
            mb.writeString(")" as u8*);
            diagErrorAtFileId(fid, ln, cl, mb.toView());
            s.finalTier = ALLOC_TIER_ARENA;
          } else if (ex == ALLOC_TIER_STACK && s.escapesLoopOuter != 0) {
            let mb = new ByteBuffer(192);
            mb.writeString("cannot place '" as u8*);
            mb.writeView(bindName);
            mb.writeString("' in Stack: escapes enclosing loop iteration at line " as u8*);
            mb.writeDecimalI32(s.escapeLine);
            mb.writeString("; use @alloc(Scratch)" as u8*);
            diagErrorAtFileId(fid, ln, cl, mb.toView());
            s.finalTier = ALLOC_TIER_SCRATCH if this.hasScratchRuntime != 0 else ALLOC_TIER_ARENA;
          } else if (ex == ALLOC_TIER_STACK && s.knownSize > stackLimit) {
            let mb = new ByteBuffer(192);
            mb.writeString("allocation '" as u8*);
            mb.writeView(bindName);
            mb.writeString("' (" as u8*);
            mb.writeDecimalI32(s.knownSize);
            mb.writeString("B) exceeds target stack limit (" as u8*);
            mb.writeDecimalI32(stackLimit);
            mb.writeString("B); consider @alloc(Scratch)" as u8*);
            diagWarnAtFileId(fid, ln, cl, mb.toView());
            s.finalTier = ALLOC_TIER_STACK;
          } else if (ex == ALLOC_TIER_HEAP && this.hasHeapRuntime == 0) {
            diagErrorAtFileId(
              fid,
              ln,
              cl,
              StringView.fromCString("@alloc(Heap) requires @modelscript/std/mem/heap runtime" as usize)
            );
            s.finalTier = ALLOC_TIER_ARENA;
          } else {
            // Check redundant / suboptimal warnings
            if (ex == ALLOC_TIER_ARENA || ex == ALLOC_TIER_HEAP) {
              if (!escapes) {
                let mb = new ByteBuffer(192);
                mb.writeString("'" as u8*);
                mb.writeView(bindName);
                mb.writeString("' does not escape; removing @alloc(" as u8*);
                mb.writeString(tierNameStr(ex));
                mb.writeString(") allows " as u8*);
                mb.writeString(tierNameStr(inferred));
                mb.writeString(" placement" as u8*);
                diagWarnAtFileId(fid, ln, cl, mb.toView());
              } else if (ex == inferred) {
                let mb = new ByteBuffer(160);
                mb.writeString("redundant @alloc(" as u8*);
                mb.writeString(tierNameStr(ex));
                mb.writeString("): '" as u8*);
                mb.writeView(bindName);
                mb.writeString("' is already placed in " as u8*);
                mb.writeString(tierNameStr(ex));
                diagWarnAtFileId(fid, ln, cl, mb.toView());
              }
            } else if ((ex == ALLOC_TIER_STACK || ex == ALLOC_TIER_SCRATCH) && warnRedundantStack) {
              let sameTier = (ex == inferred) || (ex == ALLOC_TIER_SCRATCH && inferred == ALLOC_TIER_SCRATCH_B);
              if (sameTier) {
                let mb = new ByteBuffer(160);
                mb.writeString("redundant @alloc(" as u8*);
                mb.writeString(tierNameStr(ex));
                mb.writeString("): '" as u8*);
                mb.writeView(bindName);
                mb.writeString("' is already placed in " as u8*);
                mb.writeString(tierNameStr(ex));
                diagWarnAtFileId(fid, ln, cl, mb.toView());
              }
            }
            if (ex == ALLOC_TIER_SCRATCH && s.kind == SITE_FRESH_CALL) {
              s.finalTier = ALLOC_TIER_SCRATCH_B if this.hasScratchRuntime != 0 else ALLOC_TIER_ARENA;
            } else {
              s.finalTier = ex;
            }
          }
        }

        // 4. Print `--explain-alloc` report
        if (explain && fnS.isAllocatorInternal == 0) {
          this.printExplainLine(fnS, s);
        }

        s = s.next;
      }
      fi += 1;
    }
  }

  private printExplainLine(fnS: FnSummary, s: AllocSite): void {
    let b = new ByteBuffer(224);
    let fp = diagFilePathForId(s.node.fileId);
    if (fp.isValid() && fp.len > 0) {
      b.writeView(fp);
      b.writeByte(58);
    }
    b.writeDecimalI32(s.node.line);
    b.writeByte(58);
    b.writeDecimalI32(s.node.col);
    b.writeString(": alloc [" as u8*);
    b.writeView(StringView.new(fnS.namePtr, fnS.nameLen as isize));
    if (s.letNode != null && s.letNode.nameLen > 0) {
      b.writeString(" :: " as u8*);
      b.writeView(s.letNode.nameView());
    }
    b.writeString("] -> " as u8*);
    b.writeString(tierNameStr(s.finalTier));
    if (s.finalTier == ALLOC_TIER_SCRATCH_B) {
      b.writeString(" (zero-copy caller pool)" as u8*);
    }
    b.writeString(" [" as u8*);
    b.writeString(escapeReasonStr(s.escapeReason));
    if (s.escapeLine > 0) {
      b.writeString(" @ line " as u8*);
      b.writeDecimalI32(s.escapeLine);
    }
    b.writeString("]\n" as u8*);
    printError(b.data as usize, b.len);
  }

  // Phase 4: Clone a fresh-allocating callee (`fnS`) into `fnName__ms_scratch` whose returned fresh
  // allocation writes directly into dual-scratch pool 1 (`scratchAllocPool(1, ...)`), with zero copies.
  private getOrCreateScratchClone(callee: FnSummary): StringView {
    if (callee.scratchCloneIdx >= 0) {
      let existing = this.getFn(callee.scratchCloneIdx);
      return StringView.new(existing.namePtr, existing.nameLen as isize);
    }
    let freshSite = callee.retFreshSite;
    if (
      this.hasScratchRuntime == 0 ||
      this.cloneCount >= MAX_SPECIALIZE_CLONES ||
      this.fnCount >= MAX_FN_COUNT ||
      callee.isExtern != 0 ||
      callee.isAllocatorInternal != 0 ||
      callee.isScratchClone != 0 ||
      callee.usesPool1Auto != 0 ||
      callee.retEscapesGlobal != 0 ||
      callee.retAliasesParam != (0 as u32) ||
      callee.retFreshSiteCount != 1 ||
      freshSite == null ||
      freshSite.escapesPersistent != 0 ||
      freshSite.isReassigned != 0 ||
      callee.retFreshSiteNode == null ||
      callee.isRecursive != 0 ||
      callee.bodyStmtCount > MAX_CLONE_BODY_STMTS
    ) {
      return StringView.new(0, 0);
    }

    let origFn = callee.node;
    let cloneFn = cloneAstSubstIdent(origFn, 0, 0, 0, 0);
    if (cloneFn == null) return StringView.new(0, 0);

    let cloneName = makeJoinedName(StringView.new(callee.namePtr, callee.nameLen as isize), "__ms_scratch" as u8*, 12);
    cloneFn.setNameView(cloneName);
    cloneFn.op = cloneFn.op & (~DECL_FLAG_EXPORT); // internal clone

    // Rewrite the matching fresh allocation site in `cloneFn`'s body to allocate from pool 1
    let targetLine = callee.retFreshSiteNode.line;
    let targetCol = callee.retFreshSiteNode.col;
    let targetKind = callee.retFreshSiteNode.kind;
    let rewritten = this.rewriteCloneAllocSite(cloneFn.right, targetKind, targetLine, targetCol, 0);
    if (rewritten == 0) return StringView.new(0, 0);

    appendChild(this.prog, cloneFn);

    let cf = new FnSummary();
    cf.idx = this.fnCount;
    cf.node = cloneFn;
    cf.namePtr = cloneName.data as usize;
    cf.nameLen = cloneName.len as i32;
    cf.isScratchClone = 1;
    cf.scratchCloneIdx = -1;
    cf.poolCloneIdx = -1;
    this.setFn(this.fnCount, cf);
    callee.scratchCloneIdx = this.fnCount;
    this.fnCount += 1;
    this.cloneCount += 1;
    return cloneName;
  }

  // Hidden `__allocPool: i32` specialization for large (> MAX_CLONE_BODY_STMTS), recursive,
  // or multi-return-site fresh-allocating functions (`fnName__ms_pool(..., __allocPool: i32)`).
  private getOrCreatePoolClone(callee: FnSummary): StringView {
    if (callee.poolCloneIdx >= 0) {
      let existing = this.getFn(callee.poolCloneIdx);
      return StringView.new(existing.namePtr, existing.nameLen as isize);
    }
    let freshSite = callee.retFreshSite;
    if (
      this.hasAllocInPoolRuntime == 0 ||
      this.hasScratchRuntime == 0 ||
      this.cloneCount >= MAX_SPECIALIZE_CLONES ||
      this.fnCount >= MAX_FN_COUNT ||
      callee.isExtern != 0 ||
      callee.isAllocatorInternal != 0 ||
      callee.isScratchClone != 0 ||
      callee.usesPool1Auto != 0 ||
      callee.retEscapesGlobal != 0 ||
      callee.retAliasesParam != (0 as u32) ||
      callee.retAllocatesFresh == 0 ||
      freshSite == null ||
      freshSite.escapesPersistent != 0 ||
      freshSite.isReassigned != 0
    ) {
      return StringView.new(0, 0);
    }

    let origFn = callee.node;
    let cloneFn = cloneAstSubstIdent(origFn, 0, 0, 0, 0);
    if (cloneFn == null) return StringView.new(0, 0);

    let cloneName = makeJoinedName(StringView.new(callee.namePtr, callee.nameLen as isize), "__ms_pool" as u8*, 9);
    cloneFn.setNameView(cloneName);
    cloneFn.op = cloneFn.op & (~DECL_FLAG_EXPORT);

    // Append hidden `__allocPool: i32` parameter
    let poolParam = newNode(NodeKind.Param, origFn.line, origFn.col);
    poolParam.namePtr = "__allocPool" as usize;
    poolParam.nameLen = 11;
    poolParam.typeNode = makeType("i32" as usize, 3, origFn.line, origFn.col);
    appendChild(cloneFn, poolParam);

    // Rewrite every fresh returned allocation site in `cloneFn`'s body to use `__allocPool`
    let rewritten = 0;
    let cs = callee.sitesHead;
    while (cs != null) {
      if ((cs.kind == SITE_ALLOC_CALL || cs.kind == SITE_NEW_EXPR) && cs.escapesReturn != 0 && cs.escapesPersistent == 0) {
        rewritten += this.rewritePoolCloneAllocSite(cloneFn.right, cs.node.kind, cs.node.line, cs.node.col, 0);
      }
      cs = cs.next;
    }
    if (rewritten == 0) return StringView.new(0, 0);

    // Forward `__allocPool` through any recursive self-calls inside `cloneFn`
    if (callee.isRecursive != 0) {
      this.rewritePoolCloneSelfCalls(cloneFn.right, StringView.new(callee.namePtr, callee.nameLen as isize), cloneName, 0);
    }

    appendChild(this.prog, cloneFn);

    let cf = new FnSummary();
    cf.idx = this.fnCount;
    cf.node = cloneFn;
    cf.namePtr = cloneName.data as usize;
    cf.nameLen = cloneName.len as i32;
    cf.isScratchClone = 1;
    cf.scratchCloneIdx = -1;
    cf.poolCloneIdx = -1;
    this.setFn(this.fnCount, cf);
    callee.poolCloneIdx = this.fnCount;
    this.fnCount += 1;
    this.cloneCount += 1;
    return cloneName;
  }

  private rewritePoolCloneAllocSite(node: AstNode?, targetKind: i32, line: i32, col: i32, depth: i32): i32 {
    if (node == null || depth > 128) return 0;
    let cur: AstNode? = node;
    let count = 0;
    while (cur != null) {
      let n = cur;
      if (n.kind == targetKind && n.line == line && n.col == col) {
        if (n.kind == NodeKind.Call) {
          let callee = n.left;
          if (callee != null && callee.kind == NodeKind.Ident && (nodeNameEq(callee, "alloc" as u8*, 5) || nodeNameEq(callee, "allocUninit" as u8*, 11))) {
            let useUninit = nodeNameEq(callee, "allocUninit" as u8*, 11);
            let fnNm = "allocInPoolUninit" as u8* if useUninit else "allocInPool" as u8*;
            let fnLen = 17 if useUninit else 11;
            n.left = makeIdent(fnNm as usize, fnLen, callee.line, callee.col);
            let poolArg = makeIdent("__allocPool" as usize, 11, n.line, n.col);
            poolArg.next = n.firstChild;
            n.firstChild = poolArg;
            count += 1;
          }
        } else if (n.kind == NodeKind.NewExpr) {
          n.op = ALLOC_TIER_SCRATCH_B;
          count += 1;
        }
      }
      if (n.left != null) count += this.rewritePoolCloneAllocSite(n.left, targetKind, line, col, depth + 1);
      if (n.right != null) count += this.rewritePoolCloneAllocSite(n.right, targetKind, line, col, depth + 1);
      if (n.firstChild != null) count += this.rewritePoolCloneAllocSite(n.firstChild, targetKind, line, col, depth + 1);
      if (n.extra != null && (n.kind == NodeKind.If || n.kind == NodeKind.For || n.kind == NodeKind.Ternary)) {
        count += this.rewritePoolCloneAllocSite(n.extra, targetKind, line, col, depth + 1);
      }
      cur = n.next;
    }
    return count;
  }

  private rewritePoolCloneSelfCalls(node: AstNode?, origName: StringView, cloneName: StringView, depth: i32): void {
    if (node == null || depth > 128) return;
    let cur: AstNode? = node;
    while (cur != null) {
      let n = cur;
      if (n.kind == NodeKind.Call && n.left != null && n.left.kind == NodeKind.Ident) {
        if (n.left.hasName(origName)) {
          n.left = makeIdentView(cloneName, n.left.line, n.left.col);
          appendChild(n, makeIdent("__allocPool" as usize, 11, n.line, n.col));
        }
      }
      if (n.left != null) this.rewritePoolCloneSelfCalls(n.left, origName, cloneName, depth + 1);
      if (n.right != null) this.rewritePoolCloneSelfCalls(n.right, origName, cloneName, depth + 1);
      if (n.firstChild != null) this.rewritePoolCloneSelfCalls(n.firstChild, origName, cloneName, depth + 1);
      if (n.extra != null && (n.kind == NodeKind.If || n.kind == NodeKind.For || n.kind == NodeKind.Ternary)) {
        this.rewritePoolCloneSelfCalls(n.extra, origName, cloneName, depth + 1);
      }
      cur = n.next;
    }
  }

  private rewriteCloneAllocSite(node: AstNode?, targetKind: i32, line: i32, col: i32, depth: i32): i32 {
    if (node == null || depth > 128) return 0;
    let cur: AstNode? = node;
    let count = 0;
    while (cur != null) {
      let n = cur;
      if (n.kind == targetKind && n.line == line && n.col == col) {
        if (n.kind == NodeKind.Call) {
          let callee = n.left;
          if (callee != null && callee.kind == NodeKind.Ident && (nodeNameEq(callee, "alloc" as u8*, 5) || nodeNameEq(callee, "allocUninit" as u8*, 11))) {
            let useUninit = nodeNameEq(callee, "allocUninit" as u8*, 11);
            let fnNm = "scratchAllocPoolUninit" as u8* if useUninit else "scratchAllocPool" as u8*;
            let fnLen = 22 if useUninit else 16;
            n.left = makeIdent(fnNm as usize, fnLen, callee.line, callee.col);
            let poolArg = makeInt(1, n.line, n.col);
            poolArg.next = n.firstChild;
            n.firstChild = poolArg;
            count += 1;
          }
        } else if (n.kind == NodeKind.NewExpr) {
          n.op = ALLOC_TIER_SCRATCH_B;
          count += 1;
        }
      }
      if (n.left != null) count += this.rewriteCloneAllocSite(n.left, targetKind, line, col, depth + 1);
      if (n.right != null) count += this.rewriteCloneAllocSite(n.right, targetKind, line, col, depth + 1);
      if (n.firstChild != null) count += this.rewriteCloneAllocSite(n.firstChild, targetKind, line, col, depth + 1);
      if (n.extra != null && (n.kind == NodeKind.If || n.kind == NodeKind.For || n.kind == NodeKind.Ternary)) {
        count += this.rewriteCloneAllocSite(n.extra, targetKind, line, col, depth + 1);
      }
      cur = n.next;
    }
    return count;
  }

  private freshMarkName(): StringView {
    let b = new ByteBuffer(24);
    b.writeString("__ms_sm" as u8*);
    b.writeDecimalI32(this.markCounter);
    this.markCounter += 1;
    return b.toView();
  }

  // Insert `let __ms_smN = scratchMarkPool(poolId); defer scratchResetPool(poolId, __ms_smN);` at the top of `blk`.
  private insertScratchScopeInBlock(blk: AstNode, poolId: i32): void {
    let line = blk.line;
    let col = blk.col;
    let mName = this.freshMarkName();

    let markCall = makeCall(makeIdent("scratchMarkPool" as usize, 15, line, col), line, col);
    appendChild(markCall, makeInt(poolId, line, col));
    let markLet = makeLetView(mName, markCall, line, col);

    let resetCall = makeCall(makeIdent("scratchResetPool" as usize, 16, line, col), line, col);
    appendChild(resetCall, makeInt(poolId, line, col));
    appendChild(resetCall, makeIdentView(mName, line, col));
    let resetStmt = newNode(NodeKind.ExprStmt, line, col);
    resetStmt.left = resetCall;
    let deferNode = newNode(NodeKind.Defer, line, col);
    deferNode.op = 0;
    deferNode.left = resetStmt;

    markLet.next = deferNode;
    deferNode.next = blk.firstChild;
    blk.firstChild = markLet;
  }

  private ensureLoopBodyBlock(loopNode: AstNode): AstNode? {
    if (loopNode.kind == NodeKind.While) {
      let body = loopNode.right;
      if (body == null) return null;
      if (body.kind == NodeKind.Block) return body;
      let blk = newNode(NodeKind.Block, body.line, body.col);
      blk.firstChild = body;
      loopNode.right = blk;
      return blk;
    }
    if (loopNode.kind == NodeKind.For) {
      let body = loopNode.firstChild;
      if (body == null) return null;
      if (body.kind == NodeKind.Block) return body;
      let blk = newNode(NodeKind.Block, body.line, body.col);
      blk.firstChild = body;
      loopNode.firstChild = blk;
      return blk;
    }
    return null;
  }

  private loopHasOuterEscape(fnS: FnSummary, targetLoop: AstNode, targetPool: i32): bool {
    let o = fnS.sitesHead;
    while (o != null) {
      if (o.loopNode == targetLoop && o.escapesLoopOuter != 0) {
        if (targetPool == 1 && (o.finalTier == ALLOC_TIER_SCRATCH_B || (o.finalTier == ALLOC_TIER_SCRATCH && fnS.hasManualScratch != 0))) {
          return true;
        }
        if (targetPool == 0 && o.finalTier == ALLOC_TIER_SCRATCH && fnS.hasManualScratch == 0) {
          return true;
        }
      }
      o = o.next;
    }
    return false;
  }

  // Phase 4: Rewrite allocation sites according to `s.finalTier` and insert automatic scratch scopes.
  // Extract the element/value type name after the last "__" separator in monomorphized container names
  // (e.g. `Vector__Resource` -> `Resource`, `Vector___m3_Resource` -> `_m3_Resource`).
  private extractContainerElemName(rawName: StringView): StringView {
    let lastSep: isize = -1;
    let i: isize = 0;
    while (i + 1 < rawName.len) {
      if (rawName.data[i] == 95u8 && rawName.data[i + 1] == 95u8) {
        lastSep = i;
      }
      i += 1;
    }
    if (lastSep < 0 || lastSep + 2 >= rawName.len) return StringView.new(0, 0);
    let elemName = rawName.slice(lastSep + 2, rawName.len);
    if (this.findStructEntry(elemName.data as usize, elemName.len as i32) != null) {
      return elemName;
    }
    // Handle module-mangled element names where separator + leading '_' forms "___mN_Name"
    if (lastSep > 0 && rawName.data[lastSep - 1] == 95u8) {
      let mangled = rawName.slice(lastSep + 1, rawName.len);
      if (this.findStructEntry(mangled.data as usize, mangled.len as i32) != null) {
        return mangled;
      }
    }
    return elemName;
  }

  // Static RC cycle-possibility detection (`--warn-rc-cycle`):
  // Builds a directed graph of strong class-to-class reference fields (ignoring `Weak<T>` and raw pointers)
  // and warns on any class that lies on a directed strong reference cycle.
  private rcCycleDfs(cur: i32, target: i32, adj: usize, visited: usize, depth: i32): bool {
    if (depth > 256) return false;
    let e = ((adj as usize*)[cur]) as RcCycleEdge?;
    while (e != null) {
      let nxt = e.toIdx;
      if (nxt == target) return true;
      if ((visited as u8*)[nxt] == 0u8) {
        (visited as u8*)[nxt] = 1u8;
        if (this.rcCycleDfs(nxt, target, adj, visited, depth + 1)) return true;
      }
      e = e.next;
    }
    return false;
  }

  private findClassIdxInTable(classes: usize, classCount: i32, namePtr: usize, nameLen: i32): i32 {
    let i = 0;
    while (i < classCount) {
      let se = ((classes as usize*)[i]) as StructSizeEntry;
      if (se.nameLen == nameLen && bytesSliceEqual(se.namePtr, se.nameLen, namePtr, nameLen)) {
        return i;
      }
      i += 1;
    }
    return -1;
  }

  private checkRcCycles(): void {
    let classCount = 0;
    let cur = this.structsHead;
    while (cur != null) {
      if (cur.isClass != 0 && cur.declNode != null) classCount += 1;
      cur = cur.next;
    }
    if (classCount == 0) return;

    let classes = alloc((classCount * 8) as usize);
    let idx = 0;
    cur = this.structsHead;
    while (cur != null) {
      if (cur.isClass != 0 && cur.declNode != null) {
        (classes as usize*)[idx] = cur as usize;
        idx += 1;
      }
      cur = cur.next;
    }

    let adj = alloc((classCount * 8) as usize);
    let ci = 0;
    while (ci < classCount) {
      let se = ((classes as usize*)[ci]) as StructSizeEntry;
      let decl = se.declNode;
      if (decl != null) {
        let f = decl.firstChild;
        while (f != null) {
          if (f.kind == NodeKind.Field && f.typeNode != null) {
            let ty: AstNode? = f.typeNode;
            let unwrapSteps = 0;
            while (ty != null && unwrapSteps < 4) {
              if (ty.kind == NodeKind.TypeNamed && ty.firstChild != null) {
                if (nodeNameEq(ty, "opt" as u8*, 3) || nodeNameEq(ty, "__own" as u8*, 5)) {
                  ty = ty.firstChild;
                  unwrapSteps += 1;
                  continue;
                }
              }
              break;
            }
            if (ty != null && ty.kind == NodeKind.TypeNamed && ty.nameLen > 0) {
              let rawName = ty.nameView();
              let stripped = this.stripModuleManglePrefix(rawName);
              // Ignore `Weak<T>` / `Weak__T` and raw pointers `ptr<T>`
              if (
                !svEqLit(stripped, "Weak" as u8*, 4) &&
                !stripped.startsWith(StringView.fromCString("Weak__" as usize)) &&
                !svEqLit(stripped, "ptr" as u8*, 3)
              ) {
                let targetIdx = -1;
                if (
                  stripped.startsWith(StringView.fromCString("Vector__" as usize)) ||
                  stripped.startsWith(StringView.fromCString("HashMap__" as usize))
                ) {
                  let elemName = this.extractContainerElemName(rawName);
                  if (elemName.len > 0) {
                    targetIdx = this.findClassIdxInTable(classes, classCount, elemName.data as usize, elemName.len as i32);
                  }
                } else {
                  targetIdx = this.findClassIdxInTable(classes, classCount, ty.namePtr, ty.nameLen);
                }
                if (targetIdx >= 0) {
                  let head = ((adj as usize*)[ci]) as RcCycleEdge?;
                  let edge = RcCycleEdge { toIdx: targetIdx, next: head };
                  (adj as usize*)[ci] = edge as usize;
                }
              }
            }
          }
          f = f.next;
        }
      }
      ci += 1;
    }

    let visited = alloc(classCount as usize);
    let u = 0;
    while (u < classCount) {
      let k = 0;
      while (k < classCount) {
        (visited as u8*)[k] = 0u8;
        k += 1;
      }
      if (this.rcCycleDfs(u, u, adj, visited, 0)) {
        let se = ((classes as usize*)[u]) as StructSizeEntry;
        let decl = se.declNode;
        if (decl != null) {
          let clsName = this.stripModuleManglePrefix(StringView.new(se.namePtr, se.nameLen as isize));
          let mb = new ByteBuffer(160);
          mb.writeString("class '" as u8*);
          mb.writeView(clsName);
          mb.writeString("' can form a reference cycle under RC; consider Weak<T> on back-references" as u8*);
          diagWarnAtFileId(decl.fileId, decl.line, decl.col, mb.toView());
        }
      }
      u += 1;
    }
  }

  // Auto-enable `ownRcValues()` / `ownRcElems()` on newly constructed `HashMap<K, V>` / `Vector<T>` locals:
  // - Under `--alloc-fallback=rc`: for any class or reference struct element/value type.
  // - Under default `--alloc-fallback=arena`: for any class with `destructor()` (which auto-promotes to RC on escape).
  private maybeAutoEnableContainerRc(s: AllocSite): void {
    let ln = s.letNode;
    if (ln == null || ln.kind != NodeKind.Let || ln.nameLen <= 0) return;
    let tn = s.node.typeNode;
    if (tn == null || tn.kind != NodeKind.TypeNamed || tn.nameLen <= 0) return;
    let rawName = tn.nameView();
    let stripped = this.stripModuleManglePrefix(rawName);
    let isMap = stripped.startsWith(StringView.fromCString("HashMap__" as usize));
    let isVec = stripped.startsWith(StringView.fromCString("Vector__" as usize));
    if (!isMap && !isVec) return;

    let elemName = this.extractContainerElemName(rawName);
    if (elemName.len <= 0) return;
    let se = this.findStructEntry(elemName.data as usize, elemName.len as i32);
    if (se == null) return;
    if (getAllocFallback() == ALLOC_FALLBACK_RC) {
      if (se.isClass == 0 && se.isRefStruct == 0) return;
    } else {
      if (se.isClass == 0 || se.hasDtor == 0) return;
    }

    let suffix = "_ownRcValues" as u8* if isMap else "_ownRcElems" as u8*;
    let suffixLen = 12 if isMap else 11;
    let ownFnName = makeJoinedName(rawName, suffix, suffixLen);
    if (this.findFnIdxView(ownFnName) < 0) return;

    let call = makeCall(makeIdentView(ownFnName, ln.line, ln.col), ln.line, ln.col);
    appendChild(call, makeIdentView(ln.nameView(), ln.line, ln.col));
    let es = newNode(NodeKind.ExprStmt, ln.line, ln.col);
    es.left = call;
    es.next = ln.next;
    ln.next = es;
  }

  private hasLoopPoolMark(marks: LoopPoolMark?, loopNode: AstNode, poolId: i32): bool {
    let cur = marks;
    while (cur != null) {
      if (cur.loopNode == loopNode && cur.poolId == poolId) return true;
      cur = cur.next;
    }
    return false;
  }

  private applyLowering(): void {
    let origFnCount = this.fnCount;
    let fi = 0;
    while (fi < origFnCount) {
      let fnS = this.getFn(fi);
      if (fnS.isExtern != 0 || fnS.node.right == null || fnS.isAllocatorInternal != 0) {
        fi += 1;
        continue;
      }

      // Track which (loopNode, poolId) pairs already got a per-iteration scratch scope in this function
      let loopMarks: LoopPoolMark? = null;
      let fnNeedsPool0 = 0;
      let fnNeedsPool1 = 0;

      let s = fnS.sitesHead;
      while (s != null) {
        let tier = s.finalTier;
        let n = s.node;
        if (
          s.escapesPersistent != 0 &&
          (s.escapeReason == ESC_GLOBAL ||
            s.escapeReason == ESC_FIELD ||
            s.escapeReason == ESC_PTR_STORE ||
            s.escapeReason == ESC_PTR_LAUNDER) &&
          s.letNode != null &&
          s.letNode.kind == NodeKind.Let
        ) {
          s.letNode.op = s.letNode.op | LET_FLAG_ESCAPES;
        }

        if (s.kind == SITE_NEW_EXPR) {
          let newTy = n.typeNode;
          let isByteBuf =
            newTy != null &&
            newTy.kind == NodeKind.TypeNamed &&
            nodeNameEq(newTy, "ByteBuffer" as u8*, 10) &&
            this.hasScratchRuntime != 0 &&
            this.findFnIdx("ByteBuffer_initWithPool" as usize, 23) >= 0;
          if (tier == ALLOC_TIER_STACK) {
            if (isByteBuf) {
              // Stack header + scratch-backed `ByteBuffer.data` (zero arena bytes!)
              let poolId = 1 if fnS.hasManualScratch != 0 else 0;
              n.op = ALLOC_TIER_STACK_BUF_B if poolId == 1 else ALLOC_TIER_STACK_BUF_A;
              if (s.loopNode != null && s.escapesLoopOuter == 0 && !this.loopHasOuterEscape(fnS, s.loopNode, poolId)) {
                if (!this.hasLoopPoolMark(loopMarks, s.loopNode, poolId)) {
                  let lb = this.ensureLoopBodyBlock(s.loopNode);
                  if (lb != null) this.insertScratchScopeInBlock(lb, poolId);
                  loopMarks = LoopPoolMark { loopNode: s.loopNode, poolId: poolId, next: loopMarks };
                }
              } else {
                if (poolId == 0) fnNeedsPool0 = 1;
                else fnNeedsPool1 = 1;
              }
            } else {
              n.op = ALLOC_TIER_STACK;
            }
          } else if (tier == ALLOC_TIER_SCRATCH) {
            // Use pool 1 if function uses manual scratch (pool 0) to avoid resetting user's scratch marks!
            let poolId = 1 if fnS.hasManualScratch != 0 else 0;
            n.op = ALLOC_TIER_SCRATCH_B if poolId == 1 else ALLOC_TIER_SCRATCH;
            if (s.loopNode != null && s.escapesLoopOuter == 0 && !this.loopHasOuterEscape(fnS, s.loopNode, poolId)) {
              if (!this.hasLoopPoolMark(loopMarks, s.loopNode, poolId)) {
                let lb = this.ensureLoopBodyBlock(s.loopNode);
                if (lb != null) this.insertScratchScopeInBlock(lb, poolId);
                loopMarks = LoopPoolMark { loopNode: s.loopNode, poolId: poolId, next: loopMarks };
              }
            } else {
              if (poolId == 0) fnNeedsPool0 = 1;
              else fnNeedsPool1 = 1;
            }
          } else if (tier == ALLOC_TIER_HEAP) {
            n.op = ALLOC_TIER_HEAP;
            // Tag owning Let for RAII Heap_deallocate (including reassigned locals, freed before overwrite in raii.ms)
            let ln = s.letNode;
            if (ln != null && s.escapesPersistent == 0) {
              ln.op = ln.op | LET_FLAG_HEAP_OWNED;
            }
          } else if (tier == ALLOC_TIER_RC) {
            n.op = ALLOC_TIER_RC;
            let ln = s.letNode;
            if (ln != null && s.escapesPersistent == 0) {
              ln.op = ln.op | LET_FLAG_RC_OWNED;
            }
            if (this.hasRcSetRawDtor != 0 && newTy != null && this.isClassWithDtor(newTy)) {
              this.attachRcDtorToSite(s, newTy);
            }
          }
          if (this.hasRcRuntime != 0) {
            this.maybeAutoEnableContainerRc(s);
          }
        } else if (s.kind == SITE_ALLOC_CALL) {
          if (tier == ALLOC_TIER_STACK) {
            n.left = makeIdent("__stackAlloc" as usize, 12, n.line, n.col);
          } else if (tier == ALLOC_TIER_SCRATCH) {
            let poolId = 1 if fnS.hasManualScratch != 0 else 0;
            let origCallee = n.left;
            let useUninit = origCallee != null && origCallee.kind == NodeKind.Ident && nodeNameEq(origCallee, "allocUninit" as u8*, 11);
            let fnNm = "scratchAllocPoolUninit" as u8* if useUninit else "scratchAllocPool" as u8*;
            let fnLen = 22 if useUninit else 16;
            n.left = makeIdent(fnNm as usize, fnLen, n.line, n.col);
            let poolArg = makeInt(poolId, n.line, n.col);
            poolArg.next = n.firstChild;
            n.firstChild = poolArg;

            if (s.loopNode != null && s.escapesLoopOuter == 0 && !this.loopHasOuterEscape(fnS, s.loopNode, poolId)) {
              if (!this.hasLoopPoolMark(loopMarks, s.loopNode, poolId)) {
                let lb = this.ensureLoopBodyBlock(s.loopNode);
                if (lb != null) this.insertScratchScopeInBlock(lb, poolId);
                loopMarks = LoopPoolMark { loopNode: s.loopNode, poolId: poolId, next: loopMarks };
              }
            } else {
              if (poolId == 0) fnNeedsPool0 = 1;
              else fnNeedsPool1 = 1;
            }
          } else if (tier == ALLOC_TIER_HEAP) {
            n.left = makeIdent("Heap_allocate" as usize, 13, n.line, n.col);
            let ln = s.letNode;
            if (ln != null && s.escapesPersistent == 0) {
              ln.op = ln.op | LET_FLAG_HEAP_OWNED;
            }
          } else if (tier == ALLOC_TIER_RC) {
            n.left = makeIdent("rcAlloc" as usize, 7, n.line, n.col);
            let ln = s.letNode;
            if (ln != null && s.escapesPersistent == 0) {
              ln.op = ln.op | LET_FLAG_RC_OWNED;
            }
          }
        } else if (s.kind == SITE_FRESH_CALL && tier == ALLOC_TIER_SCRATCH_B && s.targetFnIdx >= 0) {
          let calleeSummary = this.getFn(s.targetFnIdx);
          // Avoid specializing self-calls inside origFn or if this function itself is being cloned as a scratch-pool-1 callee
          if (s.targetFnIdx != fnS.idx && fnS.scratchCloneIdx < 0 && fnS.poolCloneIdx < 0) {
            let cloneName = this.getOrCreateScratchClone(calleeSummary);
            let isPoolParam = false;
            if (cloneName.len == 0) {
              cloneName = this.getOrCreatePoolClone(calleeSummary);
              isPoolParam = cloneName.len > 0;
            }
            if (cloneName.len > 0) {
              n.left = makeIdentView(cloneName, n.line, n.col);
              if (isPoolParam) {
                appendChild(n, makeInt(1, n.line, n.col));
              }
              if (s.loopNode != null && s.escapesLoopOuter == 0 && !this.loopHasOuterEscape(fnS, s.loopNode, 1)) {
                if (!this.hasLoopPoolMark(loopMarks, s.loopNode, 1)) {
                  let lb = this.ensureLoopBodyBlock(s.loopNode);
                  if (lb != null) this.insertScratchScopeInBlock(lb, 1);
                  loopMarks = LoopPoolMark { loopNode: s.loopNode, poolId: 1, next: loopMarks };
                }
              } else {
                fnNeedsPool1 = 1;
              }
            }
          }
        }

        s = s.next;
      }

      if (fnNeedsPool0 != 0) {
        let body = fnS.node.right;
        if (body != null && body.kind == NodeKind.Block) {
          this.insertScratchScopeInBlock(body, 0);
          fnS.usesPool0Auto = 1;
        }
      }
      if (fnNeedsPool1 != 0) {
        let body = fnS.node.right;
        if (body != null && body.kind == NodeKind.Block) {
          this.insertScratchScopeInBlock(body, 1);
          fnS.usesPool1Auto = 1;
        }
      }

      fi += 1;
    }
  }

  public run(): void {
    this.indexProgram();
    this.runFixedPoint();
    this.checkScopedEscapes();
    this.classifyAndVerify();
    if (getWarnRcCycle()) {
      this.checkRcCycles();
    }
    this.applyLowering();
  }
}

export function analyzeAndLowerAllocations(prog: AstNode): void {
  let pass = new AllocAnalysisPass(prog);
  pass.run();
}
