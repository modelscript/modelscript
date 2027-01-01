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
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  DECL_FLAG_DECLARE,
  DECL_FLAG_EXPORT,
  DECL_FLAG_RC_MANAGED,
  DECL_FLAG_READONLY,
  DECL_FLAG_UNION_OVERLAY,
  LET_FLAG_ESCAPES,
  LET_FLAG_HEAP_OWNED,
  LET_FLAG_RC_OWNED,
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
import { beginElabDeclIndex, endElabDeclIndex } from "../elaborate/decls";
import { cloneAstSubstIdent } from "../elaborate/util";
import { beginClosesFnCache, endClosesFnCache, findTypeCleanupFn, isTypeInferredLocal, isTypeInferredScoped } from "./resources";
import { synthesizeFieldDestructorsOnly } from "./raii";
import { hasAnyConcurrencyRoots, hasAnyIsrRoots, isTypeReachableFromWorker } from "./thread-safety";
import { ALLOC_HEAP, AliasSolver } from "../verify/alias-domain";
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
  MEMORY_MODE_GC,
  MEMORY_MODE_RC,
  MEMORY_MODE_STATIC,
  RUNG56_ERROR,
  RUNG56_GC,
  RUNG56_NONE,
  RUNG56_ORC,
  RUNG56_WASMGC,
  getAllocFallback,
  getAutoPlacementEnabled,
  getExplainAlloc,
  getForceRung6Test,
  getMemoryMode,
  getRcCycleCollect,
  getRegionInfer,
  getStackAllocLimit,
  getWarnPtrLaunder,
  getWarnRcCycle,
  getWarnRedundantStackGuard,
  getWasmGcNative,
  isNoUnboundedAllocTarget,
  isWebTarget,
  setMemoryMode,
  setRcCycleCollect,
  setSelectedRung56Backend,
  setWasmGcNative,
} from "./alloc-config";
import { inferExprTypeNodeRef, monoIdxBuild, monoIdxClear } from "./monomorph";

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
export const ALLOC_TIER_MANUAL_SCRATCH: i32 = 10; // Explicit opt-in for manual scratch APIs on functions
export const ALLOC_TIER_REGION: i32 = 11; // Scoped `@region` bump-arena pool (`regionEnter`/`regionAlloc`/`regionExit`)

// Bit flags set on `NodeKind.Let.op` for RAII cleanup in `raii.ms`.
// Ownership flags (`LET_FLAG_HEAP_OWNED`, `LET_FLAG_RC_OWNED`, `LET_FLAG_ESCAPES`) live in `ir/ast.ms`.
// Rung 4 bit 6 flag (mirrored in `passes/raii.ms`): non-atomic TLS acyclic RC allocation.
export const LET_FLAG_RC_LOCAL: i32 = 64;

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

// MAX_TRACKED_PARAMS is fixed at 30 because paramEscapes/retAliasesParam/paramMask use u32 bitmasks (bits 0..29).
const MAX_TRACKED_PARAMS: i32 = 30;
const INIT_LOCALS_PER_FN: i32 = 512;
const INIT_SITES_PER_FN: i32 = 256;
const INIT_FN_COUNT: i32 = 1024;
const INIT_FN_HASH_CAP: i32 = 2048;
const INIT_STRUCT_HASH_CAP: i32 = 1024;
const INIT_GLOBAL_HASH_CAP: i32 = 512;
const INIT_ESC_CACHE_CAP: i32 = 256;

function isRcFallbackActive(): bool {
  return getAllocFallback() == ALLOC_FALLBACK_RC || getMemoryMode() == MEMORY_MODE_RC;
}

function fnv1a32Alloc(ptr: usize, len: i32): u32 {
  unsafe { let b = ptr as u8*;
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < len) {
    h = (h ^ (b[i] as u32)) * (16777619 as u32);
    i += 1;
  }
  return h; }
}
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
  if (tier == ALLOC_TIER_MANUAL_SCRATCH) return "ManualScratch" as u8*;
  if (tier == ALLOC_TIER_REGION) return "Region" as u8*;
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

function svEqLit(sv: String, lit: u8*, litLen: i32): bool {
  return sv.len == (litLen as isize) && bytesSliceEqual(sv.data as usize, sv.len as i32, lit as usize, litLen);
}

function rawEqLit(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  return len == litLen && bytesSliceEqual(ptr, len, lit as usize, litLen);
}

function rawStartsWithLit(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  return len >= litLen && bytesSliceEqual(ptr, litLen, lit as usize, litLen);
}

function nodeNameEq(n: AstNode, lit: u8*, litLen: i32): bool {
  return n.nameLen == litLen && bytesSliceEqual(n.namePtr, n.nameLen, lit as usize, litLen);
}

function parseVariantFieldTagAlloc(namePtr: usize, nameLen: i32): i32 {
  if (nameLen < 5) return -1;
  unsafe { let b = namePtr as u8*;
  if (b[0] != ('_' as u8) || b[1] != ('v' as u8)) return -1;
  let i = 2;
  let tag = 0;
  let tagDigits = 0;
  while (i < nameLen) {
    let c = b[i] as i32;
    if (c >= ('0' as i32) && c <= ('9' as i32)) {
      tag = tag * 10 + (c - ('0' as i32));
      tagDigits += 1;
      i += 1;
    } else {
      break;
    }
  }
  if (tagDigits == 0 || i >= nameLen || b[i] != ('_' as u8)) return -1;
  i += 1;
  let idxDigits = 0;
  while (i < nameLen) {
    let c = b[i] as i32;
    if (c >= ('0' as i32) && c <= ('9' as i32)) {
      idxDigits += 1;
      i += 1;
    } else {
      return -1;
    }
  }
  if (idxDigits == 0) return -1;
  return tag; }
}

function makeJoinedName(a: String, suffix: u8*, suffixLen: i32): String {
  let b = new ByteBuffer(a.len + (suffixLen as isize) + 1);
  b.writeView(a);
  b.writeBytes(suffix, suffixLen as isize);
  b.writeByte(0);
  return String.fromBytes(b.data, a.len + (suffixLen as isize));
}

function makeJoinedNameScratch(a: String, suffix: u8*, suffixLen: i32): String {
  let total = a.len + (suffixLen as isize);
  let bufPtr = scratchAlloc((total + 1) as usize);
  unsafe { let buf = bufPtr as u8*;
  if (a.len > 0) copyBytes(bufPtr, a.data as usize, a.len as usize);
  if (suffixLen > 0) copyBytes(bufPtr + (a.len as usize), suffix as usize, suffixLen as usize);
  buf[total] = 0u8;
  return String.fromBytes(buf, total); }
}

function makeMethodNameScratch(typeName: String, methodName: String): String {
  let total = typeName.len + 1 + methodName.len;
  let bufPtr = scratchAlloc((total + 1) as usize);
  unsafe { let buf = bufPtr as u8*;
  if (typeName.len > 0) copyBytes(bufPtr, typeName.data as usize, typeName.len as usize);
  buf[typeName.len] = 95u8; // '_'
  if (methodName.len > 0) copyBytes(bufPtr + ((typeName.len + 1) as usize), methodName.data as usize, methodName.len as usize);
  buf[total] = 0u8;
  return String.fromBytes(buf, total); }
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
        diagErrorAtFileId(an.fileId, an.line, an.col, String.fromCString("duplicate @alloc annotation" as usize));
        return new AllocAnnParseResult(-1, annNode);
      }
      seen = 1;
      let arg = an.firstChild;
      if (arg == null || arg.next != null) {
        diagErrorAtFileId(
          an.fileId,
          an.line,
          an.col,
          String.fromCString("@alloc expects exactly one Alloc variant (Stack, Scratch, Arena, Heap, NoRetain, or ManualScratch)" as usize)
        );
        return new AllocAnnParseResult(-1, annNode);
      }
      let variant = String.new(0, 0);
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
            String.fromCString("invalid @alloc argument; expected Alloc.<Variant> or bare variant name" as usize)
          );
          return new AllocAnnParseResult(-1, annNode);
        }
      } else {
        diagErrorAtFileId(
          an.fileId,
          an.line,
          an.col,
          String.fromCString("invalid @alloc argument; expected Alloc enum variant (Stack, Scratch, Arena, Heap, NoRetain, or ManualScratch)" as usize)
        );
        return new AllocAnnParseResult(-1, annNode);
      }

      if (svEqLit(variant, "Stack" as u8*, 5)) result = ALLOC_TIER_STACK;
      else if (svEqLit(variant, "Scratch" as u8*, 7)) result = ALLOC_TIER_SCRATCH;
      else if (svEqLit(variant, "Arena" as u8*, 5)) result = ALLOC_TIER_ARENA;
      else if (svEqLit(variant, "Heap" as u8*, 4)) result = ALLOC_TIER_HEAP;
      else if (svEqLit(variant, "NoRetain" as u8*, 8)) result = ALLOC_TIER_NORETAIN;
      else if (svEqLit(variant, "ManualScratch" as u8*, 13)) result = ALLOC_TIER_MANUAL_SCRATCH;
      else {
        let mb = new ByteBuffer(128);
        mb.writeString("unknown Alloc variant '" as u8*);
        mb.writeView(variant);
        mb.writeString("'; expected Stack, Scratch, Arena, Heap, NoRetain, or ManualScratch" as u8*);
        diagErrorAtFileId(an.fileId, an.line, an.col, mb.toView());
        return new AllocAnnParseResult(-1, annNode);
      }

      if (isFnTarget && result != ALLOC_TIER_NORETAIN && result != ALLOC_TIER_MANUAL_SCRATCH) {
        let mb = new ByteBuffer(128);
        mb.writeString("@alloc(" as u8*);
        mb.writeString(tierNameStr(result));
        mb.writeString(") is only valid on variable bindings; use @alloc(NoRetain) or @alloc(ManualScratch) on functions" as u8*);
        diagErrorAtFileId(an.fileId, an.line, an.col, mb.toView());
        return new AllocAnnParseResult(-1, annNode);
      }
      if (!isFnTarget && (result == ALLOC_TIER_NORETAIN || result == ALLOC_TIER_MANUAL_SCRATCH)) {
        let mb = new ByteBuffer(128);
        mb.writeString("@alloc(" as u8*);
        mb.writeString(tierNameStr(result));
        mb.writeString(") is only valid on functions, not variable bindings" as u8*);
        diagErrorAtFileId(an.fileId, an.line, an.col, mb.toView());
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
  dtorTypeNamePtr: usize;
  dtorTypeNameLen: i32;
  dtorFnNamePtr: usize;
  dtorFnNameLen: i32;
  isScoped: i32;
  hasRcSites: i32;
  isCyclic: i32;
  declNode: AstNode?;
  next: StructSizeEntry?;
}

class GlobalNameEntry {
  namePtr: usize;
  nameLen: i32;
  typeNamePtr: usize;
  typeNameLen: i32;
  declNode: AstNode?;
  next: GlobalNameEntry?;
}

class SubtypeEdge {
  parentPtr: usize;
  parentLen: i32;
  childPtr: usize;
  childLen: i32;
  hashNext: SubtypeEdge?;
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
  escapeTargetLoopDepth: i32;
  isForExtra: i32;
  knownSize: i32; // > 0 if compile-time known byte size, -1 if dynamic
  explicitTier: i32; // from `@alloc(...)` on `letNode`
  explicitAnnNode: AstNode?;
  escapesReturn: i32;
  escapesPersistent: i32;
  escapesLoopOuter: i32;
  escapesNonRcField: i32;
  isReassigned: i32;
  isUniqueOwner: i32; // Rung 3: proven unique owner via AliasSolver.singletonSite
  lastUseStmt: AstNode?; // Rung 3: reverse block liveness last-use statement
  isLocalRc: i32; // Rung 4: TLS acyclic non-atomic RC (`rcAllocLocal` / `rcReleaseLocal`)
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
  scopeBlockDepth: i32;
  isParam: i32;
  paramIdx: i32;
  declNode: AstNode?;
  paramMask: u32; // bitmask of parameters this local may alias
  siteIdx: i32; // >= 0 if uniquely aliases a single AllocSite in this fn, -2 if multi/merged, -1 if none
  siteMask: u64; // bitmask of AllocSite indices (0..63) flowing into this local
  hasOverflowSite: i32; // 1 if any AllocSite with id >= 64 flows into this local
  isPtrDerivedUsize: i32;
  isGlobalOrStatic: i32;
  isScoped: i32;
  scopedTypePtr: usize;
  scopedTypeLen: i32;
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
  hasManualScratchAnn: i32;
  hasRegionAnn: i32;
  regionAnnNode: AstNode?;
  isAutoRegion: i32;
  usesRegion: i32;
  paramCount: i32;
  paramNamePtrs: usize; // usize[MAX_TRACKED_PARAMS]
  paramNameLens: usize; // i32[MAX_TRACKED_PARAMS]
  paramEscapes: u32;
  paramEscapesNonRc: u32;
  paramEscapeLines: usize; // i32[MAX_TRACKED_PARAMS]
  paramEscapeReasons: usize; // i32[MAX_TRACKED_PARAMS]
  retAliasesParam: u32;
  retAllocatesFresh: i32;
  retHeapOwned: i32;
  retFreshSiteCount: i32;
  retFreshSite: AllocSite?;
  retFreshSiteNode: AstNode?;
  retTypeNamePtr: usize;
  retTypeNameLen: i32;
  retEscapesGlobal: i32;
  bodyStmtCount: i32;
  isRecursive: i32;
  hasManualScratch: i32;
  hasManualPool1: i32;
  directManualScratchNode: AstNode?;
  hasManualRc: i32;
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
  siteMask: u64;
  hasOverflowSite: i32;
  isPtrDerivedUsize: i32;
  isGlobalOrStatic: i32;
  isLocalObj: i32;
  localIdx: i32;
  typeNamePtr: usize;
  typeNameLen: i32;
  isScoped: i32;
  scopedTypePtr: usize;
  scopedTypeLen: i32;
}

function makeEmptyProv(): ExprProv {
  let pPtr = scratchAlloc(sizeof(ExprProv));
  unsafe { let p = pPtr as ExprProv;
  p.siteIdx = -1;
  p.localIdx = -1;
  return p; }
}

function mergeProv(a: ExprProv, b: ExprProv): ExprProv {
  let out = makeEmptyProv();
  out.paramMask = a.paramMask | b.paramMask;
  out.siteMask = a.siteMask | b.siteMask;
  out.hasOverflowSite = 1 if (a.hasOverflowSite != 0 || b.hasOverflowSite != 0) else 0;
  out.isPtrDerivedUsize = 1 if (a.isPtrDerivedUsize != 0 || b.isPtrDerivedUsize != 0) else 0;
  out.isGlobalOrStatic = 1 if (a.isGlobalOrStatic != 0 || b.isGlobalOrStatic != 0) else 0;
  if (a.typeNameLen > 0) {
    out.typeNamePtr = a.typeNamePtr;
    out.typeNameLen = a.typeNameLen;
  } else if (b.typeNameLen > 0) {
    out.typeNamePtr = b.typeNamePtr;
    out.typeNameLen = b.typeNameLen;
  }
  if (a.isScoped != 0) {
    out.isScoped = 1;
    out.scopedTypePtr = a.scopedTypePtr;
    out.scopedTypeLen = a.scopedTypeLen;
  } else if (b.isScoped != 0) {
    out.isScoped = 1;
    out.scopedTypePtr = b.scopedTypePtr;
    out.scopedTypeLen = b.scopedTypeLen;
  }
  if (a.siteIdx == -1) out.siteIdx = b.siteIdx;
  else if (b.siteIdx == -1) out.siteIdx = a.siteIdx;
  else if (a.siteIdx == b.siteIdx) out.siteIdx = a.siteIdx;
  else out.siteIdx = -2;
  return out;
}

class AllocAnalysisPass {
  private prog: AstNode;
  private fns: usize; // FnSummary[fnCap] pointer array
  private fnCount: i32;
  private fnCap: i32;
  private fnHashSlots: usize; // i32[fnHashCap], -1 = empty
  private fnHashCap: i32;
  private fnHashCount: i32;
  private structsHead: StructSizeEntry?;
  private structHashPtrs: usize; // StructSizeEntry*[structHashCap]
  private structHashCap: i32;
  private structHashCount: i32;
  private globalsHead: GlobalNameEntry?;
  private globalHashPtrs: usize; // GlobalNameEntry*[globalHashCap]
  private globalHashCap: i32;
  private globalHashCount: i32;
  private subtypes: usize; // SubtypeEdge[MAX_SUBTYPE_EDGES] pointer array
  private subtypeCount: i32;
  private subtypeBuckets: usize; // SubtypeEdge*[1024]
  private recordingCallers: i32;
  private callerHead: usize; // i32[fnCount]
  private callerIdxPool: usize; // i32[callerEdgeCap]
  private callerNextPool: usize; // i32[callerEdgeCap]
  private callerEdgeCount: i32;
  private callerEdgeCap: i32;
  private hasHeapRuntime: i32;
  private hasRcRuntime: i32;
  private hasRcRetain: i32;
  private hasRcRelease: i32;
  private hasRcAllocLocal: i32;
  private hasRcReleaseLocal: i32;
  private hasRcRetainLocal: i32;
  private hasRcLocalRuntime: i32;
  private hasRcSetRawDtor: i32;
  private hasRcSetCycleTracer: i32;
  private hasRcCycleVisitChild: i32;
  private rung56SpillCount: i32;
  private hasCyclicRcSites: i32;
  private hasSharedMutableCyclicIslands: i32;
  private elidedBorrowRcCount: i32;
  private hasScratchRuntime: i32;
  private hasAllocInPoolRuntime: i32;
  private hasRegionEnter: i32;
  private hasRegionExit: i32;
  private hasRegionAlloc: i32;
  private hasRegionAllocUninit: i32;
  private hasRegionRuntime: i32;
  private markCounter: i32;
  private regionMarkCounter: i32;
  private cloneCount: i32;
  private rcTmpCounter: i32;
  private rcBarrierCounter: i32;
  private checkingScoped: i32;
  private inForExtra: i32;
  private bfsPtrs: usize; // usize[64] for closed-world virtual override BFS
  private bfsLens: usize; // i32[64]

  // Per-function scratch analysis state
  private locals: usize; // LocalSlot[localsCap] pointer array
  private localCount: i32;
  private localsCap: i32;
  private sitesArr: usize; // AllocSite[sitesCap] pointer array
  private sitesCap: i32;
  private curFn: FnSummary?;
  private curLoopDepth: i32;
  private curBlockDepth: i32;
  private curLoopNode: AstNode?;
  private collectingSites: i32;
  private changed: i32;

  // Output slots for `checkBuiltinSummary` / `queryClosedWorldCallee` (avoids per-call scratchAlloc boxes)
  private qBuiltinRetAlias: u32;
  private qParamEscapes: u32;
  private qParamEscapesNonRc: u32;
  private qRetAliasesParam: u32;
  private qRetFresh: i32;
  private qIsExtern: i32;
  private qPrimaryFnIdx: i32;
  private qHasManualScratch: i32;
  private qHasManualPool1: i32;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.fnCap = INIT_FN_COUNT;
    this.fns = alloc((INIT_FN_COUNT * 8) as usize);
    this.fnCount = 0;
    this.fnHashCap = INIT_FN_HASH_CAP;
    this.fnHashCount = 0;
    this.fnHashSlots = alloc((INIT_FN_HASH_CAP * 4) as usize);
    let fhInit = 0;
    while (fhInit < INIT_FN_HASH_CAP) {
      unsafe { ((this.fnHashSlots as i32*))[fhInit] = -1; }
      fhInit += 1;
    }
    this.structsHead = null;
    this.structHashCap = INIT_STRUCT_HASH_CAP;
    this.structHashCount = 0;
    this.structHashPtrs = alloc((INIT_STRUCT_HASH_CAP * 8) as usize);
    let shInit = 0;
    while (shInit < INIT_STRUCT_HASH_CAP) {
      unsafe { ((this.structHashPtrs as usize*))[shInit] = 0; }
      shInit += 1;
    }
    this.globalsHead = null;
    this.globalHashCap = INIT_GLOBAL_HASH_CAP;
    this.globalHashCount = 0;
    this.globalHashPtrs = alloc((INIT_GLOBAL_HASH_CAP * 8) as usize);
    let ghInit = 0;
    while (ghInit < INIT_GLOBAL_HASH_CAP) {
      unsafe { ((this.globalHashPtrs as usize*))[ghInit] = 0; }
      ghInit += 1;
    }
    this.subtypes = alloc((MAX_SUBTYPE_EDGES * 8) as usize);
    this.subtypeCount = 0;
    this.subtypeBuckets = alloc((1024 * 8) as usize);
    let sbInit = 0;
    while (sbInit < 1024) {
      unsafe { ((this.subtypeBuckets as usize*))[sbInit] = 0; }
      sbInit += 1;
    }
    this.recordingCallers = 0;
    this.callerHead = 0;
    this.callerIdxPool = 0;
    this.callerNextPool = 0;
    this.callerEdgeCount = 0;
    this.callerEdgeCap = 0;
    this.hasHeapRuntime = 0;
    this.hasRcRuntime = 0;
    this.hasRcRetain = 0;
    this.hasRcRelease = 0;
    this.hasRcAllocLocal = 0;
    this.hasRcReleaseLocal = 0;
    this.hasRcRetainLocal = 0;
    this.hasRcLocalRuntime = 0;
    this.hasRcSetRawDtor = 0;
    this.hasRcSetCycleTracer = 0;
    this.hasRcCycleVisitChild = 0;
    this.rung56SpillCount = 0;
    this.hasCyclicRcSites = 0;
    this.hasSharedMutableCyclicIslands = 0;
    this.elidedBorrowRcCount = 0;
    this.hasScratchRuntime = 0;
    this.hasAllocInPoolRuntime = 0;
    this.hasRegionEnter = 0;
    this.hasRegionExit = 0;
    this.hasRegionAlloc = 0;
    this.hasRegionAllocUninit = 0;
    this.hasRegionRuntime = 0;
    this.markCounter = 0;
    this.regionMarkCounter = 0;
    this.cloneCount = 0;
    this.rcTmpCounter = 0;
    this.rcBarrierCounter = 0;
    this.checkingScoped = 0;
    this.inForExtra = 0;
    this.bfsPtrs = alloc((64 * 8) as usize);
    this.bfsLens = alloc((64 * 4) as usize);
    this.localsCap = INIT_LOCALS_PER_FN;
    this.locals = alloc((INIT_LOCALS_PER_FN * 8) as usize);
    this.localCount = 0;
    this.sitesCap = INIT_SITES_PER_FN;
    this.sitesArr = alloc((INIT_SITES_PER_FN * 8) as usize);
    this.curFn = null;
    this.curLoopDepth = 0;
    this.curBlockDepth = 0;
    this.curLoopNode = null;
    this.collectingSites = 0;
    this.changed = 0;
    this.qBuiltinRetAlias = 0 as u32;
    this.qParamEscapes = 0 as u32;
    this.qParamEscapesNonRc = 0 as u32;
    this.qRetAliasesParam = 0 as u32;
    this.qRetFresh = 0;
    this.qIsExtern = 0;
    this.qPrimaryFnIdx = -1;
    this.qHasManualScratch = 0;
    this.qHasManualPool1 = 0;
  }

  private ensureFnCap(needed: i32): void {
    if (needed <= this.fnCap) return;
    let newCap = this.fnCap;
    if (newCap < INIT_FN_COUNT) newCap = INIT_FN_COUNT;
    while (newCap < needed) newCap = newCap * 2;
    let newBuf = alloc((newCap * 8) as usize);
    if (this.fnCount > 0) {
      copyBytes(newBuf, this.fns, (this.fnCount * 8) as usize);
    }
    this.fns = newBuf;
    this.fnCap = newCap;
  }

  private growFnHash(): void {
    let newCap = this.fnHashCap * 2;
    if (newCap < INIT_FN_HASH_CAP) newCap = INIT_FN_HASH_CAP;
    let newMask = newCap - 1;
    let newBuf = alloc((newCap * 4) as usize);
    unsafe {
      let newSlots = newBuf as i32*;
      let z = 0;
      while (z < newCap) {
        newSlots[z] = -1;
        z += 1;
      }
      let newCount = 0;
      let i = 0;
      while (i < this.fnCount) {
        let p = (this.fns as usize*)[i];
        if (p != 0) {
          let f = p as FnSummary;
          if (f.nameLen > 0 && f.namePtr != 0) {
            let slot = (fnv1a32Alloc(f.namePtr, f.nameLen) as i32) & newMask;
            let probes = 0;
            while (probes < newCap) {
              let cur = newSlots[slot];
              if (cur < 0) {
                newSlots[slot] = i;
                newCount += 1;
                break;
              }
              let ef = ((this.fns as usize*)[cur]) as FnSummary;
              if (ef.nameLen == f.nameLen && bytesSliceEqual(ef.namePtr, ef.nameLen, f.namePtr, f.nameLen)) {
                // Keep earliest index to preserve exact linear-scan `findFnIdx` semantics.
                break;
              }
              slot = (slot + 1) & newMask;
              probes += 1;
            }
          }
        }
        i += 1;
      }
      this.fnHashSlots = newBuf;
      this.fnHashCap = newCap;
      this.fnHashCount = newCount;
    }
  }

  private getFn(idx: i32): FnSummary {
    unsafe { return ((this.fns as usize*)[idx]) as FnSummary; }
  }

  private insertFnHash(idx: i32): void {
    let f = this.getFn(idx);
    if (f.nameLen <= 0 || f.namePtr == 0) return;
    if (((this.fnHashCount + 1) as i64) * (20 as i64) > (this.fnHashCap as i64) * (13 as i64)) {
      this.growFnHash();
    }
    let mask = this.fnHashCap - 1;
    unsafe { let slots = this.fnHashSlots as i32*;
    let slot = (fnv1a32Alloc(f.namePtr, f.nameLen) as i32) & mask;
    let probes = 0;
    while (probes < this.fnHashCap) {
      let cur = slots[slot];
      if (cur < 0) {
        slots[slot] = idx;
        this.fnHashCount += 1;
        return;
      }
      let ef = this.getFn(cur);
      if (ef.nameLen == f.nameLen && bytesSliceEqual(ef.namePtr, ef.nameLen, f.namePtr, f.nameLen)) {
        // Keep earliest index to preserve exact linear-scan `findFnIdx` semantics.
        return;
      }
      slot = (slot + 1) & mask;
      probes += 1;
    } }
  }

  private setFn(idx: i32, f: FnSummary): void {
    this.ensureFnCap(idx + 1);
    unsafe { (this.fns as usize*)[idx] = f as usize; }
    this.insertFnHash(idx);
  }

  private growStructHash(): void {
    let oldCap = this.structHashCap;
    unsafe { let oldArr = this.structHashPtrs as usize*;
    let newCap = oldCap * 2;
    let newMask = newCap - 1;
    let newBuf = alloc((newCap * 8) as usize);
    let newArr = newBuf as usize*;
    let z = 0;
    while (z < newCap) {
      newArr[z] = 0;
      z += 1;
    }
    let i = 0;
    while (i < oldCap) {
      let p = oldArr[i];
      if (p != 0) {
        let se = p as StructSizeEntry;
        let slot = (fnv1a32Alloc(se.namePtr, se.nameLen) as i32) & newMask;
        while (newArr[slot] != 0) slot = (slot + 1) & newMask;
        newArr[slot] = p;
      }
      i += 1;
    }
    this.structHashPtrs = newBuf;
    this.structHashCap = newCap; }
  }

  private insertStructHash(se: StructSizeEntry): void {
    if (se.nameLen <= 0 || se.namePtr == 0) return;
    if ((this.structHashCount + 1) * 2 >= this.structHashCap) {
      this.growStructHash();
    }
    let mask = this.structHashCap - 1;
    unsafe { let arr = this.structHashPtrs as usize*;
    let slot = (fnv1a32Alloc(se.namePtr, se.nameLen) as i32) & mask;
    while (true) {
      let p = arr[slot];
      if (p == 0) {
        arr[slot] = se as usize;
        this.structHashCount += 1;
        return;
      }
      let existing = p as StructSizeEntry;
      if (existing.nameLen == se.nameLen && bytesSliceEqual(existing.namePtr, existing.nameLen, se.namePtr, se.nameLen)) {
        // Latest-inserted wins to match `this.structsHead` prepend order.
        arr[slot] = se as usize;
        return;
      }
      slot = (slot + 1) & mask;
    } }
  }

  private growGlobalHash(): void {
    let oldCap = this.globalHashCap;
    unsafe { let oldArr = this.globalHashPtrs as usize*;
    let newCap = oldCap * 2;
    let newMask = newCap - 1;
    let newBuf = alloc((newCap * 8) as usize);
    let newArr = newBuf as usize*;
    let z = 0;
    while (z < newCap) {
      newArr[z] = 0;
      z += 1;
    }
    let i = 0;
    while (i < oldCap) {
      let p = oldArr[i];
      if (p != 0) {
        let g = p as GlobalNameEntry;
        let slot = (fnv1a32Alloc(g.namePtr, g.nameLen) as i32) & newMask;
        while (newArr[slot] != 0) slot = (slot + 1) & newMask;
        newArr[slot] = p;
      }
      i += 1;
    }
    this.globalHashPtrs = newBuf;
    this.globalHashCap = newCap; }
  }

  private insertGlobalHash(g: GlobalNameEntry): void {
    if (g.nameLen <= 0 || g.namePtr == 0) return;
    if ((this.globalHashCount + 1) * 2 >= this.globalHashCap) {
      this.growGlobalHash();
    }
    let mask = this.globalHashCap - 1;
    unsafe { let arr = this.globalHashPtrs as usize*;
    let slot = (fnv1a32Alloc(g.namePtr, g.nameLen) as i32) & mask;
    while (true) {
      let p = arr[slot];
      if (p == 0) {
        arr[slot] = g as usize;
        this.globalHashCount += 1;
        return;
      }
      let existing = p as GlobalNameEntry;
      if (existing.nameLen == g.nameLen && bytesSliceEqual(existing.namePtr, existing.nameLen, g.namePtr, g.nameLen)) {
        // Latest-inserted wins to match `this.globalsHead` prepend order.
        arr[slot] = g as usize;
        return;
      }
      slot = (slot + 1) & mask;
    } }
  }

  private ensureLocalsCap(needed: i32): void {
    if (needed <= this.localsCap) return;
    let newCap = this.localsCap;
    if (newCap < INIT_LOCALS_PER_FN) newCap = INIT_LOCALS_PER_FN;
    while (newCap < needed) newCap = newCap * 2;
    let newBuf = alloc((newCap * 8) as usize);
    if (this.localCount > 0) {
      copyBytes(newBuf, this.locals, (this.localCount * 8) as usize);
    }
    this.locals = newBuf;
    this.localsCap = newCap;
  }

  private getLocal(idx: i32): LocalSlot {
    unsafe { return ((this.locals as usize*)[idx]) as LocalSlot; }
  }

  private setLocal(idx: i32, l: LocalSlot): void {
    this.ensureLocalsCap(idx + 1);
    unsafe { (this.locals as usize*)[idx] = l as usize; }
  }

  private ensureSitesCap(needed: i32, copyCount: i32): void {
    if (needed <= this.sitesCap) return;
    let newCap = this.sitesCap;
    if (newCap < INIT_SITES_PER_FN) newCap = INIT_SITES_PER_FN;
    while (newCap < needed) newCap = newCap * 2;
    let newBuf = alloc((newCap * 8) as usize);
    let n = copyCount;
    if (n > this.sitesCap) n = this.sitesCap;
    if (n > 0) {
      copyBytes(newBuf, this.sitesArr, (n * 8) as usize);
    }
    this.sitesArr = newBuf;
    this.sitesCap = newCap;
  }

  private getSite(idx: i32): AllocSite {
    unsafe { return ((this.sitesArr as usize*)[idx]) as AllocSite; }
  }

  private setSite(idx: i32, s: AllocSite): void {
    this.ensureSitesCap(idx + 1, idx);
    unsafe { (this.sitesArr as usize*)[idx] = s as usize; }
  }

  private findFnIdx(namePtr: usize, nameLen: i32): i32 {
    if (nameLen <= 0 || namePtr == 0) return -1;
    let mask = this.fnHashCap - 1;
    unsafe { let slots = this.fnHashSlots as i32*;
    let slot = (fnv1a32Alloc(namePtr, nameLen) as i32) & mask;
    let probes = 0;
    while (probes < this.fnHashCap) {
      let cur = slots[slot];
      if (cur < 0) return -1;
      let f = this.getFn(cur);
      if (f.nameLen == nameLen && bytesSliceEqual(f.namePtr, f.nameLen, namePtr, nameLen)) {
        return cur;
      }
      slot = (slot + 1) & mask;
      probes += 1;
    } }
    return -1;
  }

  private findFnIdxView(sv: String): i32 {
    return this.findFnIdx(sv.data as usize, sv.len as i32);
  }

  private findGlobalEntry(namePtr: usize, nameLen: i32): GlobalNameEntry? {
    if (nameLen <= 0 || namePtr == 0) return null;
    let mask = this.globalHashCap - 1;
    unsafe { let arr = this.globalHashPtrs as usize*;
    let slot = (fnv1a32Alloc(namePtr, nameLen) as i32) & mask;
    while (true) {
      let p = arr[slot];
      if (p == 0) return null;
      let g = p as GlobalNameEntry;
      if (g.nameLen == nameLen && bytesSliceEqual(g.namePtr, g.nameLen, namePtr, nameLen)) return g;
      slot = (slot + 1) & mask;
    } }
  }

  private isGlobalName(namePtr: usize, nameLen: i32): bool {
    return this.findGlobalEntry(namePtr, nameLen) != null;
  }

  private findStructEntry(namePtr: usize, nameLen: i32): StructSizeEntry? {
    if (nameLen <= 0 || namePtr == 0) return null;
    let mask = this.structHashCap - 1;
    unsafe { let arr = this.structHashPtrs as usize*;
    let slot = (fnv1a32Alloc(namePtr, nameLen) as i32) & mask;
    while (true) {
      let p = arr[slot];
      if (p == 0) return null;
      let e = p as StructSizeEntry;
      if (e.nameLen == nameLen && bytesSliceEqual(e.namePtr, e.nameLen, namePtr, nameLen)) return e;
      slot = (slot + 1) & mask;
    } }
  }

  private estimateFieldSize(tyNode: AstNode?, depth: i32): i32 {
    if (tyNode == null || depth > 8) return 8;
    if (tyNode.kind == NodeKind.TypeNamed) {
      if (nodeNameEq(tyNode, "__array" as u8*, 7) && tyNode.firstChild != null) {
        let elemSz = this.estimateFieldSize(tyNode.firstChild, depth + 1);
        let rn = tyNode.right;
        let aLen = rn.intVal if (rn != null && rn.kind == NodeKind.Int && rn.intVal > 0) else 1;
        return elemSz * aLen;
      }
      if (nodeNameEq(tyNode, "f64" as u8*, 3) || nodeNameEq(tyNode, "i64" as u8*, 3) || nodeNameEq(tyNode, "u64" as u8*, 3)) {
        return 8;
      }
      if (nodeNameEq(tyNode, "u8" as u8*, 2) || nodeNameEq(tyNode, "i8" as u8*, 2) || nodeNameEq(tyNode, "bool" as u8*, 4)) {
        return 1 if depth > 0 else 4;
      }
      if (nodeNameEq(tyNode, "u16" as u8*, 3) || nodeNameEq(tyNode, "i16" as u8*, 3)) {
        return 2 if depth > 0 else 4;
      }
      if (nodeNameEq(tyNode, "String" as u8*, 6)) return 8;
      if (
        nodeNameEq(tyNode, "opt" as u8*, 3) ||
        nodeNameEq(tyNode, "ptr" as u8*, 3) ||
        nodeNameEq(tyNode, "Fn" as u8*, 2) ||
        nodeNameEq(tyNode, "Slice" as u8*, 5)
      ) {
        return 4;
      }
      if (tyNode.nameLen > 0) {
        let nested = this.findStructEntry(tyNode.namePtr, tyNode.nameLen);
        if (nested != null && nested.isClass == 0 && nested.isRefStruct == 0 && nested.byteSize > 0) {
          return nested.byteSize;
        }
      }
    }
    return 4;
  }

  private computeStructTotalSize(se: StructSizeEntry, depth: i32): i32 {
    if (depth > 8) return 8;
    let sz = 0;
    let d = se.declNode;
    if (d != null) {
      if (d.kind == NodeKind.Class) {
        let baseTy = d.right;
        if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.nameLen > 0) {
          let baseSe = this.findStructEntry(baseTy.namePtr, baseTy.nameLen);
          if (baseSe != null && baseSe != se) {
            sz += this.computeStructTotalSize(baseSe, depth + 1);
          }
        }
      }
      let f = d.firstChild;
      while (f != null) {
        if (f.kind == NodeKind.Field) {
          let fsz = this.estimateFieldSize(f.typeNode, 0);
          if (f.typeNode != null && f.typeNode.kind == NodeKind.TypeNamed && f.typeNode.nameLen > 0) {
            let nse = this.findStructEntry(f.typeNode.namePtr, f.typeNode.nameLen);
            if (nse != null && nse != se && nse.isClass == 0 && nse.isRefStruct == 0) {
              fsz = this.computeStructTotalSize(nse, depth + 1);
            }
          }
          sz += fsz;
        }
        f = f.next;
      }
    }
    if (sz < 8) sz = 8;
    return sz;
  }

  private stripModuleManglePrefix(sv: String): String {
    unsafe { if (sv.len >= 4 && sv.data[0] == 95u8 && sv.data[1] == 109u8) { // "_m"
      let i: isize = 2;
      while (i < sv.len && sv.data[i] >= 48u8 && sv.data[i] <= 57u8) i += 1;
      if (i > 2 && i < sv.len && sv.data[i] == 95u8) {
        return sv.slice(i + 1, sv.len);
      }
    } }
    return sv;
  }

  private isAllocatorInternalName(rawSv: String): bool {
    let sv = this.stripModuleManglePrefix(rawSv);
    let p = sv.data as usize;
    let l = sv.len as i32;
    if (l < 5) return false;
    return (
      rawEqLit(p, l, "alloc" as u8*, 5) ||
      rawEqLit(p, l, "allocUninit" as u8*, 11) ||
      rawEqLit(p, l, "allocInPool" as u8*, 11) ||
      rawEqLit(p, l, "allocInPoolUninit" as u8*, 17) ||
      rawEqLit(p, l, "allocAligned" as u8*, 12) ||
      rawEqLit(p, l, "arenaInit" as u8*, 9) ||
      rawEqLit(p, l, "arenaMark" as u8*, 9) ||
      rawEqLit(p, l, "arenaReset" as u8*, 10) ||
      rawEqLit(p, l, "arenaAllocatedBytes" as u8*, 19) ||
      rawEqLit(p, l, "scratchMark" as u8*, 11) ||
      rawEqLit(p, l, "scratchAlloc" as u8*, 12) ||
      rawEqLit(p, l, "scratchAllocUninit" as u8*, 18) ||
      rawEqLit(p, l, "scratchReset" as u8*, 12) ||
      rawEqLit(p, l, "scratchMarkPool" as u8*, 15) ||
      rawEqLit(p, l, "scratchAllocPool" as u8*, 16) ||
      rawEqLit(p, l, "scratchAllocPoolUninit" as u8*, 22) ||
      rawEqLit(p, l, "scratchResetPool" as u8*, 16) ||
      rawEqLit(p, l, "scratchAllocatedBytes" as u8*, 21) ||
      rawEqLit(p, l, "ScratchGuard_constructor" as u8*, 24) ||
      rawEqLit(p, l, "ScratchGuard_reset" as u8*, 18) ||
      rawEqLit(p, l, "poolCreate" as u8*, 10) ||
      rawEqLit(p, l, "poolAllocSlow" as u8*, 13) ||
      rawEqLit(p, l, "poolReset" as u8*, 9) ||
      rawEqLit(p, l, "getScratchPool" as u8*, 14) ||
      rawEqLit(p, l, "Arena_allocate" as u8*, 14) ||
      rawEqLit(p, l, "Scratch_allocate" as u8*, 16) ||
      rawEqLit(p, l, "Heap_allocate" as u8*, 13) ||
      rawEqLit(p, l, "Heap_deallocate" as u8*, 15) ||
      rawEqLit(p, l, "rcAlloc" as u8*, 7) ||
      rawEqLit(p, l, "rcAllocDtor" as u8*, 11) ||
      rawEqLit(p, l, "rcAllocLocal" as u8*, 12) ||
      rawEqLit(p, l, "rcAllocLocalDtor" as u8*, 16) ||
      rawEqLit(p, l, "rcSetRawDtor" as u8*, 12) ||
      rawEqLit(p, l, "rcRetain" as u8*, 8) ||
      rawEqLit(p, l, "rcRelease" as u8*, 9) ||
      rawEqLit(p, l, "rcRetainLocal" as u8*, 13) ||
      rawEqLit(p, l, "rcReleaseLocal" as u8*, 14) ||
      rawEqLit(p, l, "rcPurpleCount" as u8*, 13) ||
      rawEqLit(p, l, "rcCycleTrackedCount" as u8*, 19) ||
      rawEqLit(p, l, "rcStrongCount" as u8*, 13) ||
      rawEqLit(p, l, "rcWeakCount" as u8*, 11) ||
      rawEqLit(p, l, "rcWeakRetain" as u8*, 12) ||
      rawEqLit(p, l, "rcWeakRelease" as u8*, 13) ||
      rawEqLit(p, l, "rcWeakUpgrade" as u8*, 13) ||
      rawEqLit(p, l, "rcReuseOrAlloc" as u8*, 14) ||
      rawEqLit(p, l, "rcReuseCount" as u8*, 12) ||
      rawEqLit(p, l, "rcResetReuseCount" as u8*, 17) ||
      rawEqLit(p, l, "invokeRcDtor" as u8*, 12) ||
      rawEqLit(p, l, "regionEnter" as u8*, 11) ||
      rawEqLit(p, l, "regionExit" as u8*, 10) ||
      rawEqLit(p, l, "regionAlloc" as u8*, 11) ||
      rawEqLit(p, l, "regionAllocUninit" as u8*, 17) ||
      rawEqLit(p, l, "regionAllocatedBytes" as u8*, 20) ||
      rawEqLit(p, l, "regionActiveDepth" as u8*, 17) ||
      rawEqLit(p, l, "regionPoolCreate" as u8*, 16) ||
      rawEqLit(p, l, "regionPoolAllocSlow" as u8*, 19) ||
      rawEqLit(p, l, "regionMarkSlow" as u8*, 14) ||
      rawEqLit(p, l, "ByteBuffer_allocBuf" as u8*, 19) ||
      rawEqLit(p, l, "ByteBuffer_initWithPool" as u8*, 23) ||
      rawStartsWithLit(p, l, "HeapAllocator_" as u8*, 14) ||
      rawStartsWithLit(p, l, "ArenaAllocator_" as u8*, 15) ||
      rawStartsWithLit(p, l, "ScratchAllocator_" as u8*, 17) ||
      rawStartsWithLit(p, l, "CountingAllocator_" as u8*, 18)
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
        let gtPtr: usize = 0;
        let gtLen: i32 = 0;
        let gtn = d.typeNode;
        if (gtn != null && gtn.kind == NodeKind.TypeNamed && nodeNameEq(gtn, "opt" as u8*, 3) && gtn.firstChild != null) {
          gtn = gtn.firstChild;
        }
        if (gtn != null && gtn.kind == NodeKind.TypeNamed && gtn.nameLen > 0) {
          gtPtr = gtn.namePtr;
          gtLen = gtn.nameLen;
        }
        let g = GlobalNameEntry {
          namePtr: d.namePtr,
          nameLen: d.nameLen,
          typeNamePtr: gtPtr,
          typeNameLen: gtLen,
          declNode: d,
          next: this.globalsHead,
        };
        this.globalsHead = g;
        this.insertGlobalHash(g);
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
            sz += this.estimateFieldSize(f.typeNode, 0);
          }
          f = f.next;
        }
        if (sz < 8) sz = 8;
        let isRef = 0;
        if (d.kind == NodeKind.Struct && (d.op & DECL_FLAG_UNION_OVERLAY) != 0) {
          isRef = 1;
        }
        let isScoped = 0;
        let a = d.extra;
        while (a != null) {
          if (a.kind == NodeKind.Annotation) {
            if (nodeNameEq(a, "local" as u8*, 5)) {
              isScoped = 2;
            }
          }
          a = a.next;
        }
        let ta = d.typeNode;
        while (ta != null) {
          if (ta.kind == NodeKind.Annotation) {
            if (nodeNameEq(ta, "local" as u8*, 5)) {
              isScoped = 2;
            }
          }
          ta = ta.next;
        }
        if (isScoped == 0 && d.nameLen > 0) {
          let tv = d.nameView();
          if (isTypeInferredLocal(this.prog, tv) || isTypeInferredScoped(this.prog, tv)) {
            isScoped = 2;
          }
        }
        let se = StructSizeEntry {
          namePtr: d.namePtr,
          nameLen: d.nameLen,
          byteSize: sz,
          isClass: 1 if d.kind == NodeKind.Class else 0,
          isRefStruct: isRef,
          hasDtor: 0,
          dtorTypeNamePtr: 0,
          dtorTypeNameLen: 0,
          dtorFnNamePtr: 0,
          dtorFnNameLen: 0,
          isScoped: isScoped,
          hasRcSites: 0,
          isCyclic: 0,
          declNode: d,
          next: this.structsHead,
        };
        this.structsHead = se;
        this.insertStructHash(se);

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
          f.paramEscapesNonRc = 0 as u32;
          f.retAliasesParam = 0 as u32;
          f.retAllocatesFresh = 0;
          f.retHeapOwned = 0;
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
          f.hasManualPool1 = 0;
          f.hasManualScratchAnn = 0;
          f.hasRegionAnn = 0;
          f.regionAnnNode = null;
          f.isAutoRegion = 0;
          f.usesRegion = 0;
          f.directManualScratchNode = null;
          f.hasManualRc = 0;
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
              unsafe { (f.paramNamePtrs as usize*)[f.paramCount] = p.namePtr;
              (f.paramNameLens as i32*)[f.paramCount] = p.nameLen; }
              f.paramCount += 1;
            }
            p = p.next;
          }

          // Parse `@alloc(...)` and `@region` on function
          let fnAnn = parseAllocAnnotation(d.typeNode, true);
          if (fnAnn.tier == ALLOC_TIER_NORETAIN) {
            f.hasNoRetainAnn = 1;
            f.noRetainAnnNode = fnAnn.annNode;
          } else if (fnAnn.tier == ALLOC_TIER_MANUAL_SCRATCH) {
            f.hasManualScratchAnn = 1;
          }
          let rAnn = d.typeNode;
          while (rAnn != null) {
            if (rAnn.kind == NodeKind.Annotation && nodeNameEq(rAnn, "region" as u8*, 6)) {
              f.hasRegionAnn = 1;
              f.regionAnnNode = rAnn;
              break;
            }
            rAnn = rAnn.next;
          }

          // Extern default: conservative RetainsAll unless annotated `@alloc(NoRetain)`
          if (f.isExtern != 0) {
            if (f.hasNoRetainAnn == 0) {
              let pi = 0;
              while (pi < f.paramCount) {
                f.paramEscapes = f.paramEscapes | ((1 as u32) << (pi as u32));
                unsafe { (f.paramEscapeLines as i32*)[pi] = d.line;
                (f.paramEscapeReasons as i32*)[pi] = ESC_EXTERN; }
                pi += 1;
              }
            }
            f.retEscapesGlobal = 1;
          }

          if (nodeNameEq(d, "Heap_allocate" as u8*, 13)) this.hasHeapRuntime = 1;
          if (nodeNameEq(d, "rcAlloc" as u8*, 7)) this.hasRcRuntime = 1;
          if (nodeNameEq(d, "rcRetain" as u8*, 8)) this.hasRcRetain = 1;
          if (nodeNameEq(d, "rcRelease" as u8*, 9)) this.hasRcRelease = 1;
          if (nodeNameEq(d, "rcAllocLocal" as u8*, 12)) this.hasRcAllocLocal = 1;
          if (nodeNameEq(d, "rcReleaseLocal" as u8*, 14)) this.hasRcReleaseLocal = 1;
          if (nodeNameEq(d, "rcRetainLocal" as u8*, 13)) this.hasRcRetainLocal = 1;
          if (nodeNameEq(d, "rcSetRawDtor" as u8*, 12)) this.hasRcSetRawDtor = 1;
          if (nodeNameEq(d, "rcSetCycleTracer" as u8*, 16)) this.hasRcSetCycleTracer = 1;
          if (nodeNameEq(d, "rcCycleVisitChild" as u8*, 17)) this.hasRcCycleVisitChild = 1;
          if (nodeNameEq(d, "scratchAllocPool" as u8*, 16)) this.hasScratchRuntime = 1;
          if (nodeNameEq(d, "allocInPool" as u8*, 11)) this.hasAllocInPoolRuntime = 1;
          if (nodeNameEq(d, "regionEnter" as u8*, 11)) this.hasRegionEnter = 1;
          if (nodeNameEq(d, "regionExit" as u8*, 10)) this.hasRegionExit = 1;
          if (nodeNameEq(d, "regionAlloc" as u8*, 11)) this.hasRegionAlloc = 1;
          if (nodeNameEq(d, "regionAllocUninit" as u8*, 17)) this.hasRegionAllocUninit = 1;

          this.setFn(this.fnCount, f);
          this.fnCount += 1;
      }
      cur = d.next;
    }

    // Mark structs/classes that have custom cleanup hooks (`@closes(default)`, sole `@closes`, or `destructor()`)
    let seInit = this.structsHead;
    while (seInit != null) {
      let se = seInit;
      let seName = String.new(se.namePtr, se.nameLen as isize);
      let cleanupFn = findTypeCleanupFn(this.prog, seName);
      if (cleanupFn.len > 0) {
        se.hasDtor = 1;
        se.dtorTypeNamePtr = se.namePtr;
        se.dtorTypeNameLen = se.nameLen;
        se.dtorFnNamePtr = cleanupFn.data as usize;
        se.dtorFnNameLen = cleanupFn.len as i32;
      }
      seInit = se.next;
    }

    // Second pass over structs/classes: propagate inherited cleanup hooks and recompute full sizes
    // (including inherited superclass fields, nested value structs, and inline arrays `T[N]`).
    let seCur = this.structsHead;
    while (seCur != null) {
      let se = seCur;
      if (se.isClass != 0 && se.hasDtor == 0 && se.declNode != null) {
        let curDecl: AstNode? = se.declNode;
        let hops = 0;
        while (curDecl != null && curDecl.kind == NodeKind.Class && hops < 8) {
          let baseTy = curDecl.right;
          if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
          let baseSe = this.findStructEntry(baseTy.namePtr, baseTy.nameLen);
          if (baseSe == null) break;
          if (baseSe.hasDtor != 0) {
            se.hasDtor = 1;
            se.dtorTypeNamePtr = baseSe.dtorTypeNamePtr if baseSe.dtorTypeNameLen > 0 else baseSe.namePtr;
            se.dtorTypeNameLen = baseSe.dtorTypeNameLen if baseSe.dtorTypeNameLen > 0 else baseSe.nameLen;
            se.dtorFnNamePtr = baseSe.dtorFnNamePtr;
            se.dtorFnNameLen = baseSe.dtorFnNameLen;
            break;
          }
          curDecl = baseSe.declNode;
          hops += 1;
        }
      }
      se.byteSize = this.computeStructTotalSize(se, 0);
      seCur = se.next;
    }
    if (this.hasRegionEnter != 0 && this.hasRegionExit != 0 && this.hasRegionAlloc != 0) {
      this.hasRegionRuntime = 1;
    }
    if (this.hasRcAllocLocal != 0 && this.hasRcReleaseLocal != 0) {
      this.hasRcLocalRuntime = 1;
    }
    this.inferExternNoRetain();
  }

  private isPureValueStruct(se: StructSizeEntry): bool {
    let decl = se.declNode;
    if (decl == null || se.isClass != 0) return false;
    let fld = decl.firstChild;
    while (fld != null) {
      if (fld.kind == NodeKind.Field) {
        if (!this.isPureScalarTypeNode(fld.typeNode)) return false;
      }
      fld = fld.next;
    }
    return true;
  }

  private isInferredExternNoRetainParam(pt: AstNode?): bool {
    if (pt == null || pt.kind != NodeKind.TypeNamed) return false;
    if (this.isPureScalarTypeNode(pt)) return true;
    if (pt.firstChild == null && nodeNameEq(pt, "usize" as u8*, 5)) return true;
    if (pt.firstChild == null && nodeNameEq(pt, "String" as u8*, 6)) return true;
    if (pt.firstChild == null && nodeNameEq(pt, "ByteSlice" as u8*, 9)) return true;
    if (nodeNameEq(pt, "Slice" as u8*, 5) || nodeNameEq(pt, "ReadonlySlice" as u8*, 13)) {
      return pt.firstChild == null || this.isPureScalarTypeNode(pt.firstChild);
    }
    if (pt.firstChild == null && pt.nameLen > 0) {
      let se = this.findStructEntry(pt.namePtr, pt.nameLen);
      if (se != null && this.isPureValueStruct(se)) return true;
    }
    return false;
  }

  // Automatically infer `NoRetain` on `@external` / `declare` functions whose return type
  // is scalar/`void`/`usize` and whose parameters are scalars, `usize`, value structs, or read-only slices.
  private inferExternNoRetain(): void {
    let fi = 0;
    while (fi < this.fnCount) {
      let fnS = this.getFn(fi);
      if (fnS.isExtern != 0 && fnS.hasNoRetainAnn == 0 && fnS.paramEscapes != (0 as u32)) {
        let retOk = false;
        let retTy = fnS.node.extra;
        if (retTy == null) {
          retOk = true;
        } else if (
          retTy.kind == NodeKind.TypeNamed &&
          retTy.firstChild == null &&
          this.isScalarOrVoidReturnType(retTy.namePtr, retTy.nameLen)
        ) {
          retOk = true;
        }
        if (retOk) {
          let paramsOk = true;
          let p = fnS.node.firstChild;
          while (p != null) {
            if (p.kind == NodeKind.Param) {
              if (!this.isInferredExternNoRetainParam(p.typeNode)) {
                paramsOk = false;
                break;
              }
            }
            p = p.next;
          }
          if (paramsOk) {
            fnS.paramEscapes = 0 as u32;
            let pi = 0;
            while (pi < fnS.paramCount) {
              unsafe {
                (fnS.paramEscapeLines as i32*)[pi] = 0;
                (fnS.paramEscapeReasons as i32*)[pi] = ESC_NONE;
              }
              pi += 1;
            }
          }
        }
      }
      fi += 1;
    }
  }

  private addSubtypeEdge(parentPtr: usize, parentLen: i32, childPtr: usize, childLen: i32): void {
    if (this.subtypeCount >= MAX_SUBTYPE_EDGES) return;
    let slot = (fnv1a32Alloc(parentPtr, parentLen) as i32) & 1023;
    let prevHead: SubtypeEdge? = null;
    unsafe {
      let p = (this.subtypeBuckets as usize*)[slot];
      if (p != 0) prevHead = p as SubtypeEdge;
    }
    let e = SubtypeEdge {
      parentPtr: parentPtr,
      parentLen: parentLen,
      childPtr: childPtr,
      childLen: childLen,
      hashNext: prevHead,
    };
    unsafe {
      (this.subtypes as usize*)[this.subtypeCount] = e as usize;
      (this.subtypeBuckets as usize*)[slot] = e as usize;
    }
    this.subtypeCount += 1;
  }

  private recordCalleeDep(calleeIdx: i32): void {
    if (this.recordingCallers == 0) return;
    let cur = this.curFn;
    if (cur == null) return;
    let caller = cur.idx;
    if (calleeIdx < 0 || calleeIdx >= this.fnCount || calleeIdx == caller) return;
    unsafe {
      let heads = this.callerHead as i32*;
      let h = heads[calleeIdx];
      let idxPool = this.callerIdxPool as i32*;
      if (h >= 0 && idxPool[h] == caller) return;
      if (this.callerEdgeCount >= this.callerEdgeCap) {
        let newCap = this.callerEdgeCap * 2;
        let newIdx = alloc((newCap * 4) as usize);
        let newNxt = alloc((newCap * 4) as usize);
        if (this.callerEdgeCount > 0) {
          copyBytes(newIdx, this.callerIdxPool, (this.callerEdgeCount * 4) as usize);
          copyBytes(newNxt, this.callerNextPool, (this.callerEdgeCount * 4) as usize);
        }
        this.callerIdxPool = newIdx;
        this.callerNextPool = newNxt;
        this.callerEdgeCap = newCap;
        idxPool = newIdx as i32*;
      }
      let nxtPool = this.callerNextPool as i32*;
      let ei = this.callerEdgeCount;
      this.callerEdgeCount = ei + 1;
      idxPool[ei] = caller;
      nxtPool[ei] = h;
      heads[calleeIdx] = ei;
    }
  }

  // Builtin stdlib summary for low-level non-retaining memory/string operations.
  // Returns: 1 = handled as builtin, 0 = not a known builtin.
  // Sets `this.qBuiltinRetAlias` (bitmask of params aliased by return).
  private checkBuiltinSummary(rawName: String): i32 {
    this.qBuiltinRetAlias = 0 as u32;
    let name = this.stripModuleManglePrefix(rawName);
    let p = name.data as usize;
    let l = name.len as i32;
    if (l < 5 || l > 20) return 0;
    if (
      rawEqLit(p, l, "sizeof" as u8*, 6) ||
      rawEqLit(p, l, "copyBytes" as u8*, 9) ||
      rawEqLit(p, l, "moveBytes" as u8*, 9) ||
      rawEqLit(p, l, "zeroBytes" as u8*, 9) ||
      rawEqLit(p, l, "setBytes" as u8*, 8) ||
      rawEqLit(p, l, "bytesEqual" as u8*, 10) ||
      rawEqLit(p, l, "bytesSliceEqual" as u8*, 15) ||
      rawEqLit(p, l, "compareBytes" as u8*, 12) ||
      rawEqLit(p, l, "cStringLength" as u8*, 13) ||
      rawEqLit(p, l, "findByte" as u8*, 8) ||
      rawEqLit(p, l, "isAsciiSpace" as u8*, 12) ||
      rawEqLit(p, l, "isAsciiDigit" as u8*, 12) ||
      rawEqLit(p, l, "String_equals" as u8*, 13) ||
      rawEqLit(p, l, "String_compare" as u8*, 14) ||
      rawEqLit(p, l, "String_startsWith" as u8*, 17) ||
      rawEqLit(p, l, "String_endsWith" as u8*, 15) ||
      rawEqLit(p, l, "String_indexOf" as u8*, 14) ||
      rawEqLit(p, l, "String_find" as u8*, 11) ||
      rawEqLit(p, l, "String_contains" as u8*, 15) ||
      rawEqLit(p, l, "String_hash" as u8*, 11) ||
      rawEqLit(p, l, "String_isValid" as u8*, 14) ||
      rawEqLit(p, l, "String_isEmpty" as u8*, 14) ||
      rawEqLit(p, l, "printError" as u8*, 10) ||
      rawEqLit(p, l, "print" as u8*, 5) ||
      rawEqLit(p, l, "writeStderr" as u8*, 11) ||
      rawEqLit(p, l, "writeStdout" as u8*, 11) ||
      rawEqLit(p, l, "readDescriptor" as u8*, 14) ||
      rawEqLit(p, l, "writeDescriptor" as u8*, 15) ||
      rawEqLit(p, l, "closeDescriptor" as u8*, 15) ||
      rawEqLit(p, l, "rcRetain" as u8*, 8) ||
      rawEqLit(p, l, "rcRelease" as u8*, 9) ||
      rawEqLit(p, l, "rcRetainLocal" as u8*, 13) ||
      rawEqLit(p, l, "rcReleaseLocal" as u8*, 14) ||
      rawEqLit(p, l, "rcPurpleCount" as u8*, 13) ||
      rawEqLit(p, l, "rcCycleTrackedCount" as u8*, 19) ||
      rawEqLit(p, l, "rcStrongCount" as u8*, 13) ||
      rawEqLit(p, l, "rcWeakCount" as u8*, 11) ||
      rawEqLit(p, l, "rcWeakRetain" as u8*, 12) ||
      rawEqLit(p, l, "rcWeakRelease" as u8*, 13) ||
      rawEqLit(p, l, "rcWeakUpgrade" as u8*, 13) ||
      rawEqLit(p, l, "rcSetRawDtor" as u8*, 12) ||
      rawEqLit(p, l, "rcReuseCount" as u8*, 12) ||
      rawEqLit(p, l, "rcResetReuseCount" as u8*, 17) ||
      rawEqLit(p, l, "regionEnter" as u8*, 11) ||
      rawEqLit(p, l, "regionExit" as u8*, 10) ||
      rawEqLit(p, l, "regionAlloc" as u8*, 11) ||
      rawEqLit(p, l, "regionAllocUninit" as u8*, 17) ||
      rawEqLit(p, l, "regionAllocatedBytes" as u8*, 20) ||
      rawEqLit(p, l, "regionActiveDepth" as u8*, 17) ||
      rawEqLit(p, l, "Heap_deallocate" as u8*, 15)
    ) {
      return 1;
    }
    if (
      rawEqLit(p, l, "String_new" as u8*, 10) ||
      rawEqLit(p, l, "String_fromBytes" as u8*, 16) ||
      rawEqLit(p, l, "String_fromCString" as u8*, 18) ||
      rawEqLit(p, l, "String_slice" as u8*, 12) ||
      rawEqLit(p, l, "String_trim" as u8*, 11)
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
    let sc = 0;
    let scPtr: usize = 0;
    let scLen = 0;
    if (typeNameLen > 0) {
      let se = this.findStructEntry(typeNamePtr, typeNameLen);
      if (se != null && se.isScoped != 0) {
        sc = 1;
        scPtr = se.namePtr;
        scLen = se.nameLen;
      }
    }
    let slotPtr = scratchAlloc(sizeof(LocalSlot));
    unsafe { let slot = slotPtr as LocalSlot;
    slot.namePtr = namePtr;
    slot.nameLen = nameLen;
    slot.typeNamePtr = typeNamePtr;
    slot.typeNameLen = typeNameLen;
    slot.scopeLoopDepth = this.curLoopDepth;
    slot.scopeBlockDepth = this.curBlockDepth;
    slot.isParam = isParam;
    slot.paramIdx = paramIdx;
    slot.declNode = declNode;
    slot.paramMask = ((1 as u32) << (paramIdx as u32)) if (isParam != 0 && paramIdx < MAX_TRACKED_PARAMS) else (0 as u32);
    slot.siteIdx = -1;
    slot.isScoped = sc;
    slot.scopedTypePtr = scPtr;
    slot.scopedTypeLen = scLen;
    slot.explicitTier = ALLOC_TIER_UNSET;
    let idx = this.localCount;
    this.setLocal(idx, slot);
    this.localCount += 1;
    return idx; }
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
    let s = new AllocSite();
    s.id = fnS.siteCount;
    s.kind = kind;
    s.node = node;
    s.letNode = letNode;
    s.loopNode = this.curLoopNode;
    s.loopDepth = this.curLoopDepth;
    s.escapeTargetLoopDepth = 999999;
    s.isForExtra = this.inForExtra;
    s.knownSize = knownSize;
    s.explicitTier = ALLOC_TIER_UNSET;
    s.explicitAnnNode = null;
    s.escapesReturn = 0;
    s.escapesPersistent = 0;
    s.escapesLoopOuter = 0;
    s.escapesNonRcField = 0;
    s.isReassigned = 0;
    s.isUniqueOwner = 0;
    s.lastUseStmt = null;
    s.isLocalRc = 0;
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
      let scopedSe: StructSizeEntry? = null;
      if (prov.isScoped != 0 && prov.scopedTypeLen > 0) {
        scopedSe = this.findStructEntry(prov.scopedTypePtr, prov.scopedTypeLen);
      }
      if (scopedSe == null && prov.typeNameLen > 0) {
        let cand = this.findStructEntry(prov.typeNamePtr, prov.typeNameLen);
        if (cand != null && cand.isScoped != 0) scopedSe = cand;
      }
      if (scopedSe != null && scopedSe.isScoped != 0) {
        let fnName = String.new(fnS.namePtr, fnS.nameLen as isize);
        let ctorSuffix = String.fromCString("_constructor" as usize);
        let isOwnCtorRet = false;
        if (toReturn && fnName.len > ctorSuffix.len && fnName.endsWith(ctorSuffix)) {
          let ctorOwner = fnName.slice(0, fnName.len - ctorSuffix.len);
          let scopedName = String.new(scopedSe.namePtr, scopedSe.nameLen as isize);
          if (ctorOwner.equals(scopedName)) {
            isOwnCtorRet = true;
          }
        }
        if (!isOwnCtorRet) {
          let dispName = this.stripModuleManglePrefix(String.new(scopedSe.namePtr, scopedSe.nameLen as isize));
          let mb = new ByteBuffer(160);
          mb.writeString("cannot escape @local value of type '" as u8*);
          mb.writeView(dispName);
          mb.writeString("' (" as u8*);
          mb.writeString(escapeReasonStr(reason));
          mb.writeString(")" as u8*);
          diagErrorAtFileId(fileId, line, 1, mb.toView());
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
        let dn = loc.declNode;
        if (dn != null && dn.kind == NodeKind.Let) {
          dn.op = dn.op | LET_FLAG_ESCAPES;
        }
      }
    }

    // 1. Propagate to function parameters
    if (prov.paramMask != (0 as u32)) {
      if (toReturn) {
        if (!this.isPureScalarOrVoidTypeName(fnS.retTypeNamePtr, fnS.retTypeNameLen)) {
          let prev = fnS.retAliasesParam;
          fnS.retAliasesParam = fnS.retAliasesParam | prov.paramMask;
          if (fnS.retAliasesParam != prev) this.changed = 1;
        }
      } else {
        let pi = 0;
        while (pi < fnS.paramCount) {
          let bit = (1 as u32) << (pi as u32);
          if ((prov.paramMask & bit) != (0 as u32)) {
            if ((fnS.paramEscapes & bit) == (0 as u32)) {
              fnS.paramEscapes = fnS.paramEscapes | bit;
              unsafe { (fnS.paramEscapeLines as i32*)[pi] = line;
              (fnS.paramEscapeReasons as i32*)[pi] = reason; }
              this.changed = 1;
            }
          }
          pi += 1;
        }
      }
    }

    // 2. Propagate to local allocation sites (64-bit mask + conservative overflow for sites >= 64)
    if (prov.siteMask != (0 as u64) || prov.hasOverflowSite != 0) {
      let si = 0;
      let limit = fnS.siteCount if fnS.siteCount < 64 else 64;
      while (si < limit) {
        if ((prov.siteMask & ((1 as u64) << (si as u64))) != (0 as u64)) {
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
      if (prov.hasOverflowSite != 0 && fnS.siteCount > 64) {
        let oi = 64;
        while (oi < fnS.siteCount) {
          let s = this.getSite(oi);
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
          oi += 1;
        }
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

  private markProvNonRcEscape(prov: ExprProv): void {
    let fnS = this.curFn;
    if (fnS == null || this.checkingScoped != 0) return;
    if (prov.paramMask != (0 as u32)) {
      let prev = fnS.paramEscapesNonRc;
      fnS.paramEscapesNonRc = fnS.paramEscapesNonRc | prov.paramMask;
      if (fnS.paramEscapesNonRc != prev) this.changed = 1;
    }
    if (prov.siteMask != (0 as u64) || prov.hasOverflowSite != 0) {
      let si = 0;
      let limit = fnS.siteCount if fnS.siteCount < 64 else 64;
      while (si < limit) {
        if ((prov.siteMask & ((1 as u64) << (si as u64))) != (0 as u64)) {
          let s = this.getSite(si);
          if (s.escapesNonRcField == 0) {
            s.escapesNonRcField = 1;
            this.changed = 1;
          }
        }
        si += 1;
      }
      if (prov.hasOverflowSite != 0 && fnS.siteCount > 64) {
        let oi = 64;
        while (oi < fnS.siteCount) {
          let s = this.getSite(oi);
          if (s.escapesNonRcField == 0) {
            s.escapesNonRcField = 1;
            this.changed = 1;
          }
          oi += 1;
        }
      }
    } else if (prov.siteIdx >= 0 && prov.siteIdx < fnS.siteCount) {
      let s = this.getSite(prov.siteIdx);
      if (s.escapesNonRcField == 0) {
        s.escapesNonRcField = 1;
        this.changed = 1;
      }
    }
  }

  private markSiteLoopOuter(prov: ExprProv, targetLoopDepth: i32, line: i32, fileId: i32): void {
    let fnS = this.curFn;
    if (fnS == null) return;
    if (prov.siteMask != (0 as u64) || prov.hasOverflowSite != 0) {
      let si = 0;
      let limit = fnS.siteCount if fnS.siteCount < 64 else 64;
      while (si < limit) {
        if ((prov.siteMask & ((1 as u64) << (si as u64))) != (0 as u64)) {
          let s = this.getSite(si);
          if (s.loopDepth > targetLoopDepth) {
            if (targetLoopDepth < s.escapeTargetLoopDepth) s.escapeTargetLoopDepth = targetLoopDepth;
            if (s.escapesLoopOuter == 0) {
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
        si += 1;
      }
      if (prov.hasOverflowSite != 0 && fnS.siteCount > 64) {
        let oi = 64;
        while (oi < fnS.siteCount) {
          let s = this.getSite(oi);
          if (s.loopDepth > targetLoopDepth) {
            if (targetLoopDepth < s.escapeTargetLoopDepth) s.escapeTargetLoopDepth = targetLoopDepth;
            if (s.escapesLoopOuter == 0) {
              s.escapesLoopOuter = 1;
              if (s.escapeReason == ESC_NONE) {
                s.escapeReason = ESC_LOOP_OUTER;
                s.escapeLine = line;
                s.escapeFileId = fileId;
              }
              this.changed = 1;
            }
          }
          oi += 1;
        }
      }
    } else if (prov.siteIdx >= 0 && prov.siteIdx < fnS.siteCount) {
      let s = this.getSite(prov.siteIdx);
      if (s.loopDepth > targetLoopDepth) {
        if (targetLoopDepth < s.escapeTargetLoopDepth) s.escapeTargetLoopDepth = targetLoopDepth;
        if (s.escapesLoopOuter == 0) {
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
  }

  private isKnownStdContainerMethod(rawName: String): bool {
    let sv = this.stripModuleManglePrefix(rawName);
    let p = sv.data as usize;
    let l = sv.len as i32;
    if (l < 8) return false;
    return (
      rawStartsWithLit(p, l, "Vector__" as u8*, 8) ||
      rawStartsWithLit(p, l, "HashMap__" as u8*, 9) ||
      rawStartsWithLit(p, l, "HashSet__" as u8*, 9) ||
      rawStartsWithLit(p, l, "Deque__" as u8*, 7) ||
      rawStartsWithLit(p, l, "ByteBuffer_" as u8*, 11)
    );
  }

  // Union summaries across a callee and all closed-world subclass/trait overrides (`Prefix_method`).
  private queryClosedWorldCallee(calleeName: String): void {
    this.qParamEscapes = 0 as u32;
    this.qParamEscapesNonRc = 0 as u32;
    this.qRetAliasesParam = 0 as u32;
    this.qRetFresh = 0;
    this.qIsExtern = 0;
    this.qPrimaryFnIdx = -1;
    this.qHasManualScratch = 0;
    this.qHasManualPool1 = 0;

    if (this.checkBuiltinSummary(calleeName) != 0) {
      this.qRetAliasesParam = this.qBuiltinRetAlias;
      return;
    }

    let primaryIdx = this.findFnIdxView(calleeName);
    this.qPrimaryFnIdx = primaryIdx;
    let foundAny = 0;
    if (primaryIdx >= 0) {
      this.recordCalleeDep(primaryIdx);
      let f = this.getFn(primaryIdx);
      this.qParamEscapes = this.qParamEscapes | f.paramEscapes;
      this.qParamEscapesNonRc = this.qParamEscapesNonRc | f.paramEscapesNonRc;
      this.qRetAliasesParam = this.qRetAliasesParam | f.retAliasesParam;
      if (f.isAllocatorInternal == 0 && f.hasManualScratch != 0) this.qHasManualScratch = 1;
      if (f.isAllocatorInternal == 0 && f.hasManualPool1 != 0) this.qHasManualPool1 = 1;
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
    // Use lastIndexOf('_') so module-mangled (`_mN_Base_foo`) and monomorphized (`Box__i32_foo`) names split cleanly.
    let underIdx: isize = -1;
    let ci: isize = calleeName.len - 1;
    while (ci > 0) {
      unsafe { if (calleeName.data[ci] == 95u8) { // '_'
        underIdx = ci;
        break;
      } }
      ci -= 1;
    }
    if (underIdx > 0 && underIdx + 1 < calleeName.len && this.subtypeCount > 0) {
      let basePtr0 = calleeName.data as usize;
      let baseLen0 = underIdx as i32;
      let rootSlot = (fnv1a32Alloc(basePtr0, baseLen0) as i32) & 1023;
      let hasAnyRootSub = false;
      unsafe {
        let ep0 = (this.subtypeBuckets as usize*)[rootSlot];
        let eCur0: SubtypeEdge? = (ep0 as SubtypeEdge) if ep0 != 0 else null;
        while (eCur0 != null) {
          if (eCur0.parentLen == baseLen0 && bytesSliceEqual(eCur0.parentPtr, baseLen0, basePtr0, baseLen0)) {
            hasAnyRootSub = true;
            break;
          }
          eCur0 = eCur0.hashNext;
        }
      }
      if (hasAnyRootSub) {
        let methodSuffixPtr = calleeName.data + underIdx;
        let methodSuffixLen = (calleeName.len - underIdx) as i32;
        // Multi-hop BFS up to 8 inheritance hops over subtype edges
        unsafe { (this.bfsPtrs as usize*)[0] = basePtr0;
        (this.bfsLens as i32*)[0] = baseLen0; }
        let qHead = 0;
        let qTail = 1;
        let hop = 0;
        while (qHead < qTail && hop < 8) {
          let levelEnd = qTail;
          while (qHead < levelEnd) {
            unsafe { let curPtr = (this.bfsPtrs as usize*)[qHead];
            let curLen = (this.bfsLens as i32*)[qHead];
            let slot = (fnv1a32Alloc(curPtr, curLen) as i32) & 1023;
            let ep = (this.subtypeBuckets as usize*)[slot];
            let edgeCur: SubtypeEdge? = (ep as SubtypeEdge) if ep != 0 else null;
            while (edgeCur != null) {
              let edge = edgeCur;
              if (edge.parentLen == curLen && bytesSliceEqual(edge.parentPtr, edge.parentLen, curPtr, curLen)) {
                let subMethod = makeJoinedNameScratch(
                  String.new(edge.childPtr, edge.childLen as isize),
                  methodSuffixPtr,
                  methodSuffixLen
                );
                let subIdx = this.findFnIdxView(subMethod);
                if (subIdx >= 0) {
                  this.recordCalleeDep(subIdx);
                  let sf = this.getFn(subIdx);
                  this.qParamEscapes = this.qParamEscapes | sf.paramEscapes;
                  this.qParamEscapesNonRc = this.qParamEscapesNonRc | sf.paramEscapesNonRc;
                  this.qRetAliasesParam = this.qRetAliasesParam | sf.retAliasesParam;
                  if (sf.isAllocatorInternal == 0 && sf.hasManualScratch != 0) this.qHasManualScratch = 1;
                  if (sf.isAllocatorInternal == 0 && sf.hasManualPool1 != 0) this.qHasManualPool1 = 1;
                  // Mixed implementations disable single-target fresh cloning
                  this.qRetFresh = 0;
                  foundAny = 1;
                }
                if (qTail < 64) {
                  let seen = false;
                  let si = 0;
                  while (si < qTail) {
                    if (
                      (this.bfsLens as i32*)[si] == edge.childLen &&
                      bytesSliceEqual((this.bfsPtrs as usize*)[si], (this.bfsLens as i32*)[si], edge.childPtr, edge.childLen)
                    ) {
                      seen = true;
                      break;
                    }
                    si += 1;
                  }
                  if (!seen) {
                    (this.bfsPtrs as usize*)[qTail] = edge.childPtr;
                    (this.bfsLens as i32*)[qTail] = edge.childLen;
                    qTail += 1;
                  }
                }
              }
              edgeCur = edge.hashNext;
            } }
            qHead += 1;
          }
          hop += 1;
        }
      }
    }

    if (foundAny != 0 && this.isKnownStdContainerMethod(calleeName)) {
      // Stdlib containers (`Vector`/`HashMap`/`HashSet`/`Deque`/`ByteBuffer`) never escape `this` (param 0)
      // into globals; clearing bit 0 avoids false `this` escape from `releasePtr` -> indirect element dtor calls.
      this.qParamEscapes = this.qParamEscapes & (~(1 as u32));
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
        svEqLit(calleeName, "regionEnter" as u8*, 11) ||
        svEqLit(calleeName, "regionExit" as u8*, 10) ||
        svEqLit(calleeName, "regionAlloc" as u8*, 11) ||
        svEqLit(calleeName, "regionAllocUninit" as u8*, 17) ||
        svEqLit(calleeName, "regionAllocatedBytes" as u8*, 20) ||
        svEqLit(calleeName, "regionActiveDepth" as u8*, 17) ||
        svEqLit(calleeName, "rcReuseOrAlloc" as u8*, 14) ||
        svEqLit(calleeName, "rcReuseCount" as u8*, 12) ||
        svEqLit(calleeName, "rcResetReuseCount" as u8*, 17) ||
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

  private isPureScalarOrVoidTypeName(ptr: usize, len: i32): bool {
    if (len <= 0 || ptr == 0) return false;
    return (
      (len == 2 && (bytesSliceEqual(ptr, 2, "i8" as usize, 2) || bytesSliceEqual(ptr, 2, "u8" as usize, 2))) ||
      (len == 3 && (
        bytesSliceEqual(ptr, 3, "i16" as usize, 3) ||
        bytesSliceEqual(ptr, 3, "i32" as usize, 3) ||
        bytesSliceEqual(ptr, 3, "i64" as usize, 3) ||
        bytesSliceEqual(ptr, 3, "u16" as usize, 3) ||
        bytesSliceEqual(ptr, 3, "u32" as usize, 3) ||
        bytesSliceEqual(ptr, 3, "u64" as usize, 3) ||
        bytesSliceEqual(ptr, 3, "f32" as usize, 3) ||
        bytesSliceEqual(ptr, 3, "f64" as usize, 3)
      )) ||
      (len == 4 && (bytesSliceEqual(ptr, 4, "bool" as usize, 4) || bytesSliceEqual(ptr, 4, "void" as usize, 4))) ||
      (len == 5 && bytesSliceEqual(ptr, 5, "isize" as usize, 5))
    );
  }

  private isScalarOrVoidReturnType(ptr: usize, len: i32): bool {
    if (this.isPureScalarOrVoidTypeName(ptr, len)) return true;
    return len == 5 && ptr != 0 && bytesSliceEqual(ptr, 5, "usize" as usize, 5);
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
        p.hasOverflowSite = l.hasOverflowSite;
        p.isPtrDerivedUsize = l.isPtrDerivedUsize;
        p.isGlobalOrStatic = l.isGlobalOrStatic;
        p.isLocalObj = 1;
        p.localIdx = lIdx;
        p.typeNamePtr = l.typeNamePtr;
        p.typeNameLen = l.typeNameLen;
        p.isScoped = l.isScoped;
        p.scopedTypePtr = l.scopedTypePtr;
        p.scopedTypeLen = l.scopedTypeLen;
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
          // Preserve provenance across integer casts wide enough to hold an address/handle
          // (`i64`, `u64`, `i32`, `u32`, `isize`) so pointer-laundering stores such as
          // `val as i64` or `(dst as usize) as i64` (and `_lmb_*` trampoline casts) keep
          // allocations and parameters from being falsely promoted to scratch.
          let mayHoldPtr =
            nodeNameEq(ty, "i64" as u8*, 3) ||
            nodeNameEq(ty, "u64" as u8*, 3) ||
            nodeNameEq(ty, "i32" as u8*, 3) ||
            nodeNameEq(ty, "u32" as u8*, 3) ||
            nodeNameEq(ty, "isize" as u8*, 5);
          if (
            mayHoldPtr &&
            (
              inner.paramMask != (0 as u32) ||
              inner.siteMask != (0 as u64) ||
              inner.hasOverflowSite != 0 ||
              inner.siteIdx >= 0 ||
              inner.isPtrDerivedUsize != 0
            )
          ) {
            inner.isPtrDerivedUsize = 1;
            return inner;
          }
          // Casting to a narrow/floating/bool scalar (e.g. `u8`, `bool`, `f64`) or a pure scalar value drops provenance
          return makeEmptyProv();
        }
        if (nodeNameEq(ty, "usize" as u8*, 5)) {
          if (inner.paramMask != (0 as u32) || inner.siteMask != (0 as u64) || inner.hasOverflowSite != 0 || inner.siteIdx >= 0) {
            inner.isPtrDerivedUsize = 1;
          }
        } else if (nodeNameEq(ty, "ptr" as u8*, 3)) {
          // Preserve pointer provenance and `@scoped` tag; tag element type if scalar pointer (e.g. `i32*`, `u8*`)
          let elem = ty.firstChild;
          if (elem != null && this.isPureScalarTypeNode(elem)) {
            inner.typeNamePtr = "__scalar_ptr" as usize;
            inner.typeNameLen = 12;
          }
        } else {
          // Preserve `inner.isScoped` across casts/upcasts so casting a `@scoped` value to Base/any cannot bypass `@scoped`!
          inner.typeNamePtr = ty.namePtr;
          inner.typeNameLen = ty.nameLen;
          if (inner.isScoped == 0) {
            let castSe = this.findStructEntry(ty.namePtr, ty.nameLen);
            if (castSe != null && castSe.isScoped != 0) {
              inner.isScoped = 1;
              inner.scopedTypePtr = castSe.namePtr;
              inner.scopedTypeLen = castSe.nameLen;
            }
          }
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
      // Common scalar field `len` / `cap` on String / ByteBuffer
      if (nodeNameEq(node, "len" as u8*, 3) || nodeNameEq(node, "cap" as u8*, 3)) {
        return makeEmptyProv();
      }
      // A field read `obj.field` has the field's declared type (not the receiver's type),
      // and does not inherit a `@scoped` wrapper tag from its parent struct/class.
      if (objProv.typeNameLen > 0) {
        let objSe = this.findStructEntry(objProv.typeNamePtr, objProv.typeNameLen);
        if (objSe != null) {
          let fTy = this.findFieldTypeNode(objSe, node.namePtr, node.nameLen);
          if (objSe.isScoped != 0) {
            objProv.typeNamePtr = 0;
            objProv.typeNameLen = 0;
            objProv.isScoped = 0;
            objProv.scopedTypePtr = 0;
            objProv.scopedTypeLen = 0;
          }
          if (
            fTy != null &&
            fTy.kind == NodeKind.TypeNamed &&
            fTy.nameLen > 0
          ) {
            if (this.findStructEntry(fTy.namePtr, fTy.nameLen) != null) {
              objProv.typeNamePtr = fTy.namePtr;
              objProv.typeNameLen = fTy.nameLen;
            } else if (
              nodeNameEq(fTy, "ptr" as u8*, 3) &&
              fTy.firstChild != null &&
              this.isPureScalarTypeNode(fTy.firstChild)
            ) {
              objProv.typeNamePtr = "__scalar_ptr" as usize;
              objProv.typeNameLen = 12;
            }
          }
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
      // Indexing `String.data[i]` or `ByteBuffer.data[i]` (`u8*`) produces a `u8` scalar;
      // do NOT drop provenance for generic containers like `Vector<Handle>.data[i]`!
      let lNode = node.left;
      if (lNode != null && lNode.kind == NodeKind.Member && nodeNameEq(lNode, "data" as u8*, 4) && baseProv.typeNameLen > 0) {
        let bt = this.stripModuleManglePrefix(String.new(baseProv.typeNamePtr, baseProv.typeNameLen as isize));
        if (svEqLit(bt, "String" as u8*, 6) || svEqLit(bt, "ByteBuffer" as u8*, 10)) {
          return makeEmptyProv();
        }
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
            if (l.siteMask != (0 as u64)) {
              let rsi = 0;
              let rlim = fnS.siteCount if fnS.siteCount < 64 else 64;
              while (rsi < rlim) {
                if ((l.siteMask & ((1 as u64) << (rsi as u64))) != (0 as u64)) {
                  let rs = this.getSite(rsi);
                  if (rs.isReassigned == 0) {
                    rs.isReassigned = 1;
                    this.changed = 1;
                  }
                }
                rsi += 1;
              }
            }
            if (rp.hasOverflowSite != 0) l.hasOverflowSite = 1;
            if (rp.isPtrDerivedUsize != 0) l.isPtrDerivedUsize = 1;
            if (rp.isGlobalOrStatic != 0) l.isGlobalOrStatic = 1;
            if (rp.isScoped != 0 && l.isScoped == 0) {
              l.isScoped = 1;
              l.scopedTypePtr = rp.scopedTypePtr;
              l.scopedTypeLen = rp.scopedTypeLen;
            }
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
          // Assigning into a tagged-enum / compact-enum payload field (`_v<tag>_<idx>`) stores without RC retain.
          if (parseVariantFieldTagAlloc(lhs.namePtr, lhs.nameLen) >= 0) {
            this.markProvEscaping(rp, ESC_FIELD, node.line, node.fileId, false);
            this.markProvNonRcEscape(rp);
          }
          // Storing `val` into `obj.field`:
          // If `obj` (or its aliased allocation site) is global, a parameter, or escapes -> `val` escapes!
          let objSiteEscapes = false;
          if (objProv.siteIdx >= 0 && objProv.siteIdx < fnS.siteCount) {
            let os = this.getSite(objProv.siteIdx);
            if (os.escapesPersistent != 0 || os.escapesReturn != 0) objSiteEscapes = true;
          }
          if (!objSiteEscapes && (objProv.siteMask != (0 as u64) || objProv.hasOverflowSite != 0)) {
            let nSites = fnS.siteCount if fnS.siteCount < 64 else 64;
            for (let si = 0; si < nSites; si += 1) {
              if ((objProv.siteMask & ((1 as u64) << (si as u64))) != (0 as u64)) {
                let os = this.getSite(si);
                if (os.escapesPersistent != 0 || os.escapesReturn != 0) {
                  objSiteEscapes = true;
                  break;
                }
              }
            }
            if (!objSiteEscapes && objProv.hasOverflowSite != 0) {
              objSiteEscapes = true;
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
            // Even into a local object: if the local object lives outside this loop or enclosing block, mark escaping
            let objLoc = this.getLocal(objProv.localIdx);
            this.markSiteLoopOuter(rp, objLoc.scopeLoopDepth, node.line, node.fileId);
            if (rp.localIdx >= 0 && rp.localIdx < this.localCount && this.getLocal(rp.localIdx).scopeBlockDepth > objLoc.scopeBlockDepth) {
              let reason = ESC_PTR_LAUNDER if rp.isPtrDerivedUsize != 0 else ESC_FIELD;
              this.markProvEscaping(rp, reason, node.line, node.fileId, false);
            }
            // Merge stored provenance into the owning local object so if `obj` later escapes, `val` escapes too!
            objLoc.paramMask = objLoc.paramMask | rp.paramMask;
            objLoc.siteMask = objLoc.siteMask | rp.siteMask;
            if (rp.hasOverflowSite != 0) objLoc.hasOverflowSite = 1;
            if (rp.isScoped != 0 && objLoc.isScoped == 0) {
              objLoc.isScoped = 1;
              objLoc.scopedTypePtr = rp.scopedTypePtr;
              objLoc.scopedTypeLen = rp.scopedTypeLen;
            }
          } else {
            let reason = ESC_PTR_LAUNDER if rp.isPtrDerivedUsize != 0 else ESC_FIELD;
            this.markProvEscaping(rp, reason, node.line, node.fileId, false);
          }
        } else if (lhs.kind == NodeKind.Index) {
          let arrProv = this.analyzeExpr(lhs.left, null, depth + 1);
          this.analyzeExpr(lhs.right, null, depth + 1);
          let lhsArr = lhs.left;
          let lhsIdx = lhs.right;
          // Compiler-generated closure call frame (`_cfr_N[0] = env as i64`) stores the callee's own
          // environment pointer in slot 0 solely for synchronous `callIndirect1` dispatch; it does not
          // escape `env`. Arguments in slots >= 1 remain conservatively tracked.
          if (
            lhsArr != null &&
            lhsArr.kind == NodeKind.Ident &&
            lhsArr.nameLen > 5 &&
            bytesSliceEqual(lhsArr.namePtr, 5, "_cfr_" as usize, 5) &&
            lhsIdx != null &&
            lhsIdx.kind == NodeKind.Int &&
            lhsIdx.intVal == 0
          ) {
            return rp;
          }
          let arrSiteEscapes = false;
          if (arrProv.siteIdx >= 0 && arrProv.siteIdx < fnS.siteCount) {
            let asite = this.getSite(arrProv.siteIdx);
            if (asite.escapesPersistent != 0 || asite.escapesReturn != 0) arrSiteEscapes = true;
          }
          if (!arrSiteEscapes && (arrProv.siteMask != (0 as u64) || arrProv.hasOverflowSite != 0)) {
            let nSites = fnS.siteCount if fnS.siteCount < 64 else 64;
            for (let si = 0; si < nSites; si += 1) {
              if ((arrProv.siteMask & ((1 as u64) << (si as u64))) != (0 as u64)) {
                let asite = this.getSite(si);
                if (asite.escapesPersistent != 0 || asite.escapesReturn != 0) {
                  arrSiteEscapes = true;
                  break;
                }
              }
            }
            if (!arrSiteEscapes && arrProv.hasOverflowSite != 0) {
              arrSiteEscapes = true;
            }
          }
          let arrEscapes =
            arrSiteEscapes ||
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
            if (rp.hasOverflowSite != 0) arrLoc.hasOverflowSite = 1;
            if (rp.isScoped != 0 && arrLoc.isScoped == 0) {
              arrLoc.isScoped = 1;
              arrLoc.scopedTypePtr = rp.scopedTypePtr;
              arrLoc.scopedTypeLen = rp.scopedTypeLen;
            }
          }
        } else {
          this.analyzeExpr(lhs, null, depth + 1);
          this.markProvEscaping(rp, ESC_PTR_STORE, node.line, node.fileId, false);
        }
      }
      return rp;
    }
    if (k == NodeKind.NewExpr) {
      let ty = node.typeNode;
      let knownSz = 32;
      let ctorFnIdx = -1;
      let ctorName = String.new(0, 0);
      if (ty != null && ty.kind == NodeKind.TypeNamed) {
        let se = this.findStructEntry(ty.namePtr, ty.nameLen);
        if (se != null) knownSz = se.byteSize;
        ctorName = makeJoinedNameScratch(ty.nameView(), "_constructor" as u8*, 12);
        ctorFnIdx = this.findFnIdxView(ctorName);
      }

      let siteIdx = this.findOrCreateSite(fnS, SITE_NEW_EXPR, node, enclosingLet, knownSz, ctorFnIdx);

      let p = makeEmptyProv();
      if (ty != null && ty.kind == NodeKind.TypeNamed && ty.nameLen > 0) {
        p.typeNamePtr = ty.namePtr;
        p.typeNameLen = ty.nameLen;
        let nse = this.findStructEntry(ty.namePtr, ty.nameLen);
        if (nse != null && nse.isScoped != 0) {
          p.isScoped = 1;
          p.scopedTypePtr = nse.namePtr;
          p.scopedTypeLen = nse.nameLen;
        }
      }
      if (siteIdx >= 0) {
        p.siteIdx = siteIdx;
        if (siteIdx < 64) p.siteMask = (1 as u64) << (siteIdx as u64);
        else p.hasOverflowSite = 1;
      }

      // Check constructor summary (`this` is param 0, args are params 1..k)
      let ctorEscapes: u32 = 0 as u32;
      if (ctorFnIdx >= 0) {
        this.recordCalleeDep(ctorFnIdx);
        let cf = this.getFn(ctorFnIdx);
        if (cf.isAllocatorInternal == 0 && cf.hasManualScratch != 0 && fnS.isAllocatorInternal == 0 && fnS.hasManualScratch == 0) {
          fnS.hasManualScratch = 1;
          this.changed = 1;
        }
        ctorEscapes = cf.paramEscapes;
        if (ctorName.len > 0 && this.isKnownStdContainerMethod(ctorName)) {
          ctorEscapes = ctorEscapes & (~(1 as u32));
        }
        if ((ctorEscapes & (1 as u32)) != (0 as u32)) {
          this.markProvEscaping(p, ESC_CONSTRUCTOR, node.line, node.fileId, false);
        }
      }
      let arg = node.firstChild;
      let argIdx = 1;
      while (arg != null) {
        let argExpr: AstNode? = arg.right if arg.kind == NodeKind.Prop else arg;
        let ap = this.analyzeExpr(argExpr, null, depth + 1);
        if (arg.kind == NodeKind.Prop) {
          this.markProvEscaping(ap, ESC_FIELD, arg.line, node.fileId, false);
        } else if (ctorFnIdx >= 0 && argIdx < MAX_TRACKED_PARAMS) {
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
        // Tagged-enum payload fields (`_v<tag>_<idx>`) do not carry RC retain/release write barriers.
        if (prop.kind == NodeKind.Prop && parseVariantFieldTagAlloc(prop.namePtr, prop.nameLen) >= 0) {
          this.markProvEscaping(pp, ESC_FIELD, prop.line, node.fileId, false);
          this.markProvNonRcEscape(pp);
        }
        out = mergeProv(out, pp);
        prop = prop.next;
      }
      if (node.nameLen > 0) {
        out.typeNamePtr = node.namePtr;
        out.typeNameLen = node.nameLen;
        if (out.isScoped == 0) {
          let rse = this.findStructEntry(node.namePtr, node.nameLen);
          if (rse != null && rse.isScoped != 0) {
            out.isScoped = 1;
            out.scopedTypePtr = rse.namePtr;
            out.scopedTypeLen = rse.nameLen;
          }
        }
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
        if (fnS.isAllocatorInternal == 0) {
          let isPoolMutApi =
            svEqLit(cname, "scratchAllocPool" as u8*, 16) ||
            svEqLit(cname, "scratchAllocPoolUninit" as u8*, 22) ||
            svEqLit(cname, "scratchResetPool" as u8*, 16);
          if (isPoolMutApi && fnS.hasManualPool1 == 0) {
            let p0 = node.firstChild;
            if (p0 == null || p0.kind != NodeKind.Int || p0.intVal != 0) {
              fnS.hasManualPool1 = 1;
              this.changed = 1;
            }
          }
          if (
            isPoolMutApi ||
            svEqLit(cname, "scratchMarkPool" as u8*, 15) ||
            svEqLit(cname, "scratchMark" as u8*, 11) ||
            svEqLit(cname, "scratchAlloc" as u8*, 12) ||
            svEqLit(cname, "scratchAllocUninit" as u8*, 18) ||
            svEqLit(cname, "scratchReset" as u8*, 12)
          ) {
            if (fnS.directManualScratchNode == null) {
              fnS.directManualScratchNode = callee;
            }
            if (fnS.hasManualScratch == 0) {
              fnS.hasManualScratch = 1;
              this.changed = 1;
            }
          }
        }

        // Detect manual RC refcount management inside function body
        if (fnS.isAllocatorInternal == 0) {
          let strippedCname = this.stripModuleManglePrefix(cname);
          if (
            svEqLit(strippedCname, "rcRelease" as u8*, 9) ||
            svEqLit(strippedCname, "rcRetain" as u8*, 8) ||
            svEqLit(strippedCname, "rcAlloc" as u8*, 7) ||
            svEqLit(strippedCname, "rcAllocDtor" as u8*, 11)
          ) {
            fnS.hasManualRc = 1;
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
            if (siteIdx < 64) p.siteMask = (1 as u64) << (siteIdx as u64);
            else p.hasOverflowSite = 1;
          }
          return p;
        }

        // Query closed-world callee summary
        this.queryClosedWorldCallee(cname);

        let pEsc = this.qParamEscapes;
        let pEscNonRc = this.qParamEscapesNonRc;
        let rAlias = this.qRetAliasesParam;
        let rFresh = this.qRetFresh;
        let isExt = this.qIsExtern;
        let primIdx = this.qPrimaryFnIdx;
        if (this.qHasManualScratch != 0 && fnS.isAllocatorInternal == 0 && fnS.hasManualScratch == 0) {
          fnS.hasManualScratch = 1;
          this.changed = 1;
        }
        if (this.qHasManualPool1 != 0 && fnS.isAllocatorInternal == 0 && fnS.hasManualPool1 == 0) {
          fnS.hasManualPool1 = 1;
          this.changed = 1;
        }

        let retProv = makeEmptyProv();
        let retIsScalarOrVoid = false;
        let retIsPureScalarOrVoid = false;
        if (primIdx >= 0) {
          if (primIdx == fnS.idx) fnS.isRecursive = 1;
          let pf = this.getFn(primIdx);
          retProv.typeNamePtr = pf.retTypeNamePtr;
          retProv.typeNameLen = pf.retTypeNameLen;
          retIsScalarOrVoid = this.isScalarOrVoidReturnType(pf.retTypeNamePtr, pf.retTypeNameLen);
          retIsPureScalarOrVoid = this.isPureScalarOrVoidTypeName(pf.retTypeNamePtr, pf.retTypeNameLen);
          if (pf.retEscapesGlobal != 0 && !retIsPureScalarOrVoid) retProv.isGlobalOrStatic = 1;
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
            if ((pEscNonRc & bit) != (0 as u32)) {
              this.markProvNonRcEscape(ap);
            }
            if ((rAlias & bit) != (0 as u32) && !retIsPureScalarOrVoid) {
              retProv = mergeProv(retProv, ap);
            }
          } else {
            this.markProvEscaping(ap, ESC_CALL, node.line, node.fileId, false);
          }
          arg = arg.next;
          ai += 1;
        }
        if (retIsScalarOrVoid) {
          retProv.isScoped = 0;
          retProv.scopedTypePtr = 0;
          retProv.scopedTypeLen = 0;
        }

        // If callee returns a fresh allocation, register a SITE_FRESH_CALL for context-sensitive specialization!
        if (rFresh != 0 && primIdx >= 0) {
          let fSiteIdx = this.findOrCreateSite(fnS, SITE_FRESH_CALL, node, enclosingLet, -1, primIdx);
          if (fSiteIdx >= 0) {
            let fp = makeEmptyProv();
            fp.siteIdx = fSiteIdx;
            if (fSiteIdx < 64) fp.siteMask = (1 as u64) << (fSiteIdx as u64);
            else fp.hasOverflowSite = 1;
            retProv = mergeProv(retProv, fp);
          }
        }
        return retProv;
      } else if (callee != null && callee.kind == NodeKind.Member) {
        let baseExpr = callee.left;
        let methPtr = callee.namePtr;
        let methLen = callee.nameLen;

        // Special builtin: `memory.grow(pages)`
        if (
          baseExpr != null &&
          baseExpr.kind == NodeKind.Ident &&
          nodeNameEq(baseExpr, "memory" as u8*, 6) &&
          rawEqLit(methPtr, methLen, "grow" as u8*, 4)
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
        let resolvedTypeName = String.new(0, 0);
        if (
          baseExpr != null &&
          baseExpr.kind == NodeKind.Ident &&
          this.findLocalIdx(baseExpr.namePtr, baseExpr.nameLen) < 0 &&
          !this.isGlobalName(baseExpr.namePtr, baseExpr.nameLen)
        ) {
          let bp = baseExpr.namePtr;
          let bl = baseExpr.nameLen;
          if (
            this.findStructEntry(bp, bl) != null ||
            rawEqLit(bp, bl, "String" as u8*, 6) ||
            rawEqLit(bp, bl, "Path" as u8*, 4) ||
            rawEqLit(bp, bl, "Heap" as u8*, 4) ||
            rawEqLit(bp, bl, "Arena" as u8*, 5) ||
            rawEqLit(bp, bl, "Scratch" as u8*, 7)
          ) {
            isStaticCall = true;
            resolvedTypeName = baseExpr.nameView();
          }
        }

        if (!isStaticCall && baseExpr != null) {
          if (baseExpr.kind == NodeKind.Ident) {
            let blIdx = this.findLocalIdx(baseExpr.namePtr, baseExpr.nameLen);
            if (blIdx >= 0) {
              let bl = this.getLocal(blIdx);
              if (bl.typeNameLen > 0) {
                resolvedTypeName = String.new(bl.typeNamePtr, bl.typeNameLen as isize);
              }
            }
          }
          if (resolvedTypeName.len == 0) {
            let recTy = inferExprTypeNodeRef(this.prog, fnS.node, baseExpr, 0);
            if (recTy != null && recTy.kind == NodeKind.TypeNamed && recTy.nameLen > 0) {
              resolvedTypeName = recTy.nameView();
            }
          }
        }

        if (resolvedTypeName.len > 0) {
          let methName = callee.nameView();
          let fullName = makeMethodNameScratch(resolvedTypeName, methName);
          this.queryClosedWorldCallee(fullName);

          let pEsc = this.qParamEscapes;
          let pEscNonRc = this.qParamEscapesNonRc;
          let rAlias = this.qRetAliasesParam;
          let rFresh = this.qRetFresh;
          let isExt = this.qIsExtern;
          let primIdx = this.qPrimaryFnIdx;
          if (
            fnS.isAllocatorInternal == 0 &&
            fnS.hasManualScratch == 0 &&
            (this.qHasManualScratch != 0 || rawEqLit(fullName.data as usize, fullName.len as i32, "Scratch_allocate" as u8*, 16))
          ) {
            fnS.hasManualScratch = 1;
            this.changed = 1;
          }
          if (
            fnS.isAllocatorInternal == 0 &&
            fnS.hasManualPool1 == 0 &&
            this.qHasManualPool1 != 0
          ) {
            fnS.hasManualPool1 = 1;
            this.changed = 1;
          }

          let retProv = makeEmptyProv();
          let retIsScalarOrVoid = false;
          let retIsPureScalarOrVoid = false;
          if (primIdx >= 0) {
            let pf = this.getFn(primIdx);
            retProv.typeNamePtr = pf.retTypeNamePtr;
            retProv.typeNameLen = pf.retTypeNameLen;
            retIsScalarOrVoid = this.isScalarOrVoidReturnType(pf.retTypeNamePtr, pf.retTypeNameLen);
            retIsPureScalarOrVoid = this.isPureScalarOrVoidTypeName(pf.retTypeNamePtr, pf.retTypeNameLen);
          } else if (rawEqLit(resolvedTypeName.data as usize, resolvedTypeName.len as i32, "String" as u8*, 6) && (rawEqLit(methPtr, methLen, "new" as u8*, 3) || rawEqLit(methPtr, methLen, "fromBytes" as u8*, 9) || rawEqLit(methPtr, methLen, "fromCString" as u8*, 11) || rawEqLit(methPtr, methLen, "slice" as u8*, 5) || rawEqLit(methPtr, methLen, "trim" as u8*, 4) || rawEqLit(methPtr, methLen, "add" as u8*, 3))) {
            retProv.typeNamePtr = "String" as usize;
            retProv.typeNameLen = 6;
          }
          let ai = 0;

          if (!isStaticCall && baseExpr != null) {
            let recProv = this.analyzeExpr(baseExpr, null, depth + 1);
            let bit0 = 1 as u32;
            if ((pEsc & bit0) != (0 as u32)) {
              let reason = ESC_EXTERN if isExt != 0 else ESC_CALL;
              this.markProvEscaping(recProv, reason, node.line, node.fileId, false);
            }
            if ((pEscNonRc & bit0) != (0 as u32)) {
              this.markProvNonRcEscape(recProv);
            }
            if ((rAlias & bit0) != (0 as u32) && !retIsPureScalarOrVoid) {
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
              if ((pEscNonRc & bit) != (0 as u32)) {
                this.markProvNonRcEscape(ap);
              }
              if ((rAlias & bit) != (0 as u32) && !retIsPureScalarOrVoid) {
                retProv = mergeProv(retProv, ap);
              }
            } else {
              this.markProvEscaping(ap, ESC_CALL, node.line, node.fileId, false);
            }
            arg = arg.next;
            ai += 1;
          }
          if (retIsScalarOrVoid) {
            retProv.isScoped = 0;
            retProv.scopedTypePtr = 0;
            retProv.scopedTypeLen = 0;
          }

          // Static method calls (`Type.method(...)`) returning a fresh allocation can also be specialized
          // directly to `Type_method__ms_scratch(...)`!
          if (rFresh != 0 && primIdx >= 0 && isStaticCall) {
            let fSiteIdx = this.findOrCreateSite(fnS, SITE_FRESH_CALL, node, enclosingLet, -1, primIdx);
            if (fSiteIdx >= 0) {
              let fp = makeEmptyProv();
              fp.siteIdx = fSiteIdx;
              if (fSiteIdx < 64) fp.siteMask = (1 as u64) << (fSiteIdx as u64);
              else fp.hasOverflowSite = 1;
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
      this.curBlockDepth += 1;
      let c = stmt.firstChild;
      while (c != null) {
        this.analyzeStmt(c, depth + 1);
        c = c.next;
      }
      this.curBlockDepth -= 1;
      this.localCount = savedLocalCount;
      return;
    }
    if (k == NodeKind.Let) {
      // Validate `@alloc(...)` on any `Let` even if its initializer is not an allocation site
      let letTier = ALLOC_TIER_UNSET;
      if (stmt.extra != null && this.collectingSites != 0) {
        letTier = parseAllocAnnotation(stmt.extra, false).tier;
        if (letTier != ALLOC_TIER_UNSET) {
          let rhsRec = stmt.right;
          if (rhsRec != null && rhsRec.kind == NodeKind.RecordLit) {
            let recL = rhsRec.left;
            if (recL != null && recL.kind == NodeKind.Ident) {
              let recSe = this.findStructEntry(recL.namePtr, recL.nameLen);
              if (recSe != null && recSe.isClass != 0) {
                rhsRec.kind = NodeKind.NewExpr;
                rhsRec.intVal = 1;
                rhsRec.typeNode = makeTypeView(recL.nameView(), rhsRec.line, rhsRec.col);
                rhsRec.left = null;
                rhsRec.extra = null;
              }
            }
          }
        }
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
          l.hasOverflowSite = initProv.hasOverflowSite;
          l.isPtrDerivedUsize = initProv.isPtrDerivedUsize;
          l.isGlobalOrStatic = initProv.isGlobalOrStatic;
          if (initProv.isScoped != 0 && l.isScoped == 0) {
            l.isScoped = 1;
            l.scopedTypePtr = initProv.scopedTypePtr;
            l.scopedTypeLen = initProv.scopedTypeLen;
          }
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
              cView.startsWith(String.fromCString("Weak__" as usize)) &&
              cView.endsWith(String.fromCString("_upgrade" as usize))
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
        if (
          !this.isPureScalarOrVoidTypeName(fnS.retTypeNamePtr, fnS.retTypeNameLen) &&
          rp.siteIdx >= 0 &&
          rp.siteIdx < fnS.siteCount &&
          rp.paramMask == (0 as u32) &&
          rp.isGlobalOrStatic == 0
        ) {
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
      // Iterate outermost loop body until local provenance converges (bounded at 8) to avoid 8^depth blowup on nested loops.
      if (stmt.right != null) {
        this.analyzeStmt(stmt.right, depth + 1);
        if (this.checkingScoped == 0) {
          let maxExtra = 3 if prevDepth == 0 else 1;
          let lIter = 0;
          while (lIter < maxExtra) {
            let prevCh = this.changed;
            this.analyzeStmt(stmt.right, depth + 1);
            if (this.changed == prevCh) break;
            lIter += 1;
          }
        }
      }
      this.curLoopDepth = prevDepth;
      this.curLoopNode = prevLoop;
      return;
    }
    if (k == NodeKind.For) {
      let savedLocalCount = this.localCount;
      if (stmt.extra != null) {
        let prevForExtra = this.inForExtra;
        this.inForExtra = 1;
        this.analyzeStmt(stmt.extra, depth + 1);
        this.inForExtra = prevForExtra;
      }
      if (stmt.left != null) this.analyzeExpr(stmt.left, null, depth + 1);
      let prevDepth = this.curLoopDepth;
      let prevLoop = this.curLoopNode;
      this.curLoopDepth = prevDepth + 1;
      this.curLoopNode = stmt;
      if (stmt.firstChild != null) {
        this.analyzeStmt(stmt.firstChild, depth + 1);
        if (stmt.right != null) this.analyzeExpr(stmt.right, null, depth + 1);
        if (this.checkingScoped == 0) {
          let maxExtra = 3 if prevDepth == 0 else 1;
          let lIter = 0;
          while (lIter < maxExtra) {
            let prevCh = this.changed;
            this.analyzeStmt(stmt.firstChild, depth + 1);
            if (stmt.right != null) this.analyzeExpr(stmt.right, null, depth + 1);
            if (this.changed == prevCh) break;
            lIter += 1;
          }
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
    let scMark = scratchMark();
    this.curFn = fnS;
    this.localCount = 0;
    this.curLoopDepth = 0;
    this.curBlockDepth = 0;
    this.curLoopNode = null;
    this.collectingSites = 1 if isFirstPass else 0;

    // Reload existing sites into `sitesArr`
    if (fnS.siteCount > this.sitesCap) {
      this.ensureSitesCap(fnS.siteCount, 0);
    }
    let sc = fnS.sitesHead;
    while (sc != null) {
      this.setSite(sc.id, sc);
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
    this.localCount = 0;
    scratchReset(scMark);
  }

  private computeFnEffFresh(f: FnSummary): i32 {
    let freshSite = f.retFreshSite;
    if (
      f.retAllocatesFresh != 0 &&
      f.retEscapesGlobal == 0 &&
      f.retAliasesParam == (0 as u32) &&
      freshSite != null &&
      freshSite.escapesPersistent == 0 &&
      freshSite.isReassigned == 0
    ) {
      return 1;
    }
    return 0;
  }

  private computeFnSitesScore(f: FnSummary): i64 {
    let score: i64 = 0;
    let sc = f.sitesHead;
    while (sc != null) {
      let bits = sc.escapesReturn + sc.escapesPersistent + sc.escapesLoopOuter + sc.escapesNonRcField + sc.isReassigned;
      score += ((bits as i64) * 1024) - (sc.escapeTargetLoopDepth as i64);
      sc = sc.next;
    }
    return score;
  }

  private runFixedPoint(): void {
    let n = this.fnCount;
    if (n <= 0) return;
    this.callerHead = alloc((n * 4) as usize);
    let initEdges = (n * 4) if n >= 256 else 1024;
    this.callerEdgeCap = initEdges;
    this.callerEdgeCount = 0;
    this.callerIdxPool = alloc((initEdges * 4) as usize);
    this.callerNextPool = alloc((initEdges * 4) as usize);
    let curDirty = alloc(n as usize);
    let nextDirty = alloc(n as usize);
    unsafe {
      let heads = this.callerHead as i32*;
      let cd = curDirty as u8*;
      let nd = nextDirty as u8*;
      let z = 0;
      while (z < n) {
        heads[z] = -1;
        cd[z] = 1u8;
        nd[z] = 0u8;
        z += 1;
      }
    }

    let iter = 0;
    while (iter < 16) {
      this.changed = 0;
      this.recordingCallers = 1 if iter == 0 else 0;
      let i = 0;
      while (i < n) {
        let shouldRun = true;
        if (iter >= 2) {
          unsafe { shouldRun = (curDirty as u8*)[i] != 0u8; }
        }
        if (shouldRun) {
          let fnS = this.getFn(i);
          if (iter == 0) {
            this.analyzeFunction(fnS, true);
          } else {
            let pEsc0 = fnS.paramEscapes;
            let pEscNr0 = fnS.paramEscapesNonRc;
            let rAlias0 = fnS.retAliasesParam;
            let mSc0 = fnS.hasManualScratch;
            let mP10 = fnS.hasManualPool1;
            let effFr0 = this.computeFnEffFresh(fnS);
            let rGl0 = fnS.retEscapesGlobal;
            let rAf0 = fnS.retAllocatesFresh;
            let mRc0 = fnS.hasManualRc;
            let uReg0 = fnS.usesRegion;
            let sScore0 = this.computeFnSitesScore(fnS);

            this.analyzeFunction(fnS, false);

            let extChg =
              fnS.paramEscapes != pEsc0 ||
              fnS.paramEscapesNonRc != pEscNr0 ||
              fnS.retAliasesParam != rAlias0 ||
              fnS.hasManualScratch != mSc0 ||
              fnS.hasManualPool1 != mP10 ||
              this.computeFnEffFresh(fnS) != effFr0;
            let selfChg =
              extChg ||
              fnS.retEscapesGlobal != rGl0 ||
              fnS.retAllocatesFresh != rAf0 ||
              fnS.hasManualRc != mRc0 ||
              fnS.usesRegion != uReg0 ||
              this.computeFnSitesScore(fnS) != sScore0;
            if (selfChg) {
              unsafe { (nextDirty as u8*)[i] = 1u8; }
            }
            if (extChg) {
              unsafe {
                let heads = this.callerHead as i32*;
                let idxPool = this.callerIdxPool as i32*;
                let nxtPool = this.callerNextPool as i32*;
                let nd = nextDirty as u8*;
                let ce = heads[i];
                while (ce >= 0) {
                  nd[idxPool[ce]] = 1u8;
                  ce = nxtPool[ce];
                }
              }
            }
          }
        }
        i += 1;
      }
      this.recordingCallers = 0;
      if (this.changed == 0 && iter >= 1) break;
      if (iter >= 1) {
        let anyDirty = false;
        unsafe {
          let cd = curDirty as u8*;
          let nd = nextDirty as u8*;
          let k = 0;
          while (k < n) {
            let v = nd[k];
            cd[k] = v;
            nd[k] = 0u8;
            if (v != 0u8) anyDirty = true;
            k += 1;
          }
        }
        if (!anyDirty) break;
      }
      iter += 1;
    }
  }

  private refreshDestructors(): void {
    let seInit = this.structsHead;
    while (seInit != null) {
      let se = seInit;
      if (se.hasDtor == 0) {
        let seName = String.new(se.namePtr, se.nameLen as isize);
        let cleanupFn = findTypeCleanupFn(this.prog, seName);
        if (cleanupFn.len > 0) {
          se.hasDtor = 1;
          se.dtorTypeNamePtr = se.namePtr;
          se.dtorTypeNameLen = se.nameLen;
          se.dtorFnNamePtr = cleanupFn.data as usize;
          se.dtorFnNameLen = cleanupFn.len as i32;
        }
      }
      seInit = se.next;
    }
    let seCur = this.structsHead;
    while (seCur != null) {
      let se = seCur;
      if (se.isClass != 0 && se.hasDtor == 0 && se.declNode != null) {
        let curDecl: AstNode? = se.declNode;
        let hops = 0;
        while (curDecl != null && curDecl.kind == NodeKind.Class && hops < 8) {
          let baseTy = curDecl.right;
          if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
          let baseSe = this.findStructEntry(baseTy.namePtr, baseTy.nameLen);
          if (baseSe == null) break;
          if (baseSe.hasDtor != 0) {
            se.hasDtor = 1;
            se.dtorTypeNamePtr = baseSe.dtorTypeNamePtr if baseSe.dtorTypeNameLen > 0 else baseSe.namePtr;
            se.dtorTypeNameLen = baseSe.dtorTypeNameLen if baseSe.dtorTypeNameLen > 0 else baseSe.nameLen;
            se.dtorFnNamePtr = baseSe.dtorFnNamePtr;
            se.dtorFnNameLen = baseSe.dtorFnNameLen;
            break;
          }
          curDecl = baseSe.declNode;
          hops += 1;
        }
      }
      seCur = se.next;
    }
  }

  private markRcManagedClasses(): void {
    let fi = 0;
    while (fi < this.fnCount) {
      let s = this.getFn(fi).sitesHead;
      while (s != null) {
        if (s.kind == SITE_NEW_EXPR && s.finalTier == ALLOC_TIER_RC && s.node.typeNode != null) {
          let ty = s.node.typeNode;
          if (ty.kind == NodeKind.TypeNamed && ty.nameLen > 0) {
            let se = this.findStructEntry(ty.namePtr, ty.nameLen);
            if (se != null && se.declNode != null && se.isClass != 0) {
              se.declNode.op = se.declNode.op | DECL_FLAG_RC_MANAGED;
            }
          }
        }
        s = s.next;
      }
      fi += 1;
    }
    // Only keep `DECL_FLAG_RC_MANAGED` on classes whose `new` sites are ALL RC-allocated;
    // mixed-tier classes (e.g. Arena `Vector`/`HashMap` alongside Rc sites) must not receive
    // unconditional `rcRetain`/`rcRelease`.
    fi = 0;
    while (fi < this.fnCount) {
      let s = this.getFn(fi).sitesHead;
      while (s != null) {
        if (s.kind == SITE_NEW_EXPR && s.finalTier != ALLOC_TIER_RC && s.node.typeNode != null) {
          let ty = s.node.typeNode;
          if (ty.kind == NodeKind.TypeNamed && ty.nameLen > 0) {
            let se = this.findStructEntry(ty.namePtr, ty.nameLen);
            if (se != null && se.declNode != null && se.isClass != 0) {
              se.declNode.op = se.declNode.op & (~DECL_FLAG_RC_MANAGED);
            }
          }
        }
        s = s.next;
      }
      fi += 1;
    }
  }

  private isClassWithDtor(ty: AstNode?): bool {
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.nameLen <= 0) return false;
    let se = this.findStructEntry(ty.namePtr, ty.nameLen);
    return se != null && se.isClass != 0 && se.hasDtor != 0;
  }

  private isCyclicClass(ty: AstNode?): bool {
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.nameLen <= 0) return false;
    let se = this.findStructEntry(ty.namePtr, ty.nameLen);
    return se != null && se.isClass != 0 && se.isCyclic != 0;
  }

  private getOrCreateRcCycleTracer(typeName: String): String {
    let b = new ByteBuffer(typeName.len + 16);
    b.writeString("__rc_trace_" as u8*);
    b.writeView(typeName);
    b.writeByte(0);
    let trampName = String.fromBytes(b.data, typeName.len + 11);
    if (this.findFnIdxView(trampName) >= 0) return trampName;

    let fnNode = newNode(NodeKind.Fn, 1, 1);
    fnNode.setNameView(trampName);

    let param = newNode(NodeKind.Param, 1, 1);
    param.namePtr = "__p" as usize;
    param.nameLen = 3;
    param.typeNode = makeType("usize" as usize, 5, 1, 1);
    appendChild(fnNode, param);
    fnNode.extra = makeType("i32" as usize, 3, 1, 1);

    let body = makeBlock(1, 1);
    let castObj = newNode(NodeKind.Cast, 1, 1);
    castObj.left = makeIdent("__p" as usize, 3, 1, 1);
    castObj.typeNode = makeTypeView(typeName, 1, 1);
    let objName = String.fromCString("__o" as usize);
    let objLet = makeLetView(objName, castObj, 1, 1);
    objLet.typeNode = makeTypeView(typeName, 1, 1);
    appendChild(body, objLet);

    let se = this.findStructEntry(typeName.data as usize, typeName.len as i32);
    let curDecl: AstNode? = se.declNode if se != null else null;
    let hops = 0;
    while (curDecl != null && curDecl.kind == NodeKind.Class && hops < 8) {
      let f = curDecl.firstChild;
      while (f != null) {
        if (f.kind == NodeKind.Field && f.typeNode != null) {
          let fTy = f.typeNode;
          let innerTy: AstNode? = fTy;
          if (fTy != null && fTy.kind == NodeKind.TypeNamed && nodeNameEq(fTy, "opt" as u8*, 3) && fTy.firstChild != null) {
            innerTy = fTy.firstChild;
          }
          if (innerTy != null && innerTy.kind == NodeKind.TypeNamed && innerTy.nameLen > 0) {
            let fSe = this.findStructEntry(innerTy.namePtr, innerTy.nameLen);
            if (fSe != null && fSe.isClass != 0) {
              let mem = newNode(NodeKind.Member, 1, 1);
              mem.left = makeIdentView(objName, 1, 1);
              mem.namePtr = f.namePtr;
              mem.nameLen = f.nameLen;
              let ptrCast = newNode(NodeKind.Cast, 1, 1);
              ptrCast.left = mem;
              ptrCast.typeNode = makeType("usize" as usize, 5, 1, 1);
              let visitCall = makeCall(makeIdent("rcCycleVisitChild" as usize, 17, 1, 1), 1, 1);
              appendChild(visitCall, ptrCast);
              let es = newNode(NodeKind.ExprStmt, 1, 1);
              es.left = visitCall;
              appendChild(body, es);
            }
          }
        }
        f = f.next;
      }
      let baseTy = curDecl.right;
      if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
      let baseSe = this.findStructEntry(baseTy.namePtr, baseTy.nameLen);
      if (baseSe == null || baseSe.declNode == curDecl) break;
      curDecl = baseSe.declNode;
      hops += 1;
    }

    let retStmt = newNode(NodeKind.Return, 1, 1);
    retStmt.left = makeInt(0, 1, 1);
    appendChild(body, retStmt);
    fnNode.right = body;
    appendChild(this.prog, fnNode);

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
    return trampName;
  }

  private letTypeMatchesConcrete(ln: AstNode, tyNamePtr: usize, tyNameLen: i32): bool {
    let lt = ln.typeNode;
    if (lt == null) return true;
    if (lt.kind != NodeKind.TypeNamed || lt.nameLen <= 0 || tyNameLen <= 0) return false;
    if (lt.firstChild != null) return false;
    if (nodeNameEq(lt, "opt" as u8*, 3) || nodeNameEq(lt, "__union" as u8*, 7)) return false;
    if (lt.nameLen != tyNameLen || !bytesSliceEqual(lt.namePtr, lt.nameLen, tyNamePtr, tyNameLen)) {
      return false;
    }
    return this.findStructEntry(lt.namePtr, lt.nameLen) != null;
  }

  private isNonConcreteWrapperLetType(ln: AstNode): bool {
    let lt = ln.typeNode;
    if (lt == null) return false;
    if (lt.kind != NodeKind.TypeNamed) return true;
    let inner: AstNode = lt;
    if (nodeNameEq(inner, "opt" as u8*, 3) && inner.firstChild != null) {
      inner = inner.firstChild;
      if (inner.kind != NodeKind.TypeNamed) return true;
    }
    if (nodeNameEq(inner, "__union" as u8*, 7)) return true;
    if (inner.nameLen > 0 && this.findStructEntry(inner.namePtr, inner.nameLen) == null) {
      return true;
    }
    return false;
  }

  private insertStmtBeforeBlockTail(blk: AstNode, stmt: AstNode): void {
    let nFirst = blk.firstChild;
    if (nFirst == null) return;
    let prev: AstNode = nFirst;
    let cur = prev.next;
    while (cur != null && cur.next != null) {
      prev = cur;
      cur = cur.next;
    }
    stmt.next = cur;
    prev.next = stmt;
  }

  private attachRcCycleTracerToSite(s: AllocSite, ty: AstNode): void {
    let trampName = this.getOrCreateRcCycleTracer(ty.nameView());
    let ln = s.letNode;
    let n = s.node;
    let line = n.line;
    let col = n.col;
    if (
      s.isForExtra == 0 &&
      ln != null &&
      ln.kind == NodeKind.Let &&
      ln.nameLen > 0 &&
      ln.right == n &&
      this.letTypeMatchesConcrete(ln, ty.namePtr, ty.nameLen)
    ) {
      let call = makeCall(makeIdent("rcSetCycleTracer" as usize, 16, line, col), line, col);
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
    } else if (n.kind == NodeKind.Block && n.firstChild != null && n.firstChild.kind == NodeKind.Let) {
      let tmpName = n.firstChild.nameView();
      let call = makeCall(makeIdent("rcSetCycleTracer" as usize, 16, line, col), line, col);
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
      this.insertStmtBeforeBlockTail(n, es);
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

      let call = makeCall(makeIdent("rcSetCycleTracer" as usize, 16, line, col), line, col);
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
    // Check top-level GlobalLet declarations for @scoped types or initializers
    let g = this.globalsHead;
    while (g != null) {
      let decl = g.declNode;
      if (decl != null) {
        let gSe: StructSizeEntry? = null;
        if (g.typeNameLen > 0) {
          let cand = this.findStructEntry(g.typeNamePtr, g.typeNameLen);
          if (cand != null && cand.isScoped != 0) gSe = cand;
        }
        if (gSe == null && decl.right != null) {
          let r = decl.right;
          if (r.kind == NodeKind.NewExpr && r.typeNode != null && r.typeNode.kind == NodeKind.TypeNamed && r.typeNode.nameLen > 0) {
            let cand = this.findStructEntry(r.typeNode.namePtr, r.typeNode.nameLen);
            if (cand != null && cand.isScoped != 0) gSe = cand;
          } else if (r.kind == NodeKind.RecordLit && r.nameLen > 0) {
            let cand = this.findStructEntry(r.namePtr, r.nameLen);
            if (cand != null && cand.isScoped != 0) gSe = cand;
          }
        }
        if (gSe != null) {
          let dispName = this.stripModuleManglePrefix(String.new(gSe.namePtr, gSe.nameLen as isize));
          let mb = new ByteBuffer(160);
          mb.writeString("cannot escape @local value of type '" as u8*);
          mb.writeView(dispName);
          mb.writeString("' (stored in global)" as u8*);
          diagErrorAtFileId(decl.fileId, decl.line, decl.col, mb.toView());
        }
      }
      g = g.next;
    }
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

  private getOrCreateRcDtorTrampoline(typeName: String): String {
    let b = new ByteBuffer(typeName.len + 12);
    b.writeString("__rc_dtor_" as u8*);
    b.writeView(typeName);
    b.writeByte(0);
    let trampName = String.fromBytes(b.data, typeName.len + 10);
    if (this.findFnIdxView(trampName) >= 0) return trampName;

    let dtorName = makeJoinedName(typeName, "_destructor" as u8*, 11);
    let dtorSe = this.findStructEntry(typeName.data as usize, typeName.len as i32);
    if (dtorSe != null && dtorSe.dtorFnNameLen > 0) {
      dtorName = String.new(dtorSe.dtorFnNamePtr, dtorSe.dtorFnNameLen as isize);
    } else {
      let resolved = findTypeCleanupFn(this.prog, typeName);
      if (resolved.len > 0) dtorName = resolved;
    }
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
    return trampName;
  }

  private attachRcDtorToSite(s: AllocSite, ty: AstNode): void {
    let dtorTypeView = ty.nameView();
    let se = this.findStructEntry(ty.namePtr, ty.nameLen);
    if (se != null && se.dtorTypeNameLen > 0) {
      dtorTypeView = String.new(se.dtorTypeNamePtr, se.dtorTypeNameLen as isize);
    }
    let trampName = this.getOrCreateRcDtorTrampoline(dtorTypeView);
    let ln = s.letNode;
    let n = s.node;
    let line = n.line;
    let col = n.col;
    if (
      s.isForExtra == 0 &&
      ln != null &&
      ln.kind == NodeKind.Let &&
      ln.nameLen > 0 &&
      ln.right == n &&
      this.letTypeMatchesConcrete(ln, ty.namePtr, ty.nameLen)
    ) {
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

  // Rung 3: Intra-procedural unique-owner classification (`AliasSolver.singletonSite`)
  // and reverse block-level liveness / last-use discovery.
  private stmtRefsName(n: AstNode?, namePtr: usize, nameLen: i32, depth: i32): bool {
    if (n == null || depth > 48) return false;
    if (n.kind == NodeKind.Ident && n.nameLen == nameLen && bytesSliceEqual(n.namePtr, n.nameLen, namePtr, nameLen)) {
      return true;
    }
    if (this.stmtRefsName(n.left, namePtr, nameLen, depth + 1)) return true;
    if (this.stmtRefsName(n.right, namePtr, nameLen, depth + 1)) return true;
    if (this.stmtRefsName(n.extra, namePtr, nameLen, depth + 1)) return true;
    let c = n.firstChild;
    while (c != null) {
      if (this.stmtRefsName(c, namePtr, nameLen, depth + 1)) return true;
      c = c.next;
    }
    return false;
  }

  private findLastUseStmtInBlock(blk: AstNode, declStmt: AstNode, namePtr: usize, nameLen: i32): AstNode? {
    // Collect sibling pointers in reverse order (single linear scan, up to 256 stmts).
    let arrPtr = scratchAlloc(256 * 8);
    let cnt = 0;
    let cur: AstNode? = declStmt.next;
    let stopAtLoop = false;
    while (cur != null && cnt < 256) {
      unsafe { (arrPtr as usize*)[cnt] = cur as usize; }
      if (cur.kind == NodeKind.While || cur.kind == NodeKind.For || cur.kind == NodeKind.ForIn || cur.kind == NodeKind.Defer) {
        if (this.stmtRefsName(cur, namePtr, nameLen, 0)) {
          stopAtLoop = true;
        }
      }
      cnt += 1;
      cur = cur.next;
    }
    if (stopAtLoop) return null;
    let i = cnt - 1;
    while (i >= 0) {
      unsafe {
        let st = (arrPtr as usize*)[i] as AstNode;
        if (this.stmtRefsName(st, namePtr, nameLen, 0)) {
          return st;
        }
      }
      i -= 1;
    }
    return null;
  }

  private findUniqueOwnerVarIdx(varPtrs: usize, varLens: usize, varCount: i32, namePtr: usize, nameLen: i32): i32 {
    let i = 0;
    while (i < varCount) {
      unsafe {
        if ((varLens as i32*)[i] == nameLen && bytesSliceEqual((varPtrs as usize*)[i], nameLen, namePtr, nameLen)) {
          return i;
        }
      }
      i += 1;
    }
    return -1;
  }

  private registerUniqueOwnerVar(varPtrs: usize, varLens: usize, varCountPtr: usize, namePtr: usize, nameLen: i32): i32 {
    unsafe {
      let vc = (varCountPtr as i32*)[0];
      let ex = this.findUniqueOwnerVarIdx(varPtrs, varLens, vc, namePtr, nameLen);
      if (ex >= 0) return ex;
      if (vc >= 64) return -1;
      (varPtrs as usize*)[vc] = namePtr;
      (varLens as i32*)[vc] = nameLen;
      (varCountPtr as i32*)[0] = vc + 1;
      return vc;
    }
  }

  private collectAliasConstraintsInStmt(
    stmt: AstNode?,
    solver: AliasSolver,
    varPtrs: usize,
    varLens: usize,
    varCountPtr: usize,
    fnS: FnSummary,
    depth: i32
  ): void {
    if (stmt == null || depth > 48) return;
    let k = stmt.kind;
    if (k == NodeKind.Lambda) return;
    if (k == NodeKind.Let && stmt.nameLen > 0) {
      let dstV = this.registerUniqueOwnerVar(varPtrs, varLens, varCountPtr, stmt.namePtr, stmt.nameLen);
      let rhs = stmt.right;
      while (rhs != null && rhs.kind == NodeKind.Cast) rhs = rhs.left;
      if (dstV >= 0 && rhs != null) {
        if (rhs.kind == NodeKind.Ident && rhs.nameLen > 0) {
          let srcV = this.registerUniqueOwnerVar(varPtrs, varLens, varCountPtr, rhs.namePtr, rhs.nameLen);
          if (srcV >= 0) solver.addCopy(dstV, srcV);
        } else if (rhs.kind == NodeKind.Member) {
          let base = rhs.left;
          if (base != null && base.kind == NodeKind.Ident && base.nameLen > 0) {
            let pV = this.registerUniqueOwnerVar(varPtrs, varLens, varCountPtr, base.namePtr, base.nameLen);
            if (pV >= 0) solver.addLoad(dstV, pV);
          }
        }
      }
      return;
    }
    if (k == NodeKind.ExprStmt && stmt.left != null) {
      let ex = stmt.left;
      if (ex.kind == NodeKind.Assign && ex.left != null && ex.right != null) {
        let lhs = ex.left;
        let rhs: AstNode? = ex.right;
        while (rhs != null && rhs.kind == NodeKind.Cast) rhs = rhs.left;
        if (lhs.kind == NodeKind.Ident && lhs.nameLen > 0 && rhs != null && rhs.kind == NodeKind.Ident && rhs.nameLen > 0) {
          let dV = this.registerUniqueOwnerVar(varPtrs, varLens, varCountPtr, lhs.namePtr, lhs.nameLen);
          let sV = this.registerUniqueOwnerVar(varPtrs, varLens, varCountPtr, rhs.namePtr, rhs.nameLen);
          if (dV >= 0 && sV >= 0) solver.addCopy(dV, sV);
        } else if (lhs.kind == NodeKind.Member && lhs.left != null && lhs.left.kind == NodeKind.Ident && rhs != null && rhs.kind == NodeKind.Ident) {
          let pV = this.registerUniqueOwnerVar(varPtrs, varLens, varCountPtr, lhs.left.namePtr, lhs.left.nameLen);
          let sV = this.registerUniqueOwnerVar(varPtrs, varLens, varCountPtr, rhs.namePtr, rhs.nameLen);
          if (pV >= 0 && sV >= 0) solver.addStore(pV, sV);
        } else if (lhs.kind == NodeKind.Index && rhs != null && rhs.kind == NodeKind.Ident && rhs.nameLen > 0) {
          let sV = this.registerUniqueOwnerVar(varPtrs, varLens, varCountPtr, rhs.namePtr, rhs.nameLen);
          if (sV >= 0) solver.markVarEscaped(sV);
        } else if (lhs.kind == NodeKind.Ident && this.findGlobalEntry(lhs.namePtr, lhs.nameLen) != null && rhs != null && rhs.kind == NodeKind.Ident) {
          let sV = this.registerUniqueOwnerVar(varPtrs, varLens, varCountPtr, rhs.namePtr, rhs.nameLen);
          if (sV >= 0) solver.markVarEscaped(sV);
        }
      }
      return;
    }
    if (k == NodeKind.Block) {
      let c = stmt.firstChild;
      while (c != null) {
        this.collectAliasConstraintsInStmt(c, solver, varPtrs, varLens, varCountPtr, fnS, depth + 1);
        c = c.next;
      }
      return;
    }
    if (k == NodeKind.If) {
      this.collectAliasConstraintsInStmt(stmt.right, solver, varPtrs, varLens, varCountPtr, fnS, depth + 1);
      this.collectAliasConstraintsInStmt(stmt.extra, solver, varPtrs, varLens, varCountPtr, fnS, depth + 1);
      return;
    }
    if (k == NodeKind.While || k == NodeKind.ForIn) {
      this.collectAliasConstraintsInStmt(stmt.right, solver, varPtrs, varLens, varCountPtr, fnS, depth + 1);
      return;
    }
    if (k == NodeKind.For) {
      this.collectAliasConstraintsInStmt(stmt.firstChild, solver, varPtrs, varLens, varCountPtr, fnS, depth + 1);
    }
  }

  private analyzeUniqueOwnersAndLastUse(fnS: FnSummary): void {
    let body = fnS.node.right;
    if (body == null || fnS.sitesHead == null || fnS.isAllocatorInternal != 0) return;
    if (fnS.siteCount > 64) return;

    let varPtrs = scratchAlloc(64 * 8);
    let varLens = scratchAlloc(64 * 4);
    let varCountBuf = scratchAlloc(4);
    unsafe { (varCountBuf as i32*)[0] = 0; }
    let solver = new AliasSolver(64, 64, 128);

    // Register every allocation site and bind direct `let x = <site>` owners.
    let s = fnS.sitesHead;
    while (s != null) {
      let sid = solver.registerAllocSite(ALLOC_HEAP, 0 as i64, s.knownSize as i64, s.loopNode != null, s.node.line);
      if (sid >= 0 && s.escapesPersistent != 0) {
        solver.setSiteEscaped(sid, true);
      }
      let ln = s.letNode;
      if (sid >= 0 && ln != null && ln.kind == NodeKind.Let && ln.nameLen > 0) {
        let vid = this.registerUniqueOwnerVar(varPtrs, varLens, varCountBuf, ln.namePtr, ln.nameLen);
        if (vid >= 0) {
          solver.addAddrOf(vid, sid);
        }
      }
      s = s.next;
    }

    this.collectAliasConstraintsInStmt(body, solver, varPtrs, varLens, varCountBuf, fnS, 0);
    solver.solve();

    let totalVars = 0;
    unsafe { totalVars = (varCountBuf as i32*)[0]; }

    // A site is uniquely owned iff its declaring `let` resolves to `singletonSite(vid) == s.id`,
    // no other local variable points to `s.id`, and the site does not persistently escape.
    s = fnS.sitesHead;
    let siteOrdinal = 0;
    while (s != null) {
      let ln = s.letNode;
      if (ln != null && ln.kind == NodeKind.Let && ln.nameLen > 0 && s.escapesPersistent == 0 && siteOrdinal < 64) {
        let vid = this.findUniqueOwnerVarIdx(varPtrs, varLens, totalVars, ln.namePtr, ln.nameLen);
        if (vid >= 0 && solver.singletonSite(vid) == siteOrdinal && !solver.isSiteEscaped(siteOrdinal)) {
          let sharedCount = 0;
          let vi = 0;
          while (vi < totalVars) {
            if (solver.mayPointToSite(vi, siteOrdinal)) sharedCount += 1;
            vi += 1;
          }
          if (sharedCount == 1) {
            s.isUniqueOwner = 1;
            if (body.kind == NodeKind.Block && s.loopNode == null) {
              s.lastUseStmt = this.findLastUseStmtInBlock(body, ln, ln.namePtr, ln.nameLen);
            }
          }
        }
      }
      siteOrdinal += 1;
      s = s.next;
    }
  }

  // Phase 3: Compute inferred placement tiers, verify `@alloc(...)` assertions, emit lints and `--explain-alloc`.
  private classifyAndVerify(): void {
    let stackLimit = getStackAllocLimit();
    let fallbackMode = getAllocFallback();
    if (getMemoryMode() == MEMORY_MODE_RC) {
      fallbackMode = ALLOC_FALLBACK_RC;
    }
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
            unsafe { let pName = String.new((fnS.paramNamePtrs as usize*)[pi], (fnS.paramNameLens as i32*)[pi] as isize);
            let escLine = (fnS.paramEscapeLines as i32*)[pi];
            let escReason = (fnS.paramEscapeReasons as i32*)[pi];
            let an = fnS.noRetainAnnNode;
            let mb = new ByteBuffer(192);
            mb.writeString("function '" as u8*);
            mb.writeView(String.new(fnS.namePtr, fnS.nameLen as isize));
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
            diagErrorAtFileId(fid, ln, cl, mb.toView()); }
            break;
          }
          pi += 1;
        }
      }

      // 1b. Manual scratch usage (`fnS.hasManualScratch`) is inferred transitively across SCCs in runFixedPoint().

      // 1c. Determine automatic region inference eligibility when `--region-infer` is enabled
      if (fnS.isExtern == 0 && fnS.isAllocatorInternal == 0 && fnS.sitesHead != null) {
        this.analyzeUniqueOwnersAndLastUse(fnS);
      }
      if (
        getRegionInfer() &&
        fnS.hasRegionAnn == 0 &&
        fnS.isExtern == 0 &&
        fnS.isExport == 0 &&
        fnS.isAddressTaken == 0 &&
        fnS.isAllocatorInternal == 0 &&
        fnS.isScratchClone == 0 &&
        fnS.sitesHead != null &&
        this.hasRegionRuntime != 0
      ) {
        let anyEscapes = false;
        let anyLocalAlloc = false;
        let rs: AllocSite? = fnS.sitesHead;
        while (rs != null) {
          if (rs.kind == SITE_NEW_EXPR || rs.kind == SITE_ALLOC_CALL) {
            anyLocalAlloc = true;
            if ((rs.escapesReturn != 0 || rs.escapesPersistent != 0) && !this.isReturnedValueStructSelfAlloc(fnS, rs)) {
              anyEscapes = true;
              break;
            }
          }
          rs = rs.next;
        }
        if (anyLocalAlloc && !anyEscapes) {
          fnS.isAutoRegion = 1;
        }
      }

      // 2. Classify each allocation site in `fnS`
      let s = fnS.sitesHead;
      while (s != null) {
        let escapes = s.escapesReturn != 0 || s.escapesPersistent != 0;
        let inferred = ALLOC_TIER_ARENA;

        if (
          fnS.hasRegionAnn != 0 &&
          escapes &&
          (s.kind == SITE_NEW_EXPR || s.kind == SITE_ALLOC_CALL) &&
          !this.isReturnedValueStructSelfAlloc(fnS, s) &&
          s.explicitTier != ALLOC_TIER_ARENA &&
          s.explicitTier != ALLOC_TIER_HEAP
        ) {
          let rBind = s.letNode.nameView() if s.letNode != null else String.fromCString("<alloc>" as usize);
          let mb = new ByteBuffer(224);
          mb.writeString("cannot escape @region-allocated value '" as u8*);
          mb.writeView(rBind);
          mb.writeString("' from function '" as u8*);
          mb.writeView(String.new(fnS.namePtr, fnS.nameLen as isize));
          mb.writeString("' (" as u8*);
          mb.writeString(escapeReasonStr(s.escapeReason));
          mb.writeString(")" as u8*);
          diagErrorAtFileId(s.node.fileId, s.node.line, s.node.col, mb.toView());
        }

        unsafe { if (fnS.isAllocatorInternal != 0) {
          inferred = ALLOC_TIER_ARENA;
        } else if (this.isReturnedValueStructSelfAlloc(fnS, s) && s.knownSize > 0 && s.knownSize <= stackLimit) {
          // Value struct constructor `this = alloc(sizeof(T))`: copied by value into caller frame on return!
          inferred = ALLOC_TIER_STACK;
        } else if (!escapes) {
          // Non-escaping local!
          if (fnS.hasRegionAnn != 0 && (s.kind == SITE_NEW_EXPR || s.kind == SITE_ALLOC_CALL)) {
            if (this.hasRegionRuntime != 0) {
              inferred = ALLOC_TIER_REGION;
            } else if (this.hasScratchRuntime != 0) {
              inferred = ALLOC_TIER_SCRATCH;
            } else {
              inferred = ALLOC_TIER_ARENA;
            }
          } else if (s.kind == SITE_FRESH_CALL) {
            // Do not scratch-specialize RC-returning factories (e.g. classes with `destructor()` under RC)
            let isRcFactory = false;
            if (this.hasRcRuntime != 0 && s.targetFnIdx >= 0) {
              let tf = this.getFn(s.targetFnIdx);
              let tfs = tf.retFreshSite;
              if (
                tfs != null &&
                (tfs.finalTier == ALLOC_TIER_RC ||
                  tfs.inferredTier == ALLOC_TIER_RC ||
                  fallbackMode == ALLOC_FALLBACK_RC ||
                  (tfs.kind == SITE_NEW_EXPR && this.isClassWithDtor(tfs.node.typeNode)))
              ) {
                isRcFactory = true;
              }
            }
            if (isRcFactory) {
              inferred = ALLOC_TIER_RC;
            } else if (s.escapesLoopOuter != 0) {
              inferred = ALLOC_TIER_ARENA;
            } else {
              inferred = ALLOC_TIER_SCRATCH_B if this.hasScratchRuntime != 0 else ALLOC_TIER_ARENA;
            }
          } else if (s.escapesLoopOuter != 0) {
            // Escapes loop iteration into outer local/array: cannot use loop-reclaimed __sp or loop-body Heap_deallocate.
            if (
              fallbackMode == ALLOC_FALLBACK_RC &&
              this.hasRcRuntime != 0 &&
              s.escapesNonRcField == 0 &&
              (s.kind == SITE_NEW_EXPR || s.kind == SITE_ALLOC_CALL)
            ) {
              inferred = ALLOC_TIER_RC;
            } else if (fnS.isAutoRegion != 0 && this.hasRegionRuntime != 0) {
              inferred = ALLOC_TIER_REGION;
            } else {
              inferred = ALLOC_TIER_ARENA;
            }
          } else if (
            s.isReassigned != 0 &&
            fallbackMode == ALLOC_FALLBACK_RC &&
            this.hasRcRuntime != 0 &&
            s.escapesNonRcField == 0 &&
            (s.kind == SITE_NEW_EXPR || s.kind == SITE_ALLOC_CALL)
          ) {
            inferred = ALLOC_TIER_RC;
          } else if (s.knownSize > 0 && s.knownSize <= stackLimit) {
            inferred = ALLOC_TIER_STACK;
          } else if (
            getRegionInfer() &&
            this.hasRegionRuntime != 0 &&
            fnS.isAllocatorInternal == 0 &&
            s.loopNode != null &&
            s.escapesLoopOuter == 0 &&
            s.escapeTargetLoopDepth >= s.loopDepth &&
            (s.kind == SITE_NEW_EXPR || s.kind == SITE_ALLOC_CALL) &&
            !this.isReturnedValueStructSelfAlloc(fnS, s)
          ) {
            inferred = ALLOC_TIER_REGION;
          } else if (fnS.isAutoRegion != 0 && this.hasRegionRuntime != 0) {
            inferred = ALLOC_TIER_REGION;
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
          s.escapesNonRcField == 0 &&
          (s.kind == SITE_NEW_EXPR || (s.kind == SITE_ALLOC_CALL && getMemoryMode() != MEMORY_MODE_GC)) &&
          !(s.kind == SITE_NEW_EXPR && s.node.typeNode != null && s.node.typeNode.nameLen >= 2 && (s.node.typeNode.namePtr as u8*)[0] == ('_' as u8) && (s.node.typeNode.namePtr as u8*)[1] == ('_' as u8))
        ) {
          // Shared / escaping Tier-4 fallback under `--alloc-fallback=rc` (Perceus-style elided RC)
          inferred = ALLOC_TIER_RC;
        } else if (
          this.hasRcRuntime != 0 &&
          s.kind == SITE_NEW_EXPR &&
          s.escapesNonRcField == 0 &&
          this.isClassWithDtor(s.node.typeNode)
        ) {
          // Escaping class with `destructor()` auto-promotes to intrusive RC
          inferred = ALLOC_TIER_RC;
        } else {
          inferred = ALLOC_TIER_ARENA;
        } }

        if (warnPtrLaunder && fnS.isAllocatorInternal == 0 && s.escapeReason == ESC_PTR_LAUNDER) {
          let mb = new ByteBuffer(192);
          mb.writeString("pointer cast to usize stored in memory at line " as u8*);
          mb.writeDecimalI32(s.escapeLine);
          mb.writeString("; consider typed pointers so static analysis can track lifetime" as u8*);
          diagWarnAtFileId(s.node.fileId, s.node.line, s.node.col, mb.toView());
        }
        if (
          getMemoryMode() == MEMORY_MODE_STATIC &&
          fnS.isAllocatorInternal == 0 &&
          inferred == ALLOC_TIER_ARENA &&
          s.loopNode != null &&
          s.explicitTier == ALLOC_TIER_UNSET
        ) {
          let mb = new ByteBuffer(192);
          mb.writeString("allocation inside loop falls back to Arena and may grow unboundedly; consider @alloc(RC) or a scoped region" as u8*);
          diagWarnAtFileId(s.node.fileId, s.node.line, s.node.col, mb.toView());
        }

        s.inferredTier = inferred;
        s.finalTier = inferred if autoEnabled else ALLOC_TIER_ARENA;
        if (s.finalTier == ALLOC_TIER_RC && s.kind == SITE_NEW_EXPR && s.node.typeNode != null && s.node.typeNode.kind == NodeKind.TypeNamed && s.node.typeNode.nameLen > 0) {
          let rcSe = this.findStructEntry(s.node.typeNode.namePtr, s.node.typeNode.nameLen);
          if (rcSe != null) {
            rcSe.hasRcSites = 1;
            // Rung 4: acyclic, non-thread-escaping multi-owner sites use TLS non-atomic RC.
            if (
              this.hasRcLocalRuntime != 0 &&
              fnS.hasManualRc == 0 &&
              s.escapesNonRcField == 0 &&
              rcSe.isCyclic == 0 &&
              !isTypeReachableFromWorker(rcSe.namePtr, rcSe.nameLen)
            ) {
              s.isLocalRc = 1;
            }
          }
        }

        // 3. Verify explicit `@alloc(...)` override and emit lints (advisory no-op under `--memory=gc`)
        if (s.explicitTier != ALLOC_TIER_UNSET && getMemoryMode() != MEMORY_MODE_GC) {
          let ex = s.explicitTier;
          let an = s.explicitAnnNode;
          let fid = an.fileId if (an != null && an.fileId > 0) else s.node.fileId;
          let ln = an.line if (an != null && an.line > 0) else s.node.line;
          let cl = an.col if (an != null && an.col > 0) else s.node.col;
          let bindName = s.letNode.nameView() if s.letNode != null else String.fromCString("<alloc>" as usize);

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
              String.fromCString("@alloc(Heap) requires @modelscript/std/mem/heap runtime" as usize)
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

        // Track Rung 5/6 spill statistics for `selectRung5Or6Backend(prog)`.
        if (fnS.isAllocatorInternal == 0 && s.finalTier == ALLOC_TIER_RC && s.isLocalRc == 0) {
          this.rung56SpillCount += 1;
          if (s.kind == SITE_NEW_EXPR && s.node.typeNode != null && s.node.typeNode.kind == NodeKind.TypeNamed && s.node.typeNode.nameLen > 0) {
            let spSe = this.findStructEntry(s.node.typeNode.namePtr, s.node.typeNode.nameLen);
            if (spSe != null && spSe.isCyclic != 0) {
              this.hasCyclicRcSites = 1;
              if (isTypeReachableFromWorker(spSe.namePtr, spSe.nameLen)) {
                this.hasSharedMutableCyclicIslands = 1;
              }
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
    b.writeView(String.new(fnS.namePtr, fnS.nameLen as isize));
    let sLet = s.letNode;
    if (sLet != null && sLet.nameLen > 0) {
      b.writeString(" :: " as u8*);
      b.writeView(sLet.nameView());
    }
    b.writeString("] -> " as u8*);
    b.writeString(tierNameStr(s.finalTier));
    if (s.finalTier == ALLOC_TIER_SCRATCH_B) {
      b.writeString(" (zero-copy caller pool)" as u8*);
    } else if (s.finalTier == ALLOC_TIER_HEAP && s.isUniqueOwner != 0) {
      b.writeString(" (rung 3 unique-owner, zero RC header)" as u8*);
    } else if (s.finalTier == ALLOC_TIER_RC && s.isLocalRc != 0) {
      b.writeString(" (rung 4 TLS acyclic non-atomic RC)" as u8*);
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
  private getOrCreateScratchClone(callee: FnSummary): String {
    if (callee.scratchCloneIdx >= 0) {
      let existing = this.getFn(callee.scratchCloneIdx);
      return String.new(existing.namePtr, existing.nameLen as isize);
    }
    let freshSite = callee.retFreshSite;
    let freshSiteNode = callee.retFreshSiteNode;
    if (
      this.hasScratchRuntime == 0 ||
      this.cloneCount >= MAX_SPECIALIZE_CLONES ||
      callee.isExtern != 0 ||
      callee.isAllocatorInternal != 0 ||
      callee.isScratchClone != 0 ||
      callee.usesPool1Auto != 0 ||
      callee.retEscapesGlobal != 0 ||
      callee.retAliasesParam != (0 as u32) ||
      callee.retFreshSiteCount != 1 ||
      freshSite == null ||
      freshSite.finalTier == ALLOC_TIER_RC ||
      freshSite.escapesPersistent != 0 ||
      freshSite.isReassigned != 0 ||
      freshSiteNode == null ||
      callee.isRecursive != 0 ||
      callee.bodyStmtCount > MAX_CLONE_BODY_STMTS
    ) {
      return String.new(0, 0);
    }

    let origFn = callee.node;
    let cloneFn = cloneAstSubstIdent(origFn, 0, 0, 0, 0);
    if (cloneFn == null) return String.new(0, 0);

    let cloneName = makeJoinedName(String.new(callee.namePtr, callee.nameLen as isize), "__ms_scratch" as u8*, 12);
    cloneFn.setNameView(cloneName);
    cloneFn.op = cloneFn.op & (~DECL_FLAG_EXPORT); // internal clone

    // Rewrite the matching fresh allocation site in `cloneFn`'s body to allocate from pool 1
    let targetLine = freshSiteNode.line;
    let targetCol = freshSiteNode.col;
    let targetKind = freshSiteNode.kind;
    let rewritten = this.rewriteCloneAllocSite(cloneFn.right, targetKind, targetLine, targetCol, 0);
    if (rewritten == 0) return String.new(0, 0);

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
  private getOrCreatePoolClone(callee: FnSummary): String {
    if (callee.poolCloneIdx >= 0) {
      let existing = this.getFn(callee.poolCloneIdx);
      return String.new(existing.namePtr, existing.nameLen as isize);
    }
    let freshSite = callee.retFreshSite;
    if (
      this.hasAllocInPoolRuntime == 0 ||
      this.hasScratchRuntime == 0 ||
      this.cloneCount >= MAX_SPECIALIZE_CLONES ||
      callee.isExtern != 0 ||
      callee.isAllocatorInternal != 0 ||
      callee.isScratchClone != 0 ||
      callee.usesPool1Auto != 0 ||
      callee.retEscapesGlobal != 0 ||
      callee.retAliasesParam != (0 as u32) ||
      callee.retAllocatesFresh == 0 ||
      freshSite == null ||
      freshSite.finalTier == ALLOC_TIER_RC ||
      freshSite.escapesPersistent != 0 ||
      freshSite.isReassigned != 0
    ) {
      return String.new(0, 0);
    }

    let origFn = callee.node;
    let cloneFn = cloneAstSubstIdent(origFn, 0, 0, 0, 0);
    if (cloneFn == null) return String.new(0, 0);

    let cloneName = makeJoinedName(String.new(callee.namePtr, callee.nameLen as isize), "__ms_pool" as u8*, 9);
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
    if (rewritten == 0) return String.new(0, 0);

    // Forward `__allocPool` through any recursive self-calls inside `cloneFn`
    if (callee.isRecursive != 0) {
      this.rewritePoolCloneSelfCalls(cloneFn.right, String.new(callee.namePtr, callee.nameLen as isize), cloneName, 0);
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

  private rewritePoolCloneSelfCalls(node: AstNode?, origName: String, cloneName: String, depth: i32): void {
    if (node == null || depth > 128) return;
    let cur: AstNode? = node;
    while (cur != null) {
      let n = cur;
      let nLeft = n.left;
      if (n.kind == NodeKind.Call && nLeft != null && nLeft.kind == NodeKind.Ident) {
        if (nLeft.hasName(origName)) {
          n.left = makeIdentView(cloneName, nLeft.line, nLeft.col);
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

  private freshRegionMarkName(): String {
    let b = new ByteBuffer(24);
    b.writeString("__reg_mark_" as u8*);
    b.writeDecimalI32(this.regionMarkCounter);
    this.regionMarkCounter += 1;
    return b.toView();
  }

  // Insert `let __reg_mark_N = regionEnter(); defer regionExit(__reg_mark_N);` at the top of `blk`.
  private insertRegionScopeInBlock(blk: AstNode): void {
    let line = blk.line;
    let col = blk.col;
    let mName = this.freshRegionMarkName();

    let enterCall = makeCall(makeIdent("regionEnter" as usize, 11, line, col), line, col);
    let markLet = makeLetView(mName, enterCall, line, col);

    let exitCall = makeCall(makeIdent("regionExit" as usize, 10, line, col), line, col);
    appendChild(exitCall, makeIdentView(mName, line, col));
    let exitStmt = newNode(NodeKind.ExprStmt, line, col);
    exitStmt.left = exitCall;
    let deferNode = newNode(NodeKind.Defer, line, col);
    deferNode.op = 0;
    deferNode.left = exitStmt;

    markLet.next = deferNode;
    deferNode.next = blk.firstChild;
    blk.firstChild = markLet;
  }

  private freshMarkName(): String {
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

  private loopHasRegionOuterEscape(fnS: FnSummary, targetLoop: AstNode, targetLoopDepth: i32): bool {
    let o = fnS.sitesHead;
    while (o != null) {
      if (
        o.finalTier == ALLOC_TIER_REGION &&
        o.escapesLoopOuter != 0 &&
        (o.loopNode == targetLoop || (o.loopDepth > targetLoopDepth && o.escapeTargetLoopDepth < targetLoopDepth))
      ) {
        return true;
      }
      o = o.next;
    }
    return false;
  }

  private loopHasOuterEscape(fnS: FnSummary, targetLoop: AstNode, targetLoopDepth: i32, targetPool: i32): bool {
    let o = fnS.sitesHead;
    while (o != null) {
      if (o.loopDepth < targetLoopDepth && o.kind == SITE_NEW_EXPR) {
        let onTy = o.node.typeNode;
        if (
          onTy != null &&
          onTy.kind == NodeKind.TypeNamed &&
          nodeNameEq(onTy, "ByteBuffer" as u8*, 10) &&
          (o.finalTier == ALLOC_TIER_STACK || o.finalTier == ALLOC_TIER_SCRATCH || o.finalTier == ALLOC_TIER_SCRATCH_B)
        ) {
          let oPool = 1 if (o.finalTier == ALLOC_TIER_SCRATCH_B || fnS.hasManualScratch != 0) else 0;
          if (oPool == targetPool) return true;
        }
      }
      if (
        o.escapesLoopOuter != 0 &&
        (o.loopNode == targetLoop || (o.loopDepth > targetLoopDepth && o.escapeTargetLoopDepth < targetLoopDepth))
      ) {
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
  private isPrimitiveTypeName(name: String): bool {
    return (
      svEqLit(name, "i8" as u8*, 2) ||
      svEqLit(name, "u8" as u8*, 2) ||
      svEqLit(name, "i16" as u8*, 3) ||
      svEqLit(name, "u16" as u8*, 3) ||
      svEqLit(name, "i32" as u8*, 3) ||
      svEqLit(name, "u32" as u8*, 3) ||
      svEqLit(name, "i64" as u8*, 3) ||
      svEqLit(name, "u64" as u8*, 3) ||
      svEqLit(name, "f32" as u8*, 3) ||
      svEqLit(name, "f64" as u8*, 3) ||
      svEqLit(name, "bool" as u8*, 4) ||
      svEqLit(name, "usize" as u8*, 5) ||
      svEqLit(name, "isize" as u8*, 5) ||
      svEqLit(name, "str" as u8*, 3)
    );
  }

  private resolveElemStructCandidate(cand: String, prevChar: u8, rawName: String, sepPos: isize): String {
    if (cand.len > 0 && this.findStructEntry(cand.data as usize, cand.len as i32) != null) {
      return cand;
    }
    // Handle module-mangled element names where separator + leading '_' forms "___mN_Name"
    if (sepPos > 0 && sepPos + 1 < rawName.len && prevChar == 95u8) {
      let mangled = rawName.slice(sepPos + 1, rawName.len);
      if (mangled.len > 0 && this.findStructEntry(mangled.data as usize, mangled.len as i32) != null) {
        return mangled;
      }
    }
    return String.new(0, 0);
  }

  // Extract the element/value type name from monomorphized container names, preserving nested
  // generic type arguments (e.g. `Vector__Resource` -> `Resource`, `Vector___m3_Resource` -> `_m3_Resource`,
  // `Vector__Vector__i64` -> `Vector__i64`, `HashMap__i64__Vector__f64` -> `Vector__f64`,
  // `HashMap__StringView__Vector__Vector__f64` -> `Vector__Vector__f64`).
  private extractContainerElemName(rawName: String): String {
    let stripped = this.stripModuleManglePrefix(rawName);
    let prefixLen = rawName.len - stripped.len;

    if (stripped.startsWith(String.fromCString("Vector__" as usize))) {
      let elemOffset = prefixLen + 8;
      if (elemOffset < rawName.len) {
        let elemCand = rawName.slice(elemOffset, rawName.len);
        let sepPos = prefixLen + 6;
        unsafe { let prevChar: u8 = rawName.data[sepPos - 1] if sepPos > 0 else 0u8;
        let resolved = this.resolveElemStructCandidate(elemCand, prevChar, rawName, sepPos);
        if (resolved.len > 0) return resolved;
        // Handle leading '_' if `Vector__` is immediately followed by `___mN_Name`
        if (elemOffset + 1 < rawName.len && rawName.data[elemOffset] == 95u8) {
          let trimmed = rawName.slice(elemOffset + 1, rawName.len);
          if (this.findStructEntry(trimmed.data as usize, trimmed.len as i32) != null) {
            return trimmed;
          }
        } }
        return elemCand;
      }
    } else if (stripped.startsWith(String.fromCString("HashMap__" as usize))) {
      let keyStart = prefixLen + 9;
      let sep = keyStart + 1;
      while (sep + 1 < rawName.len) {
        unsafe { if (rawName.data[sep] == 95u8 && rawName.data[sep + 1] == 95u8) {
          let keyCand = rawName.slice(keyStart, sep);
          let keyOk = this.isPrimitiveTypeName(keyCand) || this.findStructEntry(keyCand.data as usize, keyCand.len as i32) != null;
          if (!keyOk && keyStart > 0 && rawName.data[keyStart - 1] == 95u8) {
            let mangledKey = rawName.slice(keyStart - 1, sep);
            keyOk = this.findStructEntry(mangledKey.data as usize, mangledKey.len as i32) != null;
          }
          if (keyOk && sep + 2 < rawName.len) {
            let valCand = rawName.slice(sep + 2, rawName.len);
            let prevChar: u8 = rawName.data[sep - 1] if sep > 0 else 0u8;
            let resolved = this.resolveElemStructCandidate(valCand, prevChar, rawName, sep);
            if (resolved.len > 0) return resolved;
          }
        } }
        sep += 1;
      }
    }

    let lastSep: isize = -1;
    let i: isize = 0;
    while (i + 1 < rawName.len) {
      unsafe { if (rawName.data[i] == 95u8 && rawName.data[i + 1] == 95u8) {
        lastSep = i;
      } }
      i += 1;
    }
    if (lastSep < 0 || lastSep + 2 >= rawName.len) return String.new(0, 0);
    let elemName = rawName.slice(lastSep + 2, rawName.len);
    unsafe { let prevChar: u8 = rawName.data[lastSep - 1] if lastSep > 0 else 0u8;
    let resolvedLast = this.resolveElemStructCandidate(elemName, prevChar, rawName, lastSep);
    if (resolvedLast.len > 0) return resolvedLast; }
    return elemName;
  }

  // Static RC cycle-possibility detection (Tarjan SCC over mutable-field points-to graph):
  // Builds a directed graph of mutable strong class-to-class reference fields (ignoring `Weak<T>`,
  // raw pointers `ptr<T>`, and `DECL_FLAG_READONLY` immutable fields). Marks `se.isCyclic = 1`
  // for every class that lies in a cyclic SCC (size > 1 or self-loop) OR can reach a cyclic SCC
  // through mutable fields. Also emits `--warn-rc-cycle` for classes directly inside a cycle.
  private tarjanCycleScc(
    classCount: i32,
    adj: usize,
    inCycleOut: usize,
    isCyclicOut: usize
  ): void {
    let disc = alloc((classCount * 4) as usize);
    let low = alloc((classCount * 4) as usize);
    let onStk = alloc(classCount as usize);
    let tarjStk = alloc((classCount * 4) as usize);
    let sccId = alloc((classCount * 4) as usize);
    let sccSize = alloc((classCount * 4) as usize);
    let sccSelf = alloc(classCount as usize);
    let dfsNode = alloc((classCount * 4) as usize);
    let dfsEdge = alloc((classCount * 8) as usize);
    unsafe {
      let i = 0;
      while (i < classCount) {
        (disc as i32*)[i] = -1;
        (low as i32*)[i] = 0;
        (onStk as u8*)[i] = 0u8;
        (sccId as i32*)[i] = -1;
        (sccSize as i32*)[i] = 0;
        (sccSelf as u8*)[i] = 0u8;
        (inCycleOut as u8*)[i] = 0u8;
        (isCyclicOut as u8*)[i] = 0u8;
        i += 1;
      }

      let timer = 0;
      let tarjTop = 0;
      let sccCount = 0;
      let start = 0;
      while (start < classCount) {
        if ((disc as i32*)[start] >= 0) {
          start += 1;
          continue;
        }
        let dTop = 0;
        (disc as i32*)[start] = timer;
        (low as i32*)[start] = timer;
        timer += 1;
        (tarjStk as i32*)[tarjTop] = start;
        tarjTop += 1;
        (onStk as u8*)[start] = 1u8;
        (dfsNode as i32*)[dTop] = start;
        (dfsEdge as usize*)[dTop] = (adj as usize*)[start];
        dTop += 1;

        while (dTop > 0) {
          let frame = dTop - 1;
          let u = (dfsNode as i32*)[frame];
          let ePtr = (dfsEdge as usize*)[frame];
          if (ePtr != 0) {
            let e = ePtr as RcCycleEdge;
            let v = e.toIdx;
            (dfsEdge as usize*)[frame] = e.next as usize;
            if (v == u) {
              // Track self-loops directly during traversal.
              (sccSelf as u8*)[u] = 1u8;
            }
            if ((disc as i32*)[v] < 0) {
              (disc as i32*)[v] = timer;
              (low as i32*)[v] = timer;
              timer += 1;
              (tarjStk as i32*)[tarjTop] = v;
              tarjTop += 1;
              (onStk as u8*)[v] = 1u8;
              (dfsNode as i32*)[dTop] = v;
              (dfsEdge as usize*)[dTop] = (adj as usize*)[v];
              dTop += 1;
            } else if ((onStk as u8*)[v] != 0u8) {
              let lv = (disc as i32*)[v];
              if (lv < (low as i32*)[u]) (low as i32*)[u] = lv;
            }
          } else {
            dTop -= 1;
            if ((low as i32*)[u] == (disc as i32*)[u]) {
              let cid = sccCount;
              sccCount += 1;
              let sz = 0;
              while (tarjTop > 0) {
                tarjTop -= 1;
                let w = (tarjStk as i32*)[tarjTop];
                (onStk as u8*)[w] = 0u8;
                (sccId as i32*)[w] = cid;
                sz += 1;
                if (w == u) break;
              }
              (sccSize as i32*)[cid] = sz;
            }
            if (dTop > 0) {
              let parent = (dfsNode as i32*)[dTop - 1];
              let lu = (low as i32*)[u];
              if (lu < (low as i32*)[parent]) (low as i32*)[parent] = lu;
            }
          }
        }
        start += 1;
      }

      // Mark vertices belonging to a cyclic SCC (size > 1 or self-loop).
      let u = 0;
      while (u < classCount) {
        let cid = (sccId as i32*)[u];
        if (cid >= 0 && ((sccSize as i32*)[cid] > 1 || (sccSelf as u8*)[u] != 0u8)) {
          (inCycleOut as u8*)[u] = 1u8;
          (isCyclicOut as u8*)[u] = 1u8;
        }
        u += 1;
      }

      // Reverse reachability propagation along mutable edges: any class that can reach
      // a cyclic SCC through mutable fields is also marked `isCyclic = 1`.
      let propChanged = true;
      let iter = 0;
      while (propChanged && iter < classCount) {
        propChanged = false;
        iter += 1;
        let x = 0;
        while (x < classCount) {
          if ((isCyclicOut as u8*)[x] == 0u8) {
            let e = ((adj as usize*)[x]) as RcCycleEdge?;
            while (e != null) {
              if ((isCyclicOut as u8*)[e.toIdx] != 0u8) {
                (isCyclicOut as u8*)[x] = 1u8;
                propChanged = true;
                break;
              }
              e = e.next;
            }
          }
          x += 1;
        }
      }
    }
  }

  private findClassIdxInTable(classes: usize, classCount: i32, namePtr: usize, nameLen: i32): i32 {
    let i = 0;
    while (i < classCount) {
      unsafe { let se = ((classes as usize*)[i]) as StructSizeEntry;
      if (se.nameLen == nameLen && bytesSliceEqual(se.namePtr, se.nameLen, namePtr, nameLen)) {
        return i;
      } }
      i += 1;
    }
    return -1;
  }

  private addCycleEdgesFromType(fromIdx: i32, rawTy: AstNode?, classes: usize, classCount: i32, adj: usize, depth: i32): void {
    if (rawTy == null || depth > 8) return;
    let ty: AstNode? = rawTy;
    let unwrapSteps = 0;
    while (ty != null && unwrapSteps < 6) {
      if (ty.kind == NodeKind.TypeNamed && ty.firstChild != null) {
        if (
          nodeNameEq(ty, "opt" as u8*, 3) ||
          nodeNameEq(ty, "__array" as u8*, 7)
        ) {
          ty = ty.firstChild;
          unwrapSteps += 1;
          continue;
        }
      }
      break;
    }
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.nameLen <= 0) return;
    let rawName = ty.nameView();
    let stripped = this.stripModuleManglePrefix(rawName);
    // Ignore `Weak<T>` / `Weak__T` and raw pointers `ptr<T>`
    if (
      svEqLit(stripped, "Weak" as u8*, 4) ||
      stripped.startsWith(String.fromCString("Weak__" as usize)) ||
      svEqLit(stripped, "ptr" as u8*, 3)
    ) {
      return;
    }
    let targetIdx = -1;
    if (
      stripped.startsWith(String.fromCString("Vector__" as usize)) ||
      stripped.startsWith(String.fromCString("HashMap__" as usize)) ||
      stripped.startsWith(String.fromCString("HashSet__" as usize)) ||
      stripped.startsWith(String.fromCString("Deque__" as usize))
    ) {
      let elemName = this.extractContainerElemName(rawName);
      if (elemName.len > 0) {
        targetIdx = this.findClassIdxInTable(classes, classCount, elemName.data as usize, elemName.len as i32);
        if (targetIdx < 0) {
          let elemSe = this.findStructEntry(elemName.data as usize, elemName.len as i32);
          if (elemSe != null && elemSe.isClass == 0 && elemSe.declNode != null) {
            let ef = elemSe.declNode.firstChild;
            while (ef != null) {
              if (ef.kind == NodeKind.Field && ef.typeNode != null && (ef.op & DECL_FLAG_READONLY) == 0) {
                this.addCycleEdgesFromType(fromIdx, ef.typeNode, classes, classCount, adj, depth + 1);
              }
              ef = ef.next;
            }
          }
        }
      }
    } else {
      targetIdx = this.findClassIdxInTable(classes, classCount, ty.namePtr, ty.nameLen);
      if (targetIdx < 0) {
        // Walk Struct intermediaries and `__Union__*` structs to find transitive strong class references
        let stSe = this.findStructEntry(ty.namePtr, ty.nameLen);
        if (stSe != null && stSe.isClass == 0 && stSe.declNode != null) {
          let sf = stSe.declNode.firstChild;
          while (sf != null) {
            if (sf.kind == NodeKind.Field && sf.typeNode != null && (sf.op & DECL_FLAG_READONLY) == 0) {
              this.addCycleEdgesFromType(fromIdx, sf.typeNode, classes, classCount, adj, depth + 1);
            }
            sf = sf.next;
          }
        }
      }
    }
    if (targetIdx >= 0) {
      unsafe { let head = ((adj as usize*)[fromIdx]) as RcCycleEdge?;
      let edge = RcCycleEdge { toIdx: targetIdx, next: head };
      (adj as usize*)[fromIdx] = edge as usize; }
    }
  }

  private checkRcCycles(): void {
    // Skip pure Arena/Stack programs that do not use RC at all under `--alloc-fallback=arena`
    if (this.hasRcRuntime == 0 && !isRcFallbackActive()) return;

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
        unsafe { (classes as usize*)[idx] = cur as usize; }
        idx += 1;
      }
      cur = cur.next;
    }

    let adj = alloc((classCount * 8) as usize);
    let ci = 0;
    while (ci < classCount) {
      unsafe { let se = ((classes as usize*)[ci]) as StructSizeEntry;
      // Walk class fields AND inherited superclass fields (up to 8 hops)
      let curDecl: AstNode? = se.declNode;
      let hops = 0;
      while (curDecl != null && curDecl.kind == NodeKind.Class && hops < 8) {
        let f = curDecl.firstChild;
        while (f != null) {
          // Only mutable strong fields contribute to the mutable-field points-to cycle graph.
          if (f.kind == NodeKind.Field && f.typeNode != null && (f.op & DECL_FLAG_READONLY) == 0) {
            this.addCycleEdgesFromType(ci, f.typeNode, classes, classCount, adj, 0);
          }
          f = f.next;
        }
        let baseTy = curDecl.right;
        if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
        let baseSe = this.findStructEntry(baseTy.namePtr, baseTy.nameLen);
        if (baseSe == null || baseSe.declNode == curDecl) break;
        curDecl = baseSe.declNode;
        hops += 1;
      } }
      ci += 1;
    }

    let inCycle = alloc(classCount as usize);
    let isCyclicArr = alloc(classCount as usize);
    this.tarjanCycleScc(classCount, adj, inCycle, isCyclicArr);
    let u = 0;
    while (u < classCount) {
      unsafe {
        let se = ((classes as usize*)[u]) as StructSizeEntry;
        if ((isCyclicArr as u8*)[u] != 0u8) {
          se.isCyclic = 1;
        } else {
          se.isCyclic = 0;
        }
        if ((inCycle as u8*)[u] != 0u8 && getWarnRcCycle()) {
          let decl = se.declNode;
          if (decl != null) {
            let clsName = this.stripModuleManglePrefix(String.new(se.namePtr, se.nameLen as isize));
            let mb = new ByteBuffer(160);
            mb.writeString("class '" as u8*);
            mb.writeView(clsName);
            mb.writeString("' can form a reference cycle under RC; consider Weak<T> on back-references" as u8*);
            diagWarnAtFileId(decl.fileId, decl.line, decl.col, mb.toView());
          }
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
    let isMap = stripped.startsWith(String.fromCString("HashMap__" as usize));
    let isVec = stripped.startsWith(String.fromCString("Vector__" as usize));
    if (!isMap && !isVec) return;

    let elemName = this.extractContainerElemName(rawName);
    if (elemName.len <= 0) return;
    let se = this.findStructEntry(elemName.data as usize, elemName.len as i32);
    if (se == null) return;
    if (isRcFallbackActive()) {
      if (se.isClass == 0 && se.isRefStruct == 0) return;
    } else {
      if (se.isClass == 0 || se.hasDtor == 0) return;
    }

    let suffix = "_ownRcValues" as u8* if isMap else "_ownRcElems" as u8*;
    let suffixLen = 12 if isMap else 11;
    let ownFnName = makeJoinedName(rawName, suffix, suffixLen);
    if (this.findFnIdxView(ownFnName) < 0) return;

    let call = makeCall(makeIdentView(ownFnName, ln.line, ln.col), ln.line, ln.col);
    let n = s.node;
    let directOk = (
      s.isForExtra == 0 &&
      ln.right == n &&
      this.letTypeMatchesConcrete(ln, rawName.data as usize, rawName.len as i32)
    );
    if (!directOk) {
      let line = n.line;
      let col = n.col;
      let nFirst = n.firstChild;
      if (n.kind == NodeKind.Block && nFirst != null && nFirst.kind == NodeKind.Let) {
        // Already wrapped by attachRcDtorToSite: insert `ownRcElems(__rc_tN)` before the trailing result ident
        let tmpName = nFirst.nameView();
        appendChild(call, makeIdentView(tmpName, line, col));
        let es = newNode(NodeKind.ExprStmt, line, col);
        es.left = call;
        this.insertStmtBeforeBlockTail(n, es);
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
        tmpLet.typeNode = makeTypeView(rawName, line, col);
        appendChild(call, makeIdentView(tmpName, line, col));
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
      return;
    }
    appendChild(call, makeIdentView(ln.nameView(), ln.line, ln.col));
    let es = newNode(NodeKind.ExprStmt, ln.line, ln.col);
    es.left = call;
    es.next = ln.next;
    ln.next = es;
  }

  private freshRcBarrierName(prefix: u8*): String {
    let b = new ByteBuffer(24);
    b.writeString(prefix);
    b.writeDecimalI32(this.rcBarrierCounter);
    this.rcBarrierCounter += 1;
    return b.toView();
  }

  private isRcManagedTypeName(namePtr: usize, nameLen: i32): bool {
    if (this.hasRcRuntime == 0 || nameLen <= 0) return false;
    let se = this.findStructEntry(namePtr, nameLen);
    if (se == null || se.hasRcSites == 0) return false;
    if (isRcFallbackActive()) {
      return se.isClass != 0 || se.isRefStruct != 0;
    }
    return se.isClass != 0 && se.hasDtor != 0;
  }

  private findFieldTypeNode(se: StructSizeEntry, fieldPtr: usize, fieldLen: i32): AstNode? {
    let curDecl: AstNode? = se.declNode;
    let hops = 0;
    while (curDecl != null && hops < 8) {
      let f = curDecl.firstChild;
      while (f != null) {
        if (f.kind == NodeKind.Field && f.nameLen == fieldLen && bytesSliceEqual(f.namePtr, f.nameLen, fieldPtr, fieldLen)) {
          let ty = f.typeNode;
          if (ty != null && ty.kind == NodeKind.TypeNamed && nodeNameEq(ty, "opt" as u8*, 3) && ty.firstChild != null) {
            ty = ty.firstChild;
          }
          return ty;
        }
        f = f.next;
      }
      if (curDecl.kind != NodeKind.Class) break;
      let baseTy = curDecl.right;
      if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
      let baseSe = this.findStructEntry(baseTy.namePtr, baseTy.nameLen);
      if (baseSe == null || baseSe.declNode == curDecl) break;
      curDecl = baseSe.declNode;
      hops += 1;
    }
    return null;
  }

  private isNonRcAllocCallNode(call: AstNode): bool {
    if (this.isHeapOwnedCallNode(call)) return true;
    let cal = call.left;
    if (cal == null) return false;
    if (cal.kind == NodeKind.Ident && cal.nameLen > 0) {
      let stripped = this.stripModuleManglePrefix(cal.nameView());
      if (
        svEqLit(stripped, "Heap_allocate" as u8*, 13) ||
        svEqLit(stripped, "Heap_reallocate" as u8*, 15) ||
        svEqLit(stripped, "Arena_allocate" as u8*, 14) ||
        svEqLit(stripped, "Scratch_allocate" as u8*, 16) ||
        svEqLit(stripped, "alloc" as u8*, 5) ||
        svEqLit(stripped, "allocUninit" as u8*, 11) ||
        svEqLit(stripped, "allocInPool" as u8*, 11) ||
        svEqLit(stripped, "allocInPoolUninit" as u8*, 17) ||
        svEqLit(stripped, "allocAligned" as u8*, 12) ||
        svEqLit(stripped, "scratchAlloc" as u8*, 12) ||
        svEqLit(stripped, "scratchAllocUninit" as u8*, 18) ||
        svEqLit(stripped, "scratchAllocPool" as u8*, 16) ||
        svEqLit(stripped, "scratchAllocPoolUninit" as u8*, 22) ||
        svEqLit(stripped, "regionAlloc" as u8*, 11) ||
        svEqLit(stripped, "regionAllocUninit" as u8*, 17) ||
        svEqLit(stripped, "poolAllocSlow" as u8*, 13) ||
        svEqLit(stripped, "regionPoolAllocSlow" as u8*, 19) ||
        svEqLit(stripped, "__stackAlloc" as u8*, 12)
      ) {
        return true;
      }
      let fi = this.findFnIdxView(cal.nameView());
      if (fi >= 0) {
        let cf = this.getFn(fi);
        if (cf.retHeapOwned != 0) return true;
        if (
          cf.retAllocatesFresh != 0 &&
          cf.retFreshSiteCount == 1 &&
          cf.retFreshSite != null &&
          cf.retFreshSite.finalTier != ALLOC_TIER_RC
        ) {
          return true;
        }
      }
      return false;
    }
    if (cal.kind == NodeKind.Member && cal.left != null && cal.nameLen > 0) {
      let recv = cal.left;
      if (
        recv.kind == NodeKind.Ident &&
        nodeNameEq(cal, "allocate" as u8*, 8) &&
        (nodeNameEq(recv, "Heap" as u8*, 4) ||
          nodeNameEq(recv, "Arena" as u8*, 5) ||
          nodeNameEq(recv, "Scratch" as u8*, 7))
      ) {
        return true;
      }
    }
    return false;
  }

  private isKnownNonRcLocalExprRec(fnS: FnSummary, expr: AstNode, depth: i32): bool {
    if (depth > 8) return false;
    if (expr.kind == NodeKind.Null) return false;
    if (expr.kind == NodeKind.NewExpr) {
      return expr.op != ALLOC_TIER_RC;
    }
    if (expr.kind == NodeKind.Cast) {
      let inner = expr.left;
      if (inner == null) return false;
      return this.isKnownNonRcLocalExprRec(fnS, inner, depth + 1);
    }
    if (expr.kind == NodeKind.Call) {
      return this.isNonRcAllocCallNode(expr);
    }
    if (expr.kind == NodeKind.Ident && expr.nameLen > 0) {
      let s = fnS.sitesHead;
      while (s != null) {
        let ln = s.letNode;
        if (ln != null && ln.nameLen == expr.nameLen && bytesSliceEqual(ln.namePtr, ln.nameLen, expr.namePtr, expr.nameLen)) {
          if (!ln.isLetRcOwned() && s.finalTier != ALLOC_TIER_RC) return true;
        }
        s = s.next;
      }
      let body = fnS.node.right;
      if (body != null && this.countLetsNamedInStmt(body, expr.namePtr, expr.nameLen, 0) == 1) {
        let ln = this.findUniqueLetInStmt(body, expr.namePtr, expr.nameLen, 0);
        if (ln != null && !ln.isLetRcOwned()) {
          if (ln.isLetHeapOwned()) return true;
          if (
            ln.right != null &&
            !this.stmtReassignsVar(body, expr.namePtr, expr.nameLen, 0) &&
            this.isKnownNonRcLocalExprRec(fnS, ln.right, depth + 1)
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private isKnownNonRcLocalExpr(fnS: FnSummary, expr: AstNode): bool {
    return this.isKnownNonRcLocalExprRec(fnS, expr, 0);
  }

  private isFreshRcRhsExpr(expr: AstNode, depth: i32): bool {
    if (depth > 8) return false;
    if (expr.kind == NodeKind.NewExpr) return expr.op == ALLOC_TIER_RC;
    let exprFirst = expr.firstChild;
    if (expr.kind == NodeKind.Block && exprFirst != null && exprFirst.kind == NodeKind.Let) {
      return exprFirst.nameView().startsWith(String.fromCString("__rc_t" as usize));
    }
    if (expr.kind == NodeKind.Call && expr.left != null) {
      let cal = expr.left;
      if (cal.kind == NodeKind.Ident) {
        let fi = this.findFnIdxView(cal.nameView());
        if (fi >= 0) {
          let cf = this.getFn(fi);
          if (cf.retAllocatesFresh != 0 && cf.retFreshSite != null && cf.retFreshSite.finalTier == ALLOC_TIER_RC) {
            return true;
          }
        }
        let stripped = this.stripModuleManglePrefix(cal.nameView());
        if (
          stripped.startsWith(String.fromCString("Weak__" as usize)) &&
          stripped.endsWith(String.fromCString("_upgrade" as usize))
        ) {
          return true;
        }
      } else if (cal.kind == NodeKind.Member && nodeNameEq(cal, "upgrade" as u8*, 7)) {
        return true;
      }
    }
    return false;
  }

  private makeRcCallGuard(fnPtr: usize, fnLen: i32, varName: String, line: i32, col: i32): AstNode {
    let call = makeCall(makeIdent(fnPtr, fnLen, line, col), line, col);
    let castArg = newNode(NodeKind.Cast, line, col);
    castArg.left = makeIdentView(varName, line, col);
    castArg.typeNode = makeType("usize" as usize, 5, line, col);
    appendChild(call, castArg);
    let cs = newNode(NodeKind.ExprStmt, line, col);
    cs.left = call;
    let thenBlk = makeBlock(line, col);
    appendChild(thenBlk, cs);

    let chkCast = newNode(NodeKind.Cast, line, col);
    chkCast.left = makeIdentView(varName, line, col);
    chkCast.typeNode = makeType("usize" as usize, 5, line, col);
    let nonNull = newNode(NodeKind.Binary, line, col);
    nonNull.op = TK_NEQ;
    nonNull.left = chkCast;
    nonNull.right = makeInt(0, line, col);

    let guardIf = newNode(NodeKind.If, line, col);
    guardIf.left = nonNull;
    guardIf.right = thenBlk;
    return guardIf;
  }

  private cloneSimpleLhs(lhs: AstNode, hoistedObjName: String, line: i32, col: i32): AstNode {
    if (lhs.kind == NodeKind.Ident) {
      return makeIdentView(lhs.nameView(), line, col);
    }
    let m = newNode(NodeKind.Member, line, col);
    m.namePtr = lhs.namePtr;
    m.nameLen = lhs.nameLen;
    if (hoistedObjName.len > 0) {
      m.left = makeIdentView(hoistedObjName, line, col);
    } else if (lhs.left != null && lhs.left.kind == NodeKind.Ident) {
      m.left = makeIdentView(lhs.left.nameView(), line, col);
    }
    return m;
  }

  private buildRcWriteBarrierBlock(lhs: AstNode, rhs: AstNode, useLocal: bool, line: i32, col: i32): AstNode {
    let blk = makeBlock(line, col);
    let hoistedObj = String.new(0, 0);
    if (lhs.kind == NodeKind.Member && lhs.left != null && lhs.left.kind != NodeKind.Ident) {
      hoistedObj = this.freshRcBarrierName("__rc_obj" as u8*);
      appendChild(blk, makeLetView(hoistedObj, lhs.left, line, col));
    }

    let relFnPtr: usize = ("rcReleaseLocal" as usize) if (useLocal && this.hasRcLocalRuntime != 0) else ("rcRelease" as usize);
    let relFnLen: i32 = 14 if (useLocal && this.hasRcLocalRuntime != 0) else 9;
    let retFnPtr: usize = ("rcRetainLocal" as usize) if (useLocal && this.hasRcRetainLocal != 0) else ("rcRetain" as usize);
    let retFnLen: i32 = 13 if (useLocal && this.hasRcRetainLocal != 0) else 8;

    let oldName = this.freshRcBarrierName("__rc_old" as u8*);
    if (rhs.kind == NodeKind.Null) {
      appendChild(blk, makeLetView(oldName, this.cloneSimpleLhs(lhs, hoistedObj, line, col), line, col));
      let assign = newNode(NodeKind.Assign, line, col);
      assign.op = TK_EQ;
      assign.left = this.cloneSimpleLhs(lhs, hoistedObj, line, col);
      assign.right = newNode(NodeKind.Null, line, col);
      let asStmt = newNode(NodeKind.ExprStmt, line, col);
      asStmt.left = assign;
      appendChild(blk, asStmt);
      appendChild(blk, this.makeRcCallGuard(relFnPtr, relFnLen, oldName, line, col));
      return blk;
    }

    let newName = this.freshRcBarrierName("__rc_new" as u8*);
    appendChild(blk, makeLetView(newName, rhs, line, col));
    if (!this.isFreshRcRhsExpr(rhs, 0)) {
      appendChild(blk, this.makeRcCallGuard(retFnPtr, retFnLen, newName, line, col));
    }
    appendChild(blk, makeLetView(oldName, this.cloneSimpleLhs(lhs, hoistedObj, line, col), line, col));
    let assign = newNode(NodeKind.Assign, line, col);
    assign.op = TK_EQ;
    assign.left = this.cloneSimpleLhs(lhs, hoistedObj, line, col);
    assign.right = makeIdentView(newName, line, col);
    let asStmt = newNode(NodeKind.ExprStmt, line, col);
    asStmt.left = assign;
    appendChild(blk, asStmt);
    appendChild(blk, this.makeRcCallGuard(relFnPtr, relFnLen, oldName, line, col));
    return blk;
  }

  private isHeapFactoryCallee(name: String): bool {
    let stripped = this.stripModuleManglePrefix(name);
    if (stripped.endsWith(String.fromCString("_withHeap" as usize))) return true;
    if (stripped.startsWith(String.fromCString("newHeap" as usize))) return true;
    return false;
  }

  private isHeapFactoryCallNode(call: AstNode): bool {
    let cal = call.left;
    if (cal == null) return false;
    if (cal.kind == NodeKind.Ident && cal.nameLen > 0) {
      return this.isHeapFactoryCallee(cal.nameView());
    }
    if (cal.kind == NodeKind.Member && cal.nameLen > 0) {
      return nodeNameEq(cal, "withHeap" as u8*, 8);
    }
    return false;
  }

  private isHeapOwnedCallNode(call: AstNode): bool {
    if (this.isHeapFactoryCallNode(call)) return true;
    let cal = call.left;
    if (cal != null && cal.kind == NodeKind.Ident && cal.nameLen > 0) {
      let fi = this.findFnIdxView(cal.nameView());
      if (fi >= 0 && this.getFn(fi).retHeapOwned == 1) return true;
    }
    return false;
  }

  private findUniqueLetInStmt(stmt: AstNode?, namePtr: usize, nameLen: i32, depth: i32): AstNode? {
    if (stmt == null || depth > 128) return null;
    let k = stmt.kind;
    if (k == NodeKind.Let) {
      if (stmt.nameLen == nameLen && bytesSliceEqual(stmt.namePtr, stmt.nameLen, namePtr, nameLen)) {
        return stmt;
      }
      return null;
    }
    let found: AstNode? = null;
    if (k == NodeKind.Block) {
      let cur = stmt.firstChild;
      while (cur != null) {
        let sub = this.findUniqueLetInStmt(cur, namePtr, nameLen, depth + 1);
        if (sub != null) {
          if (found != null) return null;
          found = sub;
        }
        cur = cur.next;
      }
      return found;
    }
    if (k == NodeKind.If) {
      let a = this.findUniqueLetInStmt(stmt.right, namePtr, nameLen, depth + 1);
      let b = this.findUniqueLetInStmt(stmt.extra, namePtr, nameLen, depth + 1);
      if (a != null && b != null) return null;
      return a if a != null else b;
    }
    if (k == NodeKind.While) {
      return this.findUniqueLetInStmt(stmt.right, namePtr, nameLen, depth + 1);
    }
    if (k == NodeKind.For) {
      let a = this.findUniqueLetInStmt(stmt.extra, namePtr, nameLen, depth + 1);
      let b = this.findUniqueLetInStmt(stmt.firstChild, namePtr, nameLen, depth + 1);
      if (a != null && b != null) return null;
      return a if a != null else b;
    }
    if (k == NodeKind.Defer) {
      return this.findUniqueLetInStmt(stmt.left, namePtr, nameLen, depth + 1);
    }
    if (k == NodeKind.Try) {
      let a = this.findUniqueLetInStmt(stmt.left, namePtr, nameLen, depth + 1);
      let b = this.findUniqueLetInStmt(stmt.right, namePtr, nameLen, depth + 1);
      if (a != null && b != null) return null;
      return a if a != null else b;
    }
    return null;
  }

  private countLetsNamedInStmt(stmt: AstNode?, namePtr: usize, nameLen: i32, depth: i32): i32 {
    if (stmt == null || depth > 128) return 0;
    let k = stmt.kind;
    if (k == NodeKind.Let) {
      if (stmt.nameLen == nameLen && bytesSliceEqual(stmt.namePtr, stmt.nameLen, namePtr, nameLen)) return 1;
      return 0;
    }
    if (k == NodeKind.Block) {
      let n = 0;
      let cur = stmt.firstChild;
      while (cur != null) {
        n += this.countLetsNamedInStmt(cur, namePtr, nameLen, depth + 1);
        cur = cur.next;
      }
      return n;
    }
    if (k == NodeKind.If) {
      return (
        this.countLetsNamedInStmt(stmt.right, namePtr, nameLen, depth + 1) +
        this.countLetsNamedInStmt(stmt.extra, namePtr, nameLen, depth + 1)
      );
    }
    if (k == NodeKind.While) return this.countLetsNamedInStmt(stmt.right, namePtr, nameLen, depth + 1);
    if (k == NodeKind.For) {
      return (
        this.countLetsNamedInStmt(stmt.extra, namePtr, nameLen, depth + 1) +
        this.countLetsNamedInStmt(stmt.firstChild, namePtr, nameLen, depth + 1)
      );
    }
    if (k == NodeKind.Defer) return this.countLetsNamedInStmt(stmt.left, namePtr, nameLen, depth + 1);
    if (k == NodeKind.Try) {
      return (
        this.countLetsNamedInStmt(stmt.left, namePtr, nameLen, depth + 1) +
        this.countLetsNamedInStmt(stmt.right, namePtr, nameLen, depth + 1)
      );
    }
    return 0;
  }

  private stmtReassignsVar(stmt: AstNode?, namePtr: usize, nameLen: i32, depth: i32): bool {
    if (stmt == null || depth > 128) return false;
    let k = stmt.kind;
    if (k == NodeKind.Assign) {
      let lhs = stmt.left;
      if (lhs != null && lhs.kind == NodeKind.Ident && lhs.nameLen == nameLen && bytesSliceEqual(lhs.namePtr, lhs.nameLen, namePtr, nameLen)) {
        return true;
      }
      return false;
    }
    if (k == NodeKind.ExprStmt) return this.stmtReassignsVar(stmt.left, namePtr, nameLen, depth + 1);
    if (k == NodeKind.Block) {
      let cur = stmt.firstChild;
      while (cur != null) {
        if (this.stmtReassignsVar(cur, namePtr, nameLen, depth + 1)) return true;
        cur = cur.next;
      }
      return false;
    }
    if (k == NodeKind.If) {
      return (
        this.stmtReassignsVar(stmt.right, namePtr, nameLen, depth + 1) ||
        this.stmtReassignsVar(stmt.extra, namePtr, nameLen, depth + 1)
      );
    }
    if (k == NodeKind.While) return this.stmtReassignsVar(stmt.right, namePtr, nameLen, depth + 1);
    if (k == NodeKind.For) {
      return (
        this.stmtReassignsVar(stmt.right, namePtr, nameLen, depth + 1) ||
        this.stmtReassignsVar(stmt.firstChild, namePtr, nameLen, depth + 1)
      );
    }
    if (k == NodeKind.Defer) return this.stmtReassignsVar(stmt.left, namePtr, nameLen, depth + 1);
    if (k == NodeKind.Try) {
      return (
        this.stmtReassignsVar(stmt.left, namePtr, nameLen, depth + 1) ||
        this.stmtReassignsVar(stmt.right, namePtr, nameLen, depth + 1)
      );
    }
    return false;
  }

  private isHeapOwnedReturnExpr(fnS: FnSummary, expr: AstNode?, depth: i32): bool {
    if (expr == null || depth > 8) return false;
    let cur: AstNode = expr;
    while (cur.kind == NodeKind.Cast) {
      let inner = cur.left;
      if (inner == null) return false;
      cur = inner;
    }
    if (cur.kind == NodeKind.Null) return true;
    if (cur.kind == NodeKind.Call) return this.isHeapOwnedCallNode(cur);
    if (cur.kind == NodeKind.Ident && cur.nameLen > 0) {
      let body = fnS.node.right;
      if (body == null) return false;
      if (this.countLetsNamedInStmt(body, cur.namePtr, cur.nameLen, 0) != 1) return false;
      let ln = this.findUniqueLetInStmt(body, cur.namePtr, cur.nameLen, 0);
      if (ln == null || ln.right == null) return false;
      if (ln.isLetRcOwned() || ln.isLetEscapes()) return false;
      if (this.stmtReassignsVar(body, cur.namePtr, cur.nameLen, 0)) return false;
      return this.isHeapOwnedReturnExpr(fnS, ln.right, depth + 1);
    }
    return false;
  }

  // Returns: 0 = no return seen in subtree, 1 = all returns heap-owned, -1 = non-heap return found
  private checkReturnsHeapOwned(fnS: FnSummary, stmt: AstNode?, depth: i32): i32 {
    if (stmt == null || depth > 128) return 0;
    let k = stmt.kind;
    if (k == NodeKind.Return) {
      if (stmt.left == null) return -1;
      if (this.isHeapOwnedReturnExpr(fnS, stmt.left, 0)) return 1;
      return -1;
    }
    let saw = 0;
    if (k == NodeKind.Block) {
      let cur = stmt.firstChild;
      while (cur != null) {
        let r = this.checkReturnsHeapOwned(fnS, cur, depth + 1);
        if (r < 0) return -1;
        if (r > 0) saw = 1;
        cur = cur.next;
      }
      return saw;
    }
    if (k == NodeKind.If) {
      let r1 = this.checkReturnsHeapOwned(fnS, stmt.right, depth + 1);
      if (r1 < 0) return -1;
      let r2 = this.checkReturnsHeapOwned(fnS, stmt.extra, depth + 1);
      if (r2 < 0) return -1;
      return 1 if (r1 > 0 || r2 > 0) else 0;
    }
    if (k == NodeKind.While) return this.checkReturnsHeapOwned(fnS, stmt.right, depth + 1);
    if (k == NodeKind.For) return this.checkReturnsHeapOwned(fnS, stmt.firstChild, depth + 1);
    if (k == NodeKind.Defer) return this.checkReturnsHeapOwned(fnS, stmt.left, depth + 1);
    if (k == NodeKind.Try) {
      let r1 = this.checkReturnsHeapOwned(fnS, stmt.left, depth + 1);
      if (r1 < 0) return -1;
      let r2 = this.checkReturnsHeapOwned(fnS, stmt.right, depth + 1);
      if (r2 < 0) return -1;
      return 1 if (r1 > 0 || r2 > 0) else 0;
    }
    return 0;
  }

  private propagateRetHeapOwned(): void {
    let fi = 0;
    while (fi < this.fnCount) {
      let f = this.getFn(fi);
      if (f.isExtern == 0 && f.isAllocatorInternal == 0 && this.isHeapFactoryCallee(String.new(f.namePtr, f.nameLen as isize))) {
        f.retHeapOwned = 1;
      }
      fi += 1;
    }
    let changed = true;
    let iter = 0;
    while (changed && iter < 8) {
      changed = false;
      iter += 1;
      fi = 0;
      while (fi < this.fnCount) {
        let f = this.getFn(fi);
        if (
          f.retHeapOwned == 0 &&
          f.isExtern == 0 &&
          f.isAllocatorInternal == 0 &&
          f.node.right != null &&
          !this.isPureScalarOrVoidTypeName(f.retTypeNamePtr, f.retTypeNameLen)
        ) {
          if (this.checkReturnsHeapOwned(f, f.node.right, 0) == 1) {
            f.retHeapOwned = 1;
            changed = true;
          }
        }
        fi += 1;
      }
    }
  }

  private lowerRcWriteBarriers(fnS: FnSummary, stmt: AstNode?, depth: i32): AstNode? {
    if (stmt == null || depth > 128) return stmt;
    let n = stmt;
    let k = n.kind;

    if (k == NodeKind.Let) {
      let init = n.right;
      if (
        init != null &&
        n.nameLen > 0 &&
        !n.nameView().startsWith(String.fromCString("__" as usize)) &&
        !n.isLetRcOwned() &&
        !this.isNonConcreteWrapperLetType(n) &&
        init.kind == NodeKind.Call &&
        !this.isHeapOwnedCallNode(init) &&
        this.isFreshRcRhsExpr(init, 0)
      ) {
        n.op = n.op | LET_FLAG_RC_OWNED;
      }
      return n;
    }

    if (k == NodeKind.ExprStmt && this.hasRcRetain != 0 && this.hasRcRelease != 0) {
      let ex = n.left;
      // Rung 4 borrow-call RC elision tracking: when callee `paramEscapes` bit is 0
      // and argument type has `isCyclic == 0`, no retain/release is emitted around the call.
      if (ex != null && ex.kind == NodeKind.Call && ex.left != null && ex.left.kind == NodeKind.Ident) {
        let calFi = this.findFnIdxView(ex.left.nameView());
        if (calFi >= 0) {
          let calFn = this.getFn(calFi);
          let arg = ex.firstChild;
          let ai = 0;
          while (arg != null && ai < MAX_TRACKED_PARAMS) {
            if ((calFn.paramEscapes & ((1 as u32) << (ai as u32))) == (0 as u32)) {
              let aTy = inferExprTypeNodeRef(this.prog, fnS.node, arg, 0);
              if (aTy != null && aTy.kind == NodeKind.TypeNamed && aTy.nameLen > 0) {
                let aSe = this.findStructEntry(aTy.namePtr, aTy.nameLen);
                if (aSe != null && aSe.isCyclic == 0 && aSe.hasRcSites != 0) {
                  this.elidedBorrowRcCount += 1;
                }
              }
            }
            arg = arg.next;
            ai += 1;
          }
        }
      }
      if (ex != null && ex.kind == NodeKind.Assign && ex.op == TK_EQ && ex.left != null && ex.right != null) {
        let lhs = ex.left;
        let rhs = ex.right;
        if (!this.isKnownNonRcLocalExpr(fnS, rhs)) {
          let isRcTarget = false;
          let useLocalRc = false;
          if (lhs.kind == NodeKind.Ident) {
            let ge = this.findGlobalEntry(lhs.namePtr, lhs.nameLen);
            if (ge != null && this.isRcManagedTypeName(ge.typeNamePtr, ge.typeNameLen)) {
              isRcTarget = true;
            }
          } else if (lhs.kind == NodeKind.Member && lhs.left != null) {
            let objTy = inferExprTypeNodeRef(this.prog, fnS.node, lhs.left, 0);
            if (objTy != null && objTy.kind == NodeKind.TypeNamed && nodeNameEq(objTy, "opt" as u8*, 3) && objTy.firstChild != null) {
              objTy = objTy.firstChild;
            }
            if (objTy != null && objTy.kind == NodeKind.TypeNamed && objTy.nameLen > 0) {
              let objSe = this.findStructEntry(objTy.namePtr, objTy.nameLen);
              if (objSe != null) {
                let fTy = this.findFieldTypeNode(objSe, lhs.namePtr, lhs.nameLen);
                if (fTy != null && fTy.kind == NodeKind.TypeNamed && this.isRcManagedTypeName(fTy.namePtr, fTy.nameLen)) {
                  isRcTarget = true;
                  let fSe = this.findStructEntry(fTy.namePtr, fTy.nameLen);
                  if (
                    this.hasRcLocalRuntime != 0 &&
                    fSe != null &&
                    fSe.isCyclic == 0 &&
                    !isTypeReachableFromWorker(fSe.namePtr, fSe.nameLen)
                  ) {
                    useLocalRc = true;
                  }
                }
              }
            }
          }
          if (isRcTarget) {
            let blk = this.buildRcWriteBarrierBlock(lhs, rhs, useLocalRc, n.line, n.col);
            blk.next = n.next;
            return blk;
          }
        }
      }
      return n;
    }

    if (k == NodeKind.Block) {
      let prev: AstNode? = null;
      let cur = n.firstChild;
      while (cur != null) {
        let cn = cur;
        let nxt = cn.next;
        let repl = this.lowerRcWriteBarriers(fnS, cn, depth + 1);
        if (repl != null && repl != cn) {
          repl.next = nxt;
          if (prev == null) n.firstChild = repl;
          else prev.next = repl;
          prev = repl;
        } else {
          prev = cn;
        }
        cur = nxt;
      }
    } else if (k == NodeKind.If) {
      if (n.right != null) n.right = this.lowerRcWriteBarriers(fnS, n.right, depth + 1);
      if (n.extra != null) n.extra = this.lowerRcWriteBarriers(fnS, n.extra, depth + 1);
    } else if (k == NodeKind.While) {
      if (n.right != null) n.right = this.lowerRcWriteBarriers(fnS, n.right, depth + 1);
    } else if (k == NodeKind.For) {
      if (n.firstChild != null) n.firstChild = this.lowerRcWriteBarriers(fnS, n.firstChild, depth + 1);
    } else if (k == NodeKind.Defer) {
      if (n.left != null) n.left = this.lowerRcWriteBarriers(fnS, n.left, depth + 1);
    } else if (k == NodeKind.Try) {
      if (n.left != null) n.left = this.lowerRcWriteBarriers(fnS, n.left, depth + 1);
      if (n.right != null) n.right = this.lowerRcWriteBarriers(fnS, n.right, depth + 1);
    }
    return n;
  }

  private suppressRawDtorForRcCalls(fnS: FnSummary, stmt: AstNode?, depth: i32): void {
    if (stmt == null || depth > 128) return;
    let n = stmt;
    let k = n.kind;
    if (k == NodeKind.Let) {
      let init = n.right;
      if (
        init != null &&
        n.nameLen > 0 &&
        !n.nameView().startsWith(String.fromCString("__" as usize)) &&
        !n.isLetOwned() && !n.isLetEscapes()
      ) {
        let baseInit: AstNode = init;
        while (baseInit.kind == NodeKind.Cast) {
          let inner = baseInit.left;
          if (inner == null) break;
          baseInit = inner;
        }
        if (baseInit.kind == NodeKind.Call) {
          if (this.hasHeapRuntime != 0 && this.isHeapOwnedCallNode(baseInit)) {
            if (!this.isNonConcreteWrapperLetType(n)) {
              n.op = n.op | LET_FLAG_HEAP_OWNED;
            }
            return;
          }
          let ty = n.typeNode;
          if (ty == null) ty = inferExprTypeNodeRef(this.prog, fnS.node, init, 0);
          if (ty != null && ty.kind == NodeKind.TypeNamed && nodeNameEq(ty, "opt" as u8*, 3) && ty.firstChild != null) {
            ty = ty.firstChild;
          }
          if (ty != null && ty.kind == NodeKind.TypeNamed && ty.nameLen > 0 && this.isRcManagedTypeName(ty.namePtr, ty.nameLen)) {
            n.op = n.op | LET_FLAG_ESCAPES;
          }
        }
      }
      return;
    }
    if (k == NodeKind.Block) {
      let cur = n.firstChild;
      while (cur != null) {
        this.suppressRawDtorForRcCalls(fnS, cur, depth + 1);
        cur = cur.next;
      }
    } else if (k == NodeKind.If) {
      if (n.right != null) this.suppressRawDtorForRcCalls(fnS, n.right, depth + 1);
      if (n.extra != null) this.suppressRawDtorForRcCalls(fnS, n.extra, depth + 1);
    } else if (k == NodeKind.While) {
      if (n.right != null) this.suppressRawDtorForRcCalls(fnS, n.right, depth + 1);
    } else if (k == NodeKind.For) {
      if (n.firstChild != null) this.suppressRawDtorForRcCalls(fnS, n.firstChild, depth + 1);
    } else if (k == NodeKind.Defer) {
      if (n.left != null) this.suppressRawDtorForRcCalls(fnS, n.left, depth + 1);
    } else if (k == NodeKind.Try) {
      if (n.left != null) this.suppressRawDtorForRcCalls(fnS, n.left, depth + 1);
      if (n.right != null) this.suppressRawDtorForRcCalls(fnS, n.right, depth + 1);
    }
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
      let fnNeedsRegion = 1 if (fnS.hasRegionAnn != 0 && this.hasRegionRuntime != 0) else 0;

      let s = fnS.sitesHead;
      while (s != null) {
        let tier = s.finalTier;
        let n = s.node;
        if (
          s.escapesPersistent != 0 &&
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
              // If both pool 0 and pool 1 are manually managed in this function, stay on stack header + Arena backing.
              if (fnS.hasManualScratch != 0 && fnS.hasManualPool1 != 0) {
                n.op = ALLOC_TIER_STACK;
              } else {
                let poolId = 1 if fnS.hasManualScratch != 0 else 0;
                n.op = ALLOC_TIER_STACK_BUF_B if poolId == 1 else ALLOC_TIER_STACK_BUF_A;
                let sLoop = s.loopNode;
                if (sLoop != null && s.escapesLoopOuter == 0 && !this.loopHasOuterEscape(fnS, sLoop, s.loopDepth, poolId)) {
                  if (!this.hasLoopPoolMark(loopMarks, sLoop, poolId)) {
                    let lb = this.ensureLoopBodyBlock(sLoop);
                    if (lb != null) this.insertScratchScopeInBlock(lb, poolId);
                    loopMarks = LoopPoolMark { loopNode: sLoop, poolId: poolId, next: loopMarks };
                  }
                } else {
                  if (poolId == 0) fnNeedsPool0 = 1;
                  else fnNeedsPool1 = 1;
                }
              }
            } else {
              n.op = ALLOC_TIER_STACK;
            }
          } else if (tier == ALLOC_TIER_SCRATCH) {
            if (fnS.hasManualScratch != 0 && fnS.hasManualPool1 != 0) {
              n.op = ALLOC_TIER_ARENA;
            } else {
              // Use pool 1 if function uses manual scratch (pool 0) to avoid resetting user's scratch marks!
              let poolId = 1 if fnS.hasManualScratch != 0 else 0;
              n.op = ALLOC_TIER_SCRATCH_B if poolId == 1 else ALLOC_TIER_SCRATCH;
              let sLoop = s.loopNode;
              if (sLoop != null && s.escapesLoopOuter == 0 && !this.loopHasOuterEscape(fnS, sLoop, s.loopDepth, poolId)) {
                if (!this.hasLoopPoolMark(loopMarks, sLoop, poolId)) {
                  let lb = this.ensureLoopBodyBlock(sLoop);
                  if (lb != null) this.insertScratchScopeInBlock(lb, poolId);
                  loopMarks = LoopPoolMark { loopNode: sLoop, poolId: poolId, next: loopMarks };
                }
              } else {
                if (poolId == 0) fnNeedsPool0 = 1;
                else fnNeedsPool1 = 1;
              }
            }
          } else if (tier == ALLOC_TIER_REGION) {
            n.op = ALLOC_TIER_REGION;
            let sLoop = s.loopNode;
            if (
              this.hasRegionRuntime != 0 &&
              sLoop != null &&
              s.escapesLoopOuter == 0 &&
              s.escapeTargetLoopDepth >= s.loopDepth &&
              !this.loopHasRegionOuterEscape(fnS, sLoop, s.loopDepth)
            ) {
              if (!this.hasLoopPoolMark(loopMarks, sLoop, 2)) {
                let lb = this.ensureLoopBodyBlock(sLoop);
                if (lb != null) this.insertRegionScopeInBlock(lb);
                loopMarks = LoopPoolMark { loopNode: sLoop, poolId: 2, next: loopMarks };
              }
            } else {
              fnNeedsRegion = 1;
            }
          } else if (tier == ALLOC_TIER_HEAP) {
            n.op = ALLOC_TIER_HEAP;
            // Tag owning Let for RAII Heap_deallocate (including reassigned locals, freed before overwrite in raii.ms)
            let ln = s.letNode;
            if (ln != null && s.escapesPersistent == 0 && !this.isNonConcreteWrapperLetType(ln)) {
              ln.op = ln.op | LET_FLAG_HEAP_OWNED;
            }
          } else if (tier == ALLOC_TIER_RC) {
            n.op = ALLOC_TIER_RC;
            let ln = s.letNode;
            let isCoalesceInit = false;
            if (ln != null) {
              let lnr = ln.right;
              while (lnr != null && lnr.kind == NodeKind.Cast) lnr = lnr.left;
              if (lnr != null && lnr.kind == NodeKind.Coalesce) isCoalesceInit = true;
            }
            if (
              ln != null &&
              !isCoalesceInit &&
              s.escapesNonRcField == 0 &&
              (s.escapesPersistent == 0 || fnS.hasManualRc == 0) &&
              !this.isNonConcreteWrapperLetType(ln)
            ) {
              ln.op = ln.op | LET_FLAG_RC_OWNED;
              if (s.isLocalRc != 0 && this.hasRcLocalRuntime != 0) {
                ln.op = ln.op | LET_FLAG_RC_LOCAL;
              }
            }
            if (this.hasRcSetRawDtor != 0 && newTy != null && this.isClassWithDtor(newTy)) {
              this.attachRcDtorToSite(s, newTy);
            }
            if (getRcCycleCollect() && s.isLocalRc == 0 && this.hasRcSetCycleTracer != 0 && this.hasRcCycleVisitChild != 0 && newTy != null && this.isCyclicClass(newTy)) {
              this.attachRcCycleTracerToSite(s, newTy);
            }
          }
          if (this.hasRcRuntime != 0) {
            this.maybeAutoEnableContainerRc(s);
          }
        } else if (s.kind == SITE_ALLOC_CALL) {
          if (tier == ALLOC_TIER_STACK) {
            n.left = makeIdent("__stackAlloc" as usize, 12, n.line, n.col);
          } else if (tier == ALLOC_TIER_SCRATCH && !(fnS.hasManualScratch != 0 && fnS.hasManualPool1 != 0)) {
            let poolId = 1 if fnS.hasManualScratch != 0 else 0;
            let origCallee = n.left;
            let useUninit = origCallee != null && origCallee.kind == NodeKind.Ident && nodeNameEq(origCallee, "allocUninit" as u8*, 11);
            let fnNm = "scratchAllocPoolUninit" as u8* if useUninit else "scratchAllocPool" as u8*;
            let fnLen = 22 if useUninit else 16;
            n.left = makeIdent(fnNm as usize, fnLen, n.line, n.col);
            let poolArg = makeInt(poolId, n.line, n.col);
            poolArg.next = n.firstChild;
            n.firstChild = poolArg;

            let sLoop = s.loopNode;
            if (sLoop != null && s.escapesLoopOuter == 0 && !this.loopHasOuterEscape(fnS, sLoop, s.loopDepth, poolId)) {
              if (!this.hasLoopPoolMark(loopMarks, sLoop, poolId)) {
                let lb = this.ensureLoopBodyBlock(sLoop);
                if (lb != null) this.insertScratchScopeInBlock(lb, poolId);
                loopMarks = LoopPoolMark { loopNode: sLoop, poolId: poolId, next: loopMarks };
              }
            } else {
              if (poolId == 0) fnNeedsPool0 = 1;
              else fnNeedsPool1 = 1;
            }
          } else if (tier == ALLOC_TIER_REGION) {
            let origCallee = n.left;
            let useUninit = origCallee != null && origCallee.kind == NodeKind.Ident && nodeNameEq(origCallee, "allocUninit" as u8*, 11);
            let fnNm = "regionAllocUninit" as u8* if (useUninit && this.hasRegionAllocUninit != 0) else "regionAlloc" as u8*;
            let fnLen = 17 if (useUninit && this.hasRegionAllocUninit != 0) else 11;
            n.left = makeIdent(fnNm as usize, fnLen, n.line, n.col);
            let sLoop = s.loopNode;
            if (
              this.hasRegionRuntime != 0 &&
              sLoop != null &&
              s.escapesLoopOuter == 0 &&
              s.escapeTargetLoopDepth >= s.loopDepth &&
              !this.loopHasRegionOuterEscape(fnS, sLoop, s.loopDepth)
            ) {
              if (!this.hasLoopPoolMark(loopMarks, sLoop, 2)) {
                let lb = this.ensureLoopBodyBlock(sLoop);
                if (lb != null) this.insertRegionScopeInBlock(lb);
                loopMarks = LoopPoolMark { loopNode: sLoop, poolId: 2, next: loopMarks };
              }
            } else {
              fnNeedsRegion = 1;
            }
          } else if (tier == ALLOC_TIER_HEAP) {
            n.left = makeIdent("Heap_allocate" as usize, 13, n.line, n.col);
            let ln = s.letNode;
            if (ln != null && s.escapesPersistent == 0) {
              ln.op = ln.op | LET_FLAG_HEAP_OWNED;
            }
          } else if (tier == ALLOC_TIER_RC) {
            if (s.isLocalRc != 0 && this.hasRcLocalRuntime != 0) {
              n.left = makeIdent("rcAllocLocal" as usize, 12, n.line, n.col);
            } else {
              n.left = makeIdent("rcAlloc" as usize, 7, n.line, n.col);
            }
            let ln = s.letNode;
            let isCoalesceInit = false;
            if (ln != null) {
              let lnr = ln.right;
              while (lnr != null && lnr.kind == NodeKind.Cast) lnr = lnr.left;
              if (lnr != null && lnr.kind == NodeKind.Coalesce) isCoalesceInit = true;
            }
            if (ln != null && !isCoalesceInit && (s.escapesPersistent == 0 || fnS.hasManualRc == 0)) {
              ln.op = ln.op | LET_FLAG_RC_OWNED;
              if (s.isLocalRc != 0 && this.hasRcLocalRuntime != 0) {
                ln.op = ln.op | LET_FLAG_RC_LOCAL;
              }
            }
          }
        } else if (s.kind == SITE_FRESH_CALL && tier == ALLOC_TIER_SCRATCH_B && s.targetFnIdx >= 0) {
          let calleeSummary = this.getFn(s.targetFnIdx);
          // Avoid specializing self-calls inside origFn or if this function itself is being cloned as a scratch-pool-1 callee
          if (s.targetFnIdx != fnS.idx && fnS.scratchCloneIdx < 0 && fnS.poolCloneIdx < 0 && fnS.hasManualPool1 == 0) {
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
              let sLoop = s.loopNode;
              if (sLoop != null && s.escapesLoopOuter == 0 && !this.loopHasOuterEscape(fnS, sLoop, s.loopDepth, 1)) {
                if (!this.hasLoopPoolMark(loopMarks, sLoop, 1)) {
                  let lb = this.ensureLoopBodyBlock(sLoop);
                  if (lb != null) this.insertScratchScopeInBlock(lb, 1);
                  loopMarks = LoopPoolMark { loopNode: sLoop, poolId: 1, next: loopMarks };
                }
              } else {
                fnNeedsPool1 = 1;
              }
            }
          }
        }

        s = s.next;
      }

      if (fnS.node.right != null) {
        if (this.hasRcRuntime != 0 && fnS.hasManualRc == 0) {
          this.lowerRcWriteBarriers(fnS, fnS.node.right, 0);
        }
        if (this.hasRcRuntime != 0 || this.hasHeapRuntime != 0) {
          this.suppressRawDtorForRcCalls(fnS, fnS.node.right, 0);
        }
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
      if (fnNeedsRegion != 0 && this.hasRegionRuntime != 0) {
        let body = fnS.node.right;
        if (body != null && body.kind == NodeKind.Block) {
          this.insertRegionScopeInBlock(body);
          fnS.usesRegion = 1;
        }
      }

      fi += 1;
    }
  }

  public writeEscapeSummaries(outBuf: ByteBuffer): i32 {
    let entryCount = 0;
    let fi = 0;
    while (fi < this.fnCount) {
      let fnS = this.getFn(fi);
      if (fnS.nameLen > 0 && fnS.namePtr != 0 && fnS.isScratchClone == 0) {
        entryCount += 1;
      }
      fi += 1;
    }
    outBuf.writeString("MSESC1\n" as u8*);
    outBuf.writeU32(entryCount);
    fi = 0;
    while (fi < this.fnCount) {
      let fnS = this.getFn(fi);
      if (fnS.nameLen > 0 && fnS.namePtr != 0 && fnS.isScratchClone == 0) {
        outBuf.writeU32(fnS.nameLen);
        unsafe {
          outBuf.writeBytes(fnS.namePtr as u8*, fnS.nameLen as isize);
        }
        outBuf.writeU32(computeFnSigHash(fnS) as i32);
        outBuf.writeU32(fnS.paramEscapes as i32);
        outBuf.writeU32(fnS.retAliasesParam as i32);
        outBuf.writeU32(1 if fnS.retAllocatesFresh != 0 else 0);
      }
      fi += 1;
    }
    return entryCount;
  }

  public getRung56SpillCount(): i32 {
    return this.rung56SpillCount;
  }

  public getHasCyclicRcSites(): bool {
    return this.hasCyclicRcSites != 0;
  }

  public getHasSharedMutableCyclicIslands(): bool {
    return this.hasSharedMutableCyclicIslands != 0;
  }

  public getElidedBorrowRcCount(): i32 {
    return this.elidedBorrowRcCount;
  }

  public run(): void {
    monoIdxBuild(this.prog);
    beginElabDeclIndex(this.prog);
    beginClosesFnCache(this.prog);
    this.indexProgram();
    this.runFixedPoint();
    this.checkScopedEscapes();
    // Run Tarjan SCC over the mutable-field points-to graph BEFORE `classifyAndVerify()`
    // so `StructSizeEntry.isCyclic` is accurate for Rung 4 local RC and Rung 5/6 selection.
    if (this.hasRcRuntime != 0 || isRcFallbackActive() || getWarnRcCycle() || getRcCycleCollect()) {
      this.checkRcCycles();
    }
    this.classifyAndVerify();
    gLastAllocPass = this;
    let selectedBackend = selectRung5Or6Backend(this.prog);
    let isGcSelected = selectedBackend == RUNG56_GC || selectedBackend == RUNG56_WASMGC;
    if (this.hasHeapRuntime != 0) {
      this.propagateRetHeapOwned();
    }
    if (this.hasRcRuntime != 0 && !isGcSelected) {
      // Mark RC-managed classes and synthesize field destructors BEFORE lowering emits `rcSetRawDtor`.
      this.markRcManagedClasses();
      endClosesFnCache();
      endElabDeclIndex();
      monoIdxClear();
      synthesizeFieldDestructorsOnly(this.prog);
      monoIdxBuild(this.prog);
      beginElabDeclIndex(this.prog);
      beginClosesFnCache(this.prog);
      this.refreshDestructors();
    }
    this.applyLowering();
    endClosesFnCache();
    endElabDeclIndex();
    monoIdxClear();
  }
}

class CachedEscapeSummary {
  namePtr: usize;
  nameLen: i32;
  sigHash: u32;
  paramEscapes: u32;
  retAliasesParam: u32;
  retAllocatesFresh: i32;
  next: CachedEscapeSummary?;

  constructor(
    namePtr: usize,
    nameLen: i32,
    sigHash: u32,
    paramEscapes: u32,
    retAliasesParam: u32,
    retAllocatesFresh: i32
  ) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.sigHash = sigHash;
    this.paramEscapes = paramEscapes;
    this.retAliasesParam = retAliasesParam;
    this.retAllocatesFresh = retAllocatesFresh;
    this.next = null;
  }
}

let gLastAllocPass: AllocAnalysisPass? = null;
let gCachedSummariesHead: CachedEscapeSummary? = null;
let gCachedSummarySlots: usize = 0; // CachedEscapeSummary*[gCachedSummaryCap]
let gCachedSummaryCap: i32 = 0;
let gCachedSummaryCount: i32 = 0;

function fnv1a32Byte(h: u32, b: u32): u32 {
  return (h ^ b) * (16777619 as u32);
}

function fnv1a32MixPtr(h: u32, ptr: usize, len: i32): u32 {
  if (ptr == 0 || len <= 0) return h;
  unsafe {
    let bytes = ptr as u8*;
    let cur = h;
    let i = 0;
    while (i < len) {
      cur = (cur ^ (bytes[i] as u32)) * (16777619 as u32);
      i += 1;
    }
    return cur;
  }
}

function computeFnSigHash(fnS: FnSummary): u32 {
  let h: u32 = 2166136261 as u32;
  let d = fnS.node;
  h = fnv1a32Byte(h, (fnS.paramCount as u32) & (255 as u32));
  h = fnv1a32Byte(h, ((fnS.paramCount as u32) >> (8 as u32)) & (255 as u32));
  let p = d.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param) {
      h = fnv1a32Byte(h, 58 as u32); // ':'
      let pt = p.typeNode;
      if (pt != null && pt.nameLen > 0 && pt.namePtr != 0) {
        h = fnv1a32MixPtr(h, pt.namePtr, pt.nameLen);
      }
      h = fnv1a32Byte(h, 44 as u32); // ','
    }
    p = p.next;
  }
  h = fnv1a32Byte(h, 62 as u32); // '>'
  if (fnS.retTypeNameLen > 0 && fnS.retTypeNamePtr != 0) {
    h = fnv1a32MixPtr(h, fnS.retTypeNamePtr, fnS.retTypeNameLen);
  }
  return h;
}

function readU32LE(data: usize, offset: i32): u32 {
  unsafe {
    let b = data as u8*;
    let b0 = b[offset] as u32;
    let b1 = (b[offset + 1] as u32) << (8 as u32);
    let b2 = (b[offset + 2] as u32) << (16 as u32);
    let b3 = (b[offset + 3] as u32) << (24 as u32);
    return b0 | b1 | b2 | b3;
  }
}

function growCachedEscapeSummaryTable(): void {
  let oldCap = gCachedSummaryCap;
  let newCap = oldCap * 2;
  if (newCap < INIT_ESC_CACHE_CAP) newCap = INIT_ESC_CACHE_CAP;
  let newMask = newCap - 1;
  let newBuf = alloc((newCap * 8) as usize);
  unsafe {
    let newArr = newBuf as usize*;
    let z = 0;
    while (z < newCap) {
      newArr[z] = 0;
      z += 1;
    }
    if (oldCap > 0 && gCachedSummarySlots != 0) {
      let oldArr = gCachedSummarySlots as usize*;
      let i = 0;
      while (i < oldCap) {
        let p = oldArr[i];
        if (p != 0) {
          let e = p as CachedEscapeSummary;
          let slot = ((fnv1a32Alloc(e.namePtr, e.nameLen) ^ e.sigHash) as i32) & newMask;
          while (newArr[slot] != 0) slot = (slot + 1) & newMask;
          newArr[slot] = p;
        }
        i += 1;
      }
    }
  }
  gCachedSummarySlots = newBuf;
  gCachedSummaryCap = newCap;
}

function insertCachedEscapeSummary(entry: CachedEscapeSummary): void {
  if (
    gCachedSummaryCap == 0 ||
    ((gCachedSummaryCount + 1) as i64) * (20 as i64) > (gCachedSummaryCap as i64) * (13 as i64)
  ) {
    growCachedEscapeSummaryTable();
  }
  let mask = gCachedSummaryCap - 1;
  unsafe {
    let arr = gCachedSummarySlots as usize*;
    let slot = ((fnv1a32Alloc(entry.namePtr, entry.nameLen) ^ entry.sigHash) as i32) & mask;
    let probes = 0;
    while (probes < gCachedSummaryCap) {
      let p = arr[slot];
      if (p == 0) {
        arr[slot] = entry as usize;
        gCachedSummaryCount += 1;
        entry.next = gCachedSummariesHead;
        gCachedSummariesHead = entry;
        return;
      }
      let existing = p as CachedEscapeSummary;
      if (
        existing.sigHash == entry.sigHash &&
        existing.nameLen == entry.nameLen &&
        bytesSliceEqual(existing.namePtr, existing.nameLen, entry.namePtr, entry.nameLen)
      ) {
        existing.paramEscapes = entry.paramEscapes;
        existing.retAliasesParam = entry.retAliasesParam;
        existing.retAllocatesFresh = entry.retAllocatesFresh;
        return;
      }
      slot = (slot + 1) & mask;
      probes += 1;
    }
  }
}

// Writes compact binary escape summaries for `.msc-cache` / `@modelscript/query`:
// Header: `"MSESC1\n"` (7 bytes) + entryCount (u32 LE)
// Record: nameLen (u32 LE) + nameBytes + sigHash (u32 LE) + paramEscapes (u32 LE)
//         + retAliasesParam (u32 LE) + retAllocatesFresh (u32 LE)
export function exportEscapeSummaries(outBuf: ByteBuffer): i32 {
  let pass = gLastAllocPass;
  if (pass == null) {
    outBuf.writeString("MSESC1\n" as u8*);
    outBuf.writeU32(0);
    return 0;
  }
  return pass.writeEscapeSummaries(outBuf);
}

// Parses `"MSESC1\n"` escape summary records into the cached summary table keyed by
// (fn name, sig hash). Returns count imported, or -1 on malformed header/version/payload.
export function importEscapeSummaries(data: usize, len: i32): i32 {
  if (data == 0 || len < 11) return -1;
  if (!bytesSliceEqual(data, 7, "MSESC1\n" as usize, 7)) return -1;
  let countU32 = readU32LE(data, 7);
  if (countU32 > (((len - 11) / 21) as u32)) return -1;
  let count = countU32 as i32;

  // Validate full payload before mutating cache state.
  let pos: i32 = 11;
  let i: i32 = 0;
  while (i < count) {
    if (len - pos < 4) return -1;
    let nameLenU = readU32LE(data, pos);
    pos += 4;
    if (nameLenU == (0 as u32) || nameLenU > ((len - pos) as u32)) return -1;
    let nameLen = nameLenU as i32;
    pos += nameLen;
    if (len - pos < 16) return -1;
    let freshFlag = readU32LE(data, pos + 12);
    if (freshFlag > (1 as u32)) return -1;
    pos += 16;
    i += 1;
  }
  if (pos != len) return -1;

  pos = 11;
  i = 0;
  while (i < count) {
    let nameLen = readU32LE(data, pos) as i32;
    pos += 4;
    let nameBuf = alloc(nameLen as usize);
    copyBytes(nameBuf, data + (pos as usize), nameLen as usize);
    pos += nameLen;
    let sigHash = readU32LE(data, pos);
    let paramEscapes = readU32LE(data, pos + 4);
    let retAliasesParam = readU32LE(data, pos + 8);
    let retAllocatesFresh = 1 if readU32LE(data, pos + 12) != (0 as u32) else 0;
    pos += 16;
    let entry = new CachedEscapeSummary(nameBuf, nameLen, sigHash, paramEscapes, retAliasesParam, retAllocatesFresh);
    insertCachedEscapeSummary(entry);
    i += 1;
  }
  return count;
}

function progHasRealtimeOrInterruptAnn(prog: AstNode): bool {
  let d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn) {
      let ann = d.typeNode;
      while (ann != null) {
        if (ann.kind == NodeKind.Annotation) {
          if (nodeNameEq(ann, "interrupt" as u8*, 9) || nodeNameEq(ann, "realtime" as u8*, 8)) {
            return true;
          }
        }
        ann = ann.next;
      }
    }
    d = d.next;
  }
  return false;
}

// Automatically selects between no runtime (`RUNG56_NONE`), Rung 5 ORC (`RUNG56_ORC`),
// Rung 6 native tracing GC (`RUNG56_GC`), Rung 6 WasmGC (`RUNG56_WASMGC`), or compile error (`RUNG56_ERROR`).
export function selectRung5Or6Backend(prog: AstNode): i32 {
  if (getForceRung6Test()) {
    let b = RUNG56_WASMGC if getWasmGcNative() else RUNG56_GC;
    setSelectedRung56Backend(b);
    return b;
  }
  if (getMemoryMode() == MEMORY_MODE_GC) {
    let b = RUNG56_WASMGC if getWasmGcNative() else RUNG56_GC;
    setSelectedRung56Backend(b);
    return b;
  }

  let pass = gLastAllocPass;
  let spills = pass.getRung56SpillCount() if pass != null else 0;
  let hasCyclic = pass.getHasCyclicRcSites() if pass != null else false;
  let hasSharedCyclic = pass.getHasSharedMutableCyclicIslands() if pass != null else false;

  // 0 Rung 5/6 spills -> link neither ORC nor GC runtime.
  if (spills == 0) {
    setSelectedRung56Backend(RUNG56_NONE);
    return RUNG56_NONE;
  }

  let hasRealtimeOrIsr = hasAnyIsrRoots() || progHasRealtimeOrInterruptAnn(prog);
  if (isNoUnboundedAllocTarget() || hasRealtimeOrIsr) {
    diagErrorAtFileId(
      prog.fileId,
      prog.line if prog.line > 0 else 1,
      prog.col if prog.col > 0 else 1,
      String.fromCString(
        "unbounded Rung 5+ allocation is not allowed on kernel/embedded/freestanding/@interrupt/realtime targets; use Slab<T>, DmaPool<T>, or Arena" as usize
      )
    );
    setSelectedRung56Backend(RUNG56_ERROR);
    return RUNG56_ERROR;
  }

  let workerPoolActive = hasAnyConcurrencyRoots() && !hasRealtimeOrIsr;
  if (isWebTarget()) {
    if (workerPoolActive && hasSharedCyclic) {
      setWasmGcNative(true);
      setMemoryMode(MEMORY_MODE_GC);
      setSelectedRung56Backend(RUNG56_WASMGC);
      return RUNG56_WASMGC;
    }
    if (hasCyclic) setRcCycleCollect(true);
    setSelectedRung56Backend(RUNG56_ORC);
    return RUNG56_ORC;
  }

  // Native targets: select Rung 6 iff workerPoolActive && hasSharedMutableCyclicIslands && !hasRealtimeOrIsr.
  if (workerPoolActive && hasSharedCyclic && !hasRealtimeOrIsr) {
    setMemoryMode(MEMORY_MODE_GC);
    setSelectedRung56Backend(RUNG56_GC);
    return RUNG56_GC;
  }
  if (hasCyclic) {
    setRcCycleCollect(true);
  }
  setSelectedRung56Backend(RUNG56_ORC);
  return RUNG56_ORC;
}

export function analyzeAndLowerAllocations(prog: AstNode): void {
  let pass = new AllocAnalysisPass(prog);
  pass.run();
}
