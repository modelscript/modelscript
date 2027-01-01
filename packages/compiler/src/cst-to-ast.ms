// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { alloc, host_eprint, scratchAlloc, scratchMark, scratchReset } from "../stage0/arena";
import {
  AstNode,
  appendChild,
  isSymBlockName,
  newNode,
  NK_ANNOTATION,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CALL,
  NK_CAST,
  NK_CLASS,
  NK_COALESCE,
  NK_COMP,
  NK_COMPTIME_IF,
  NK_CONTINUE,
  NK_DEFER,
  NK_ENTITY,
  NK_ENUM,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_FOR_IN,
  NK_FSTR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_IMPL,
  NK_IMPORT,
  NK_INDEX,
  NK_INT,
  NK_IS,
  NK_JUMP,
  NK_LABEL,
  NK_LAMBDA,
  NK_LET,
  NK_MACRO_FN,
  NK_MATCH,
  NK_MEMBER,
  NK_METACLASS,
  NK_NEWTYPE,
  NK_OPT_MEMBER,
  NK_PARAM,
  NK_PATH_INV,
  NK_PATH_REC,
  NK_PREFIX,
  NK_PROGRAM,
  NK_PROP,
  NK_QNAME,
  NK_QUERY,
  NK_RANGE,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_SLICE,
  NK_SPREAD,
  NK_STR,
  NK_STRUCT,
  NK_SYM_BLOCK,
  NK_TERNARY,
  NK_TRAIT,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
  NK_WITH,
} from "../stage0/ast";
import {
  TK_AMP,
  TK_AMPEQ,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_AT,
  TK_CARETEQ,
  TK_DOTDOT,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_IN,
  TK_IS,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PERCENTEQ,
  TK_PIPE,
  TK_PIPEEQ,
  TK_PLUS,
  TK_PLUSEQ,
  TK_QMARK_DOT,
  TK_QMARK_QMARK,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_SLASHEQ,
  TK_STAR,
  TK_STAREQ,
  TK_TILDE,
} from "../stage0/lexer";
import { LEX_FLOAT, LEX_IDENT, LEX_INT, LEX_STR } from "../dsl/automata";
import { CST_ERROR, CstArena, CstNode, cstNodePtr } from "../dsl/linear-cst";
import {
  cstIsNamedRule,
  CST_R_ADD_EXPR,
  CST_R_AND_EXPR,
  CST_R_ANNOTATED_PROP_DECL,
  CST_R_ANNOTATION,
  CST_R_ARG,
  CST_R_ARG_LIST,
  CST_R_ARRAY_ELEM,
  CST_R_ARRAY_LIT,
  CST_R_ARRAY_TYPE,
  CST_R_ASSIGN_EXPR,
  CST_R_BITAND_EXPR,
  CST_R_BITOR_EXPR,
  CST_R_BITXOR_EXPR,
  CST_R_BLOCK,
  CST_R_BLOCK_DECL,
  CST_R_BREAK_STMT,
  CST_R_CASE_ARM,
  CST_R_CLASS_DECL,
  CST_R_COALESCE_EXPR,
  CST_R_COMP_CLAUSE,
  CST_R_COMPTIME_IF_STMT,
  CST_R_COND_EXPR,
  CST_R_CONNECT_STMT,
  CST_R_CONTINUE_STMT,
  CST_R_DEFAULT_ARM,
  CST_R_DEFER_STMT,
  CST_R_DO_EXPR,
  CST_R_ENTITY_DECL,
  CST_R_ENUM_DECL,
  CST_R_ENUM_VARIANT,
  CST_R_EQ_EXPR,
  CST_R_EXPR,
  CST_R_EXPR_BLOCK,
  CST_R_EXTEND_DECL,
  CST_R_FIELD_DECL,
  CST_R_FN_DECL,
  CST_R_FN_TYPE,
  CST_R_FOR_STMT,
  CST_R_FROM_CLAUSE,
  CST_R_FROM_QUERY_EXPR,
  CST_R_GLOBAL_LET,
  CST_R_GRAPH_QUERY_EXPR,
  CST_R_IF_STMT,
  CST_R_IMPORT_DECL,
  CST_R_REEXPORT_DECL,
  CST_R_REEXPORT_LIST,
  CST_R_REEXPORT_SPEC,
  CST_R_IMPORT_LIST,
  CST_R_IMPORT_SPEC,
  CST_R_INDEX_ARGS,
  CST_R_INTERFACE_DECL,
  CST_R_IR_FN_DECL,
  CST_R_JUMP_STMT,
  CST_R_LABEL_STMT,
  CST_R_LAMBDA_EXPR,
  CST_R_LAMBDA_PARAM,
  CST_R_LAMBDA_PARAM_LIST,
  CST_R_LAUNCH_STMT,
  CST_R_LET_STMT,
  CST_R_MACRO_CALL_EXPR,
  CST_R_MACRO_FN_DECL,
  CST_R_MATCH_ARM,
  CST_R_METHOD_DECL,
  CST_R_MODIFIERS,
  CST_R_META_DECL,
  CST_R_MSX_ATTR,
  CST_R_MSX_CHILD,
  CST_R_MSX_ELEM,
  CST_R_MUL_EXPR,
  CST_R_NEWTYPE_DECL,
  CST_R_OR_EXPR,
  CST_R_PARAM,
  CST_R_PARAM_LIST,
  CST_R_PATTERN,
  CST_R_PATTERN_ATOM,
  CST_R_PATTERN_FIELD,
  CST_R_POSTFIX_EXPR,
  CST_R_POW_EXPR,
  CST_R_PREFIX_DECL,
  CST_R_PRIMARY_EXPR,
  CST_R_PROGRAM,
  CST_R_PROP_DECL,
  CST_R_QNAME,
  CST_R_QTY_LIT,
  CST_R_QUOTE_EXPR,
  CST_R_RANGE_EXPR,
  CST_R_RECORD_BODY,
  CST_R_RECORD_ITEM,
  CST_R_RECORD_LIT,
  CST_R_RECORD_MEMBER,
  CST_R_REL_EXPR,
  CST_R_RETURN_STMT,
  CST_R_SHIFT_EXPR,
  CST_R_SLICE_ITEM,
  CST_R_STMT,
  CST_R_STMT_EXPR,
  CST_R_STRUCT_DECL,
  CST_R_SWITCH_EXPR,
  CST_R_SWITCH_STMT,
  CST_R_SYMBOLIC_BLOCK,
  CST_R_TABLE_DECL,
  CST_R_TABLE_ROW,
  CST_R_TOP_DECL,
  CST_R_TUPLE_TYPE,
  CST_R_TYPE_ALIAS_DECL,
  CST_R_TYPE_ARG,
  CST_R_TYPE_BASE,
  CST_R_TYPE_BOUND,
  CST_R_TYPE_LIST,
  CST_R_TYPE_PARAM,
  CST_R_TYPE_PARAMS,
  CST_R_TYPE_REF,
  CST_R_UNARY_EXPR,
  CST_R_WHEN_STMT,
  CST_R_WHERE_CLAUSE,
  CST_R_WHERE_PRED,
  CST_R_WHILE_STMT,
  CST_R_WITH_STMT,
  TOK_KW_AS,
  TOK_KW_CONST,
  TOK_KW_DECLARE,
  TOK_KW_DISTINCT,
  TOK_KW_ELSE,
  TOK_KW_ENTITY,
  TOK_KW_ERRDEFER,
  TOK_KW_EXPORT,
  TOK_KW_FALSE,
  TOK_KW_FROM,
  TOK_KW_FUNCTION,
  TOK_KW_IF,
  TOK_KW_IN,
  TOK_KW_INTO,
  TOK_KW_IR,
  TOK_KW_IS,
  TOK_KW_JOIN,
  TOK_KW_LET,
  TOK_KW_MACRO,
  TOK_KW_SELECT,
  TOK_KW_TRUE,
  TOK_KW_WHERE,
} from "./generated-cst-kinds";

struct CstCtx {
  lineCount: i32;
  extLen: i32;
  arenaPtr: usize;
  _pad0: i32;
  srcPtr: usize;
  _pad1: i32;
  lineStarts: ptr<i32>;
  _pad2: i32;
  lcBuf: usize;
  _pad3: i32;
  extPtr: usize;
  _pad4: i32;
  annPtr: usize;
  modFlags: i32;
  _pad5: i32;
  scMark: usize;
  _pad6: i32;
}

struct CstVec {
  count: i32;
  cap: i32;
  items: ptr<i32>;
  _pad0: i32;
}

let lastLowerErrCount: i32 = 0;
export function glrLowerErrorCount(): i32 {
  return lastLowerErrCount;
}

@unsafe
function cstNode(ctx: CstCtx, id: i32): CstNode {
  return cstNodePtr(ctx.arenaPtr, id) as CstNode;
}

@unsafe
function cstTextPtr(ctx: CstCtx, id: i32): usize {
  return ctx.srcPtr + (cstNode(ctx, id).start as usize);
}

@unsafe
function cstTextLen(ctx: CstCtx, id: i32): i32 {
  let n: CstNode = cstNode(ctx, id);
  return n.end - n.start;
}

@unsafe
function cstTokIs(ctx: CstCtx, id: i32, tokKind: i32): bool {
  if (id < 0) return false;
  let n: CstNode = cstNode(ctx, id);
  return n.firstChild < 0 && n.kind == tokKind;
}

@unsafe
function cstLitEq(ctx: CstCtx, id: i32, lit: usize): bool {
  if (id < 0) return false;
  let n: CstNode = cstNode(ctx, id);
  if (n.firstChild < 0 && load<u8>(lit) != 0 && load<u8>(lit + 1) == 0) {
    let ch: i32 = load<u8>(lit) as i32;
    if (n.kind == 1000 + ch) return true;
  }
  let s: i32 = n.start;
  let len: i32 = n.end - s;
  let i: i32 = 0;
  while (i < len) {
    let lc: u8 = load<u8>(lit + (i as usize));
    if (lc == 0) return false;
    if (load<u8>(ctx.srcPtr + ((s + i) as usize)) != lc) return false;
    i += 1;
  }
  return load<u8>(lit + (len as usize)) == 0;
}

@unsafe
function cstStrEq(ctx: CstCtx, id: i32, p: usize, l: i32): bool {
  if (id < 0) return false;
  let n: CstNode = cstNode(ctx, id);
  let s: i32 = n.start;
  let len: i32 = n.end - s;
  if (len != l) return false;
  for (let i: i32 = 0; i < len; i++) {
    if (load<u8>(ctx.srcPtr + ((s + i) as usize)) != load<u8>(p + (i as usize))) return false;
  }
  return true;
}

@unsafe
function cstVecNew(initCap: i32): CstVec {
  let v: CstVec = (scratchAlloc(sizeof(CstVec))) as CstVec;
  v.count = 0;
  v.cap = initCap if initCap > 8 else 16;
  v.items = scratchAlloc(v.cap * 4) as ptr<i32>;
  return v;
}

@unsafe
function cstVecPush(v: CstVec, id: i32): void {
  if (v.count >= v.cap) {
    let nc: i32 = v.cap * 2;
    let ni: ptr<i32> = scratchAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < v.count; i++) ni[i] = v.items[i];
    v.items = ni;
    v.cap = nc;
  }
  v.items[v.count] = id;
  v.count += 1;
}

@unsafe
function cstCollectHelper(ctx: CstCtx, nodeId: i32, v: CstVec, depth: i32): void {
  if (nodeId < 0 || depth > 512) return;
  let ch: i32 = cstNode(ctx, nodeId).firstChild;
  while (ch >= 0) {
    let cn: CstNode = cstNode(ctx, ch);
    if (cn.kind != CST_ERROR) {
      if (cn.firstChild < 0 || cstIsNamedRule(cn.kind)) {
        if (cn.firstChild >= 0 || cn.end > cn.start) {
          cstVecPush(v, ch);
        }
      } else {
        cstCollectHelper(ctx, ch, v, depth + 1);
      }
    }
    ch = cn.nextSibling;
  }
}

@unsafe
function cstChildren(ctx: CstCtx, nodeId: i32): CstVec {
  let v: CstVec = cstVecNew(16);
  cstCollectHelper(ctx, nodeId, v, 0);
  return v;
}

@unsafe
function cstFirstLeaf(ctx: CstCtx, nodeId: i32): i32 {
  if (nodeId < 0) return -1;
  let n: CstNode = cstNode(ctx, nodeId);
  if (n.firstChild < 0) return nodeId if n.end > n.start else -1;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    let f: i32 = cstFirstLeaf(ctx, ch);
    if (f >= 0) return f;
    ch = cstNode(ctx, ch).nextSibling;
  }
  return -1;
}

@unsafe
function buildLineStarts(ctx: CstCtx, maxOffset: i32): void {
  let lines: i32 = 1;
  if (ctx.srcPtr != 0) {
    for (let i: i32 = 0; i < maxOffset; i++) {
      if ((load<u8>(ctx.srcPtr + (i as usize)) as i32) == 10) lines += 1;
    }
  }
  let ls: ptr<i32> = scratchAlloc(lines * 4) as ptr<i32>;
  ls[0] = 0;
  let idx: i32 = 1;
  if (ctx.srcPtr != 0) {
    for (let i: i32 = 0; i < maxOffset; i++) {
      if ((load<u8>(ctx.srcPtr + (i as usize)) as i32) == 10) {
        ls[idx] = i + 1;
        idx += 1;
      }
    }
  }
  ctx.lineStarts = ls;
  ctx.lineCount = lines;
}

@unsafe
function lineColAt(ctx: CstCtx, offset: i32, outLine: ptr<i32>, outCol: ptr<i32>): void {
  let lo: i32 = 0;
  let hi: i32 = ctx.lineCount - 1;
  while (lo < hi) {
    let mid: i32 = lo + ((hi - lo + 1) >> 1);
    if (ctx.lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  outLine[0] = lo + 1;
  let i: i32 = ctx.lineStarts[lo];
  let col1: i32 = 1;
  if (ctx.srcPtr != 0) {
    while (i < offset) {
      let b: i32 = load<u8>(ctx.srcPtr + (i as usize)) as i32;
      if (b < 0x80) {
        col1 += 1;
        i += 1;
      } else if ((b & 0xE0) == 0xC0) {
        col1 += 1;
        i += 2;
      } else if ((b & 0xF0) == 0xE0) {
        col1 += 1;
        i += 3;
      } else if ((b & 0xF8) == 0xF0) {
        col1 += 2;
        i += 4;
      } else {
        col1 += 1;
        i += 1;
      }
    }
  } else {
    col1 = offset - ctx.lineStarts[lo] + 1;
  }
  outCol[0] = col1;
}

@unsafe
function setNodeSpan(ctx: CstCtx, astPtr: usize, cstId: i32): void {
  if (cstId < 0 || astPtr == 0) return;
  let cn: CstNode = cstNode(ctx, cstId);
  let lcAddr: usize = ctx.lcBuf;
  let lc: ptr<i32> = lcAddr as ptr<i32>;
  lineColAt(ctx, cn.start, lc, (lcAddr + 4) as ptr<i32>);
  lineColAt(ctx, cn.end, (lcAddr + 8) as ptr<i32>, (lcAddr + 12) as ptr<i32>);
  let n: AstNode = astPtr as AstNode;
  n.line = lc[0];
  n.col = lc[1];
  n.endLine = lc[2];
  n.endCol = lc[3];
}

@unsafe
function cstDigitVal(srcPtr: usize, end: i32, pos: i32, outStepPtr: usize): i32 {
  if (pos >= end) return -1;
  let b0: i32 = load<u8>(srcPtr + (pos as usize)) as i32;
  if (b0 >= 48 && b0 <= 57) {
    store<i32>(outStepPtr, 1);
    return b0 - 48;
  }
  if (pos + 1 < end) {
    let b1: i32 = load<u8>(srcPtr + ((pos + 1) as usize)) as i32;
    if (b0 == 0xD9 && b1 >= 0xA0 && b1 <= 0xA9) {
      store<i32>(outStepPtr, 2);
      return b1 - 0xA0;
    }
    if (b0 == 0xDB && b1 >= 0xB0 && b1 <= 0xB9) {
      store<i32>(outStepPtr, 2);
      return b1 - 0xB0;
    }
  }
  return -1;
}

@unsafe
function cstParseInt(ctx: CstCtx, id: i32): i32 {
  let n: CstNode = cstNode(ctx, id);
  let s: i32 = n.start;
  let e: i32 = n.end;
  if (s + 2 <= e && (load<u8>(ctx.srcPtr + (s as usize)) as i32) == 48) {
    let x: i32 = load<u8>(ctx.srcPtr + ((s + 1) as usize)) as i32;
    if (x == 120 || x == 88) {
      let hv: i32 = 0;
      for (let i: i32 = s + 2; i < e; i++) {
        let ch: i32 = load<u8>(ctx.srcPtr + (i as usize)) as i32;
        if (ch >= 48 && ch <= 57) hv = hv * 16 + (ch - 48);
        else if (ch >= 65 && ch <= 70) hv = hv * 16 + (10 + ch - 65);
        else if (ch >= 97 && ch <= 102) hv = hv * 16 + (10 + ch - 97);
      }
      return hv;
    }
  }
  let v: i32 = 0;
  let stepBox: usize = scratchAlloc(4);
  let i: i32 = s;
  while (i < e) {
    let dv: i32 = cstDigitVal(ctx.srcPtr, e, i, stepBox);
    if (dv >= 0) {
      v = v * 10 + dv;
      i += load<i32>(stepBox);
    } else {
      i += 1;
    }
  }
  return v;
}

function cstParseInt64(ctx: CstCtx, id: i32): i64 {
  let n: CstNode = cstNode(ctx, id);
  let s: i32 = n.start;
  let e: i32 = n.end;
  if (s + 2 <= e && (load<u8>(ctx.srcPtr + (s as usize)) as i32) == 48) {
    let x: i32 = load<u8>(ctx.srcPtr + ((s + 1) as usize)) as i32;
    if (x == 120 || x == 88) {
      let hv: i64 = 0i64;
      for (let i: i32 = s + 2; i < e; i++) {
        let ch: i32 = load<u8>(ctx.srcPtr + (i as usize)) as i32;
        if (ch >= 48 && ch <= 57) hv = hv * (16i64) + ((ch - 48) as i64);
        else if (ch >= 65 && ch <= 70) hv = hv * (16i64) + ((10 + ch - 65) as i64);
        else if (ch >= 97 && ch <= 102) hv = hv * (16i64) + ((10 + ch - 97) as i64);
      }
      return hv;
    }
  }
  let v: i64 = 0i64;
  let stepBox: usize = scratchAlloc(4);
  let i: i32 = s;
  while (i < e) {
    let dv: i32 = cstDigitVal(ctx.srcPtr, e, i, stepBox);
    if (dv >= 0) {
      v = v * (10i64) + (dv as i64);
      i += load<i32>(stepBox);
    } else {
      i += 1;
    }
  }
  return v;
}

@unsafe
function cstParseFloat(ctx: CstCtx, id: i32): f64 {
  let n: CstNode = cstNode(ctx, id);
  let s: i32 = n.start;
  let e: i32 = n.end;
  let i: i32 = s;
  let stepBox: usize = scratchAlloc(4);
  let intPart: f64 = 0.0;
  while (i < e) {
    let dv: i32 = cstDigitVal(ctx.srcPtr, e, i, stepBox);
    if (dv < 0) break;
    intPart = intPart * 10.0 + (dv as f64);
    i += load<i32>(stepBox);
  }
  let fracPart: f64 = 0.0;
  let fracScale: f64 = 1.0;
  if (i < e && (load<u8>(ctx.srcPtr + (i as usize)) as i32) == 46) {
    i += 1;
    while (i < e) {
      let dv: i32 = cstDigitVal(ctx.srcPtr, e, i, stepBox);
      if (dv < 0) break;
      fracPart = fracPart * 10.0 + (dv as f64);
      fracScale = fracScale * 10.0;
      i += load<i32>(stepBox);
    }
  }
  let val: f64 = intPart + fracPart / fracScale;
  if (i < e) {
    let ec: i32 = load<u8>(ctx.srcPtr + (i as usize)) as i32;
    if (ec == 101 || ec == 69) {
      i += 1;
      let expNeg: bool = false;
      if (i < e) {
        let sc: i32 = load<u8>(ctx.srcPtr + (i as usize)) as i32;
        if (sc == 45) { expNeg = true; i += 1; }
        else if (sc == 43) { i += 1; }
      }
      let expVal: i32 = 0;
      while (i < e) {
        let ch: i32 = load<u8>(ctx.srcPtr + (i as usize)) as i32;
        if (ch < 48 || ch > 57) break;
        expVal = expVal * 10 + (ch - 48);
        i += 1;
      }
      let p10: f64 = 1.0;
      for (let k: i32 = 0; k < expVal; k++) p10 = p10 * 10.0;
      if (expNeg) val = val / p10;
      else val = val * p10;
    }
  }
  return val;
}

@unsafe
function cstUnquote(ctx: CstCtx, id: i32, outLenPtr: ptr<i32>): usize {
  let n: CstNode = cstNode(ctx, id);
  let len: i32 = n.end - n.start;
  let ptr: usize = ctx.srcPtr + (n.start as usize);
  if (len >= 2 && (load<u8>(ptr) as i32) == 34) {
    outLenPtr[0] = len - 2;
    return ptr + 1;
  }
  outLenPtr[0] = len;
  return ptr;
}

@unsafe
function bytesEq(a: usize, aLen: i32, b: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  for (let i: i32 = 0; i < aLen; i++) {
    if (load<u8>(a + (i as usize)) != load<u8>(b + (i as usize))) return false;
  }
  return true;
}

@unsafe
function setNormalizedTypeName(n: AstNode, p: usize, len: i32): void {
  if (len > 0 && (load<u8>(p) as i32) >= 0x80) {
    if (bytesEq(p, len, "ص٣٢" as usize, 6) || bytesEq(p, len, "صحيح٣٢" as usize, 12)) { n.namePtr = "i32" as usize; n.nameLen = 3; return; }
    if (bytesEq(p, len, "ص٦٤" as usize, 6) || bytesEq(p, len, "صحيح٦٤" as usize, 12)) { n.namePtr = "i64" as usize; n.nameLen = 3; return; }
    if (bytesEq(p, len, "ع٣٢" as usize, 6) || bytesEq(p, len, "عشري٣٢" as usize, 12)) { n.namePtr = "f32" as usize; n.nameLen = 3; return; }
    if (bytesEq(p, len, "ع٦٤" as usize, 6) || bytesEq(p, len, "عشري٦٤" as usize, 12)) { n.namePtr = "f64" as usize; n.nameLen = 3; return; }
    if (bytesEq(p, len, "منطقي" as usize, 10)) { n.namePtr = "bool" as usize; n.nameLen = 4; return; }
    if (bytesEq(p, len, "نص" as usize, 4)) { n.namePtr = "string" as usize; n.nameLen = 6; return; }
    if (bytesEq(p, len, "فراغ" as usize, 8)) { n.namePtr = "void" as usize; n.nameLen = 4; return; }
    if (bytesEq(p, len, "حجم" as usize, 6)) { n.namePtr = "usize" as usize; n.nameLen = 5; return; }
    if (bytesEq(p, len, "بايت" as usize, 8)) { n.namePtr = "u8" as usize; n.nameLen = 2; return; }
  }
  n.namePtr = p;
  n.nameLen = len;
}

@unsafe
function lowerTypeRefCst(ctx: CstCtx, nodeId: i32): usize {
  if (nodeId < 0) return 0;
  let cv: CstVec = cstChildren(ctx, nodeId);
  if (cv.count == 0) return 0;
  let first: i32 = cv.items[0];
  if (cstNode(ctx, first).kind == CST_R_TYPE_BASE) {
    let bv: CstVec = cstChildren(ctx, first);
    if (bv.count == 0) return 0;
    let b0: i32 = bv.items[0];
    let bk: i32 = cstNode(ctx, b0).kind;
    if (bk == CST_R_FN_TYPE) {
      let fp: usize = newNode(NK_TYPE_NAMED, 1, 1);
      setNodeSpan(ctx, fp, b0);
      let fn2: AstNode = fp as AstNode;
      fn2.namePtr = "Fn" as usize;
      fn2.nameLen = 2;
      let fv: CstVec = cstChildren(ctx, b0);
      for (let i: i32 = 0; i < fv.count; i++) {
        let fk2: i32 = cstNode(ctx, fv.items[i]).kind;
        if (fk2 == CST_R_TYPE_LIST) {
          let lv: CstVec = cstChildren(ctx, fv.items[i]);
          for (let j: i32 = 0; j < lv.count; j++) {
            if (cstNode(ctx, lv.items[j]).kind == CST_R_TYPE_REF) appendChild(fp, lowerTypeRefCst(ctx, lv.items[j]));
          }
        } else if (fk2 == CST_R_TYPE_REF) {
          fn2.right = lowerTypeRefCst(ctx, fv.items[i]);
        }
      }
      return fp;
    }
    if (bk == CST_R_TUPLE_TYPE) {
      let tp: usize = newNode(NK_TYPE_NAMED, 1, 1);
      setNodeSpan(ctx, tp, b0);
      let tn: AstNode = tp as AstNode;
      tn.namePtr = "Tuple" as usize;
      tn.nameLen = 5;
      let tv: CstVec = cstChildren(ctx, b0);
      for (let i: i32 = 0; i < tv.count; i++) {
        let tk: i32 = cstNode(ctx, tv.items[i]).kind;
        if (tk == CST_R_TYPE_REF) appendChild(tp, lowerTypeRefCst(ctx, tv.items[i]));
        else if (tk == CST_R_TYPE_LIST) {
          let lv: CstVec = cstChildren(ctx, tv.items[i]);
          for (let j: i32 = 0; j < lv.count; j++) {
            if (cstNode(ctx, lv.items[j]).kind == CST_R_TYPE_REF) appendChild(tp, lowerTypeRefCst(ctx, lv.items[j]));
          }
        }
      }
      return tp;
    }
    if (bk == CST_R_ARRAY_TYPE) {
      let ap: usize = newNode(NK_TYPE_NAMED, 1, 1);
      setNodeSpan(ctx, ap, b0);
      let an: AstNode = ap as AstNode;
      an.namePtr = "Array" as usize;
      an.nameLen = 5;
      let av: CstVec = cstChildren(ctx, b0);
      for (let i: i32 = 0; i < av.count; i++) {
        let ak: i32 = cstNode(ctx, av.items[i]).kind;
        if (ak == CST_R_TYPE_REF) appendChild(ap, lowerTypeRefCst(ctx, av.items[i]));
        else if (ak == CST_R_EXPR) an.right = lowerExprCst(ctx, av.items[i]);
      }
      return ap;
    }
    first = b0;
  }
  let p: usize = newNode(NK_TYPE_NAMED, 1, 1);
  setNodeSpan(ctx, p, nodeId);
  let n: AstNode = p as AstNode;
  if (cstNode(ctx, first).kind == CST_R_QNAME) {
    let qv: CstVec = cstChildren(ctx, first);
    if (qv.count >= 3) {
      n.extPtr = cstTextPtr(ctx, qv.items[0]);
      n.extLen = cstTextLen(ctx, qv.items[0]);
      n.namePtr = cstTextPtr(ctx, qv.items[2]);
      n.nameLen = cstTextLen(ctx, qv.items[2]);
      n.op = 2;
    }
  } else {
    setNormalizedTypeName(n, cstTextPtr(ctx, first), cstTextLen(ctx, first));
  }
  let i: i32 = 1;
  while (i < cv.count) {
    let cid: i32 = cv.items[i];
    let ck: i32 = cstNode(ctx, cid).kind;
    if (ck == CST_R_TYPE_REF) {
      appendChild(p, lowerTypeRefCst(ctx, cid));
    } else if (ck == CST_R_TYPE_ARG) {
      let av: CstVec = cstChildren(ctx, cid);
      if (av.count >= 1) {
        let aId: i32 = av.items[0];
        let ak: i32 = cstNode(ctx, aId).kind;
        if (ak == CST_R_TYPE_REF) {
          appendChild(p, lowerTypeRefCst(ctx, aId));
        } else if (ak == LEX_INT) {
          let intPtr: usize = newNode(NK_INT, 1, 1);
          setNodeSpan(ctx, intPtr, aId);
          let intN: AstNode = intPtr as AstNode;
          let v64: i64 = cstParseInt64(ctx, aId);
          intN.intVal = v64 as i32;
          intN.intVal64 = v64;
          intN.namePtr = cstTextPtr(ctx, aId);
          intN.nameLen = cstTextLen(ctx, aId);
          appendChild(p, intPtr);
        }
      }
    } else if (ck == LEX_INT) {
      let intPtr: usize = newNode(NK_INT, 1, 1);
      setNodeSpan(ctx, intPtr, cid);
      let intN: AstNode = intPtr as AstNode;
      let v64: i64 = cstParseInt64(ctx, cid);
      intN.intVal = v64 as i32;
      intN.intVal64 = v64;
      intN.namePtr = cstTextPtr(ctx, cid);
      intN.nameLen = cstTextLen(ctx, cid);
      appendChild(p, intPtr);
    }
    i += 1;
  }
  return p;
}

@unsafe
function lowerAnnotationCst(ctx: CstCtx, annId: i32): usize {
  let cv: CstVec = cstChildren(ctx, annId);
  // [ "@", ident, ("(", arg_list?, ")")? ]
  if (cv.count < 2) return 0;
  let nameId: i32 = cv.items[1];
  let annPtr: usize = newNode(NK_ANNOTATION, 1, 1);
  setNodeSpan(ctx, annPtr, annId);
  let ann: AstNode = annPtr as AstNode;
  ann.namePtr = cstTextPtr(ctx, nameId);
  ann.nameLen = cstTextLen(ctx, nameId);

  let isExtAnn: bool = cstLitEq(ctx, nameId, "external" as usize) || cstLitEq(ctx, nameId, "extern" as usize) || cstLitEq(ctx, nameId, "خارجي" as usize);
  let hasInt: bool = false;
  let sawFirstStr: bool = false;

  for (let i: i32 = 2; i < cv.count; i++) {
    let cid: i32 = cv.items[i];
    if (cstNode(ctx, cid).kind == CST_R_ARG_LIST) {
      let tmpCall: usize = newNode(NK_CALL, 1, 1);
      lowerArgListInto(ctx, cid, tmpCall);
      let argExpr: usize = (tmpCall as AstNode).firstChild;
      while (argExpr != 0) {
        let nextArg: usize = (argExpr as AstNode).next;
        (argExpr as AstNode).next = 0;
        let ae: AstNode = argExpr as AstNode;
        if (ae.kind == NK_PROP) {
          if (ae.right != 0 && (ae.right as AstNode).kind == NK_STR) {
            ae.extPtr = (ae.right as AstNode).namePtr;
            ae.extLen = (ae.right as AstNode).nameLen;
          }
          appendChild(annPtr, argExpr);
        } else if (ae.kind == NK_ASSIGN && ae.left != 0 && ae.right != 0 && (ae.left as AstNode).kind == NK_IDENT) {
          lastLowerErrCount += 1;
        } else if (ae.kind == NK_STR) {
          if (isExtAnn) {
            ctx.extPtr = ae.namePtr;
            ctx.extLen = ae.nameLen;
          }
          if (!sawFirstStr) {
            ann.extPtr = ae.namePtr;
            ann.extLen = ae.nameLen;
            sawFirstStr = true;
          }
        } else if (ae.kind == NK_INT) {
          if (!hasInt) {
            ann.intVal = ae.intVal;
            hasInt = true;
          }
          appendChild(annPtr, argExpr);
        } else if (ae.kind == NK_IDENT || ae.kind == NK_BINARY || ae.kind == NK_TERNARY) {
          appendChild(annPtr, argExpr);
        }
        argExpr = nextArg;
      }
    }
  }
  return annPtr;
}

@unsafe
function collectTopAnnotations(ctx: CstCtx, cv: CstVec, startIdx: i32): i32 {
  ctx.extPtr = 0;
  ctx.extLen = 0;
  ctx.annPtr = 0;
  let i: i32 = startIdx;
  while (i < cv.count && cstNode(ctx, cv.items[i]).kind == CST_R_ANNOTATION) {
    let ap: usize = lowerAnnotationCst(ctx, cv.items[i]);
    if (ap != 0) {
      (ap as AstNode).next = ctx.annPtr;
      ctx.annPtr = ap;
    }
    i += 1;
  }
  return i;
}

@unsafe
function lowerParamListInto(ctx: CstCtx, paramListId: i32, fnPtr: usize): void {
  let pv: CstVec = cstChildren(ctx, paramListId);
  for (let i: i32 = 0; i < pv.count; i++) {
    let pid: i32 = pv.items[i];
    if (cstNode(ctx, pid).kind == CST_R_PARAM) {
      let pmv: CstVec = cstChildren(ctx, pid);
      if (pmv.count >= 3) {
        let pPtr: usize = newNode(NK_PARAM, 1, 1);
        setNodeSpan(ctx, pPtr, pid);
        let pn: AstNode = pPtr as AstNode;
        pn.namePtr = cstTextPtr(ctx, pmv.items[0]);
        pn.nameLen = cstTextLen(ctx, pmv.items[0]);
        pn.typeNode = lowerTypeRefCst(ctx, pmv.items[2]);
        if (pmv.count >= 5 && cstNode(ctx, pmv.items[4]).kind == CST_R_EXPR) {
          pn.right = lowerExprCst(ctx, pmv.items[4]);
        }
        appendChild(fnPtr, pPtr);
      }
    }
  }
}

@unsafe
function lowerTypeParamsList(ctx: CstCtx, tpId: i32): usize {
  let tv: CstVec = cstChildren(ctx, tpId);
  let head: usize = 0;
  let tail: usize = 0;
  for (let i: i32 = 0; i < tv.count; i++) {
    let tid: i32 = tv.items[i];
    let tn: CstNode = cstNode(ctx, tid);
    if (tn.kind == CST_R_TYPE_PARAM) {
      let tpv: CstVec = cstChildren(ctx, tid);
      if (tpv.count >= 1) {
        let pIdx: i32 = 0;
        let isConstParam: i32 = 0;
        if (cstTokIs(ctx, tpv.items[0], TOK_KW_CONST) || cstLitEq(ctx, tpv.items[0], "const" as usize)) {
          isConstParam = 1;
          pIdx = 1;
        }
        if (pIdx < tpv.count) {
          let idNode: i32 = tpv.items[pIdx];
          let tpPtr: usize = newNode(NK_PARAM, 1, 1);
          setNodeSpan(ctx, tpPtr, tid);
          let tpa: AstNode = tpPtr as AstNode;
          tpa.op = isConstParam;
          tpa.namePtr = cstTextPtr(ctx, idNode);
          tpa.nameLen = cstTextLen(ctx, idNode);
          if (pIdx + 2 < tpv.count && cstNode(ctx, tpv.items[pIdx + 2]).kind == CST_R_TYPE_BOUND) {
            let bv: CstVec = cstChildren(ctx, tpv.items[pIdx + 2]);
            if (bv.count >= 1 && cstNode(ctx, bv.items[0]).kind == CST_R_TYPE_REF) {
              tpa.typeNode = lowerTypeRefCst(ctx, bv.items[0]);
            }
          }
          if (head == 0) head = tpPtr;
          else (tail as AstNode).next = tpPtr;
          tail = tpPtr;
        }
      }
    } else if (tn.firstChild < 0 && tn.kind == LEX_IDENT) {
      let tpPtr: usize = newNode(NK_PARAM, 1, 1);
      setNodeSpan(ctx, tpPtr, tid);
      (tpPtr as AstNode).namePtr = cstTextPtr(ctx, tid);
      (tpPtr as AstNode).nameLen = cstTextLen(ctx, tid);
      if (head == 0) head = tpPtr;
      else (tail as AstNode).next = tpPtr;
      tail = tpPtr;
    }
  }
  return head;
}

@unsafe
function applyWhereClauseBounds(ctx: CstCtx, wcId: i32, tpHead: usize): void {
  if (tpHead == 0) return;
  let wv: CstVec = cstChildren(ctx, wcId);
  for (let i: i32 = 0; i < wv.count; i++) {
    let pid: i32 = wv.items[i];
    if (cstNode(ctx, pid).kind == CST_R_WHERE_PRED) {
      let pv: CstVec = cstChildren(ctx, pid);
      if (pv.count >= 3 && cstNode(ctx, pv.items[2]).kind == CST_R_TYPE_BOUND) {
        let bv: CstVec = cstChildren(ctx, pv.items[2]);
        if (bv.count >= 1 && cstNode(ctx, bv.items[0]).kind == CST_R_TYPE_REF) {
          let tPtr: usize = cstTextPtr(ctx, pv.items[0]);
          let tLen: i32 = cstTextLen(ctx, pv.items[0]);
          let cur: usize = tpHead;
          while (cur != 0) {
            let tn: AstNode = cur as AstNode;
            if (tn.nameLen == tLen) {
              let eq: bool = true;
              for (let k: i32 = 0; k < tLen; k++) {
                if (load<u8>(tn.namePtr + (k as usize)) != load<u8>(tPtr + (k as usize))) { eq = false; break; }
              }
              if (eq && tn.typeNode == 0) {
                tn.typeNode = lowerTypeRefCst(ctx, bv.items[0]);
                break;
              }
            }
            cur = tn.next;
          }
        }
      }
    }
  }
}

@unsafe
function recordLitUsesEq(ctx: CstCtx, recId: i32): bool {
  let cv: CstVec = cstChildren(ctx, recId);
  let hasEq: bool = false;
  for (let i: i32 = 0; i < cv.count; i++) {
    let cid: i32 = cv.items[i];
    if (cstNode(ctx, cid).kind == CST_R_RECORD_ITEM) {
      let iv: CstVec = cstChildren(ctx, cid);
      if (iv.count >= 3 && cstLitEq(ctx, iv.items[1], "=" as usize)) {
        hasEq = true;
      } else {
        return false;
      }
    }
  }
  return hasEq;
}

@unsafe
function lowerPropOrSymMember(ctx: CstCtx, memId: i32): usize {
  let k: i32 = cstNode(ctx, memId).kind;
  if (k == CST_R_BLOCK_DECL) {
    let bv: CstVec = cstChildren(ctx, memId);
    if (bv.count == 0 || !cstLitEq(ctx, bv.items[0], "block" as usize)) return 0;
    let pPtr: usize = newNode(NK_PROP, 1, 1);
    setNodeSpan(ctx, pPtr, memId);
    (pPtr as AstNode).op = 9;
    for (let bi: i32 = 0; bi < bv.count; bi++) {
      if (cstNode(ctx, bv.items[bi]).kind == CST_R_IDENT_LIST) {
        let iv: CstVec = cstChildren(ctx, bv.items[bi]);
        for (let ii: i32 = 0; ii < iv.count; ii++) {
          if (cstNode(ctx, iv.items[ii]).kind == LEX_IDENT) {
            let idP: usize = newNode(NK_IDENT, 1, 1);
            setNodeSpan(ctx, idP, iv.items[ii]);
            (idP as AstNode).namePtr = cstTextPtr(ctx, iv.items[ii]);
            (idP as AstNode).nameLen = cstTextLen(ctx, iv.items[ii]);
            appendChild(pPtr, idP);
          }
        }
      }
    }
    return pPtr;
  }
  if (k == CST_R_SYMBOLIC_BLOCK) {
    let sv: CstVec = cstChildren(ctx, memId);
    let i: i32 = 0;
    let annList: usize = 0;
    while (i < sv.count && cstNode(ctx, sv.items[i]).kind == CST_R_ANNOTATION) {
      let ap: usize = lowerAnnotationCst(ctx, sv.items[i]);
      if (ap != 0) {
        (ap as AstNode).next = annList;
        annList = ap;
      }
      i += 1;
    }
    if (i >= sv.count) return 0;
    let nameId: i32 = sv.items[i];
    let blkPtr: usize = newNode(NK_SYM_BLOCK, 1, 1);
    setNodeSpan(ctx, blkPtr, memId);
    let blk: AstNode = blkPtr as AstNode;
    blk.namePtr = cstTextPtr(ctx, nameId);
    blk.nameLen = cstTextLen(ctx, nameId);
    if (annList != 0) blk.extra = annList;
    i += 1; // skip `{`
    while (i < sv.count) {
      let cid: i32 = sv.items[i];
      let ck: i32 = cstNode(ctx, cid).kind;
      if (ck == CST_R_IF_STMT) {
        appendChild(blkPtr, lowerIfStmtCst(ctx, cid));
      } else if (ck == CST_R_FOR_STMT || ck == CST_R_WHEN_STMT || ck == CST_R_LET_STMT) {
        appendChild(blkPtr, lowerStmtCst(ctx, cid));
      } else if (ck == CST_R_CONNECT_STMT) {
        let cv2: CstVec = cstChildren(ctx, cid);
        let callPtr: usize = newNode(NK_CALL, 1, 1);
        setNodeSpan(ctx, callPtr, cid);
        let idPtr: usize = newNode(NK_IDENT, 1, 1);
        (idPtr as AstNode).namePtr = "connect" as usize;
        (idPtr as AstNode).nameLen = 7;
        (callPtr as AstNode).left = idPtr;
        for (let j: i32 = 0; j < cv2.count; j++) {
          if (cstNode(ctx, cv2.items[j]).kind == CST_R_EXPR) appendChild(callPtr, lowerExprCst(ctx, cv2.items[j]));
        }
        appendChild(blkPtr, callPtr);
      } else if (ck == CST_R_EXPR) {
        appendChild(blkPtr, lowerExprCst(ctx, cid));
      }
      i += 1;
    }
    return blkPtr;
  }
  if (k == CST_R_TABLE_DECL) {
    let tv: CstVec = cstChildren(ctx, memId);
    let blkPtr: usize = newNode(NK_SYM_BLOCK, 1, 1);
    setNodeSpan(ctx, blkPtr, memId);
    let blk: AstNode = blkPtr as AstNode;
    blk.namePtr = "table" as usize;
    blk.nameLen = 5;
    if (tv.count >= 2) {
      let typeId: usize = newNode(NK_IDENT, 1, 1);
      setNodeSpan(ctx, typeId, tv.items[1]);
      (typeId as AstNode).namePtr = cstTextPtr(ctx, tv.items[1]);
      (typeId as AstNode).nameLen = cstTextLen(ctx, tv.items[1]);
      appendChild(blkPtr, typeId);
    }
    for (let ti: i32 = 2; ti < tv.count; ti++) {
      let cid: i32 = tv.items[ti];
      let ck: i32 = cstNode(ctx, cid).kind;
      if (ck == CST_R_IDENT_LIST) {
        let colsPtr: usize = newNode(NK_ARRAY_LIT, 1, 1);
        setNodeSpan(ctx, colsPtr, cid);
        let iv: CstVec = cstChildren(ctx, cid);
        for (let j: i32 = 0; j < iv.count; j++) {
          if (cstNode(ctx, iv.items[j]).kind == LEX_IDENT) {
            let colId: usize = newNode(NK_IDENT, 1, 1);
            setNodeSpan(ctx, colId, iv.items[j]);
            (colId as AstNode).namePtr = cstTextPtr(ctx, iv.items[j]);
            (colId as AstNode).nameLen = cstTextLen(ctx, iv.items[j]);
            appendChild(colsPtr, colId);
          }
        }
        appendChild(blkPtr, colsPtr);
      } else if (ck == CST_R_TABLE_ROW) {
        let rowPtr: usize = newNode(NK_ARRAY_LIT, 1, 1);
        setNodeSpan(ctx, rowPtr, cid);
        let rv: CstVec = cstChildren(ctx, cid);
        for (let j: i32 = 0; j < rv.count; j++) {
          if (cstNode(ctx, rv.items[j]).kind == CST_R_EXPR) {
            appendChild(rowPtr, lowerExprCst(ctx, rv.items[j]));
          }
        }
        appendChild(blkPtr, rowPtr);
      }
    }
    return blkPtr;
  }
  if (k == CST_R_FN_DECL || k == CST_R_METHOD_DECL) {
    return lowerFnDeclCst(ctx, memId);
  }
  if (k == CST_R_ANNOTATED_PROP_DECL || k == CST_R_PROP_DECL) {
    let pv: CstVec = cstChildren(ctx, memId);
    let i: i32 = 0;
    let annList: usize = 0;
    let isUnitProp: bool = false;
    while (i < pv.count && cstNode(ctx, pv.items[i]).kind == CST_R_ANNOTATION) {
      let ap: usize = lowerAnnotationCst(ctx, pv.items[i]);
      if (ap != 0) {
        let an: AstNode = ap as AstNode;
        if (an.nameLen == 4 && load<u8>(an.namePtr) == 117 && load<u8>(an.namePtr + 1) == 110 && load<u8>(an.namePtr + 2) == 105 && load<u8>(an.namePtr + 3) == 116) {
          isUnitProp = true;
        }
        an.next = annList;
        annList = ap;
      }
      i += 1;
    }
    if (i >= pv.count) return 0;
    if (i + 1 < pv.count && cstNode(ctx, pv.items[i + 1]).kind == LEX_IDENT) i += 1;
    let nameId: i32 = pv.items[i];
    let propPtr: usize = newNode(NK_PROP, 1, 1);
    setNodeSpan(ctx, propPtr, memId);
    let pr: AstNode = propPtr as AstNode;
    if (cstNode(ctx, nameId).kind == LEX_STR) {
      let lenOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      pr.namePtr = cstUnquote(ctx, nameId, lenOut);
      pr.nameLen = lenOut[0];
    } else {
      pr.namePtr = cstTextPtr(ctx, nameId);
      pr.nameLen = cstTextLen(ctx, nameId);
    }
    if (annList != 0) pr.extra = annList;
    if (isUnitProp) pr.intVal = 1;
    i += 1;
    while (i < pv.count) {
      let cid: i32 = pv.items[i];
      let ck: i32 = cstNode(ctx, cid).kind;
      if (ck == CST_R_TYPE_REF) {
        pr.typeNode = lowerTypeRefCst(ctx, cid);
      } else if (ck == CST_R_RECORD_LIT) {
        if (pr.typeNode == 0 && recordLitUsesEq(ctx, cid)) {
          let blkPtr: usize = newNode(NK_SYM_BLOCK, 1, 1);
          setNodeSpan(ctx, blkPtr, memId);
          let blk: AstNode = blkPtr as AstNode;
          blk.namePtr = pr.namePtr;
          blk.nameLen = pr.nameLen;
          let rv: CstVec = cstChildren(ctx, cid);
          for (let ri: i32 = 0; ri < rv.count; ri++) {
            let rcid: i32 = rv.items[ri];
            if (cstNode(ctx, rcid).kind == CST_R_RECORD_ITEM) {
              let iv: CstVec = cstChildren(ctx, rcid);
              if (iv.count >= 3) {
                let idNode: usize = newNode(NK_IDENT, 1, 1);
                setNodeSpan(ctx, idNode, iv.items[0]);
                (idNode as AstNode).namePtr = cstTextPtr(ctx, iv.items[0]);
                (idNode as AstNode).nameLen = cstTextLen(ctx, iv.items[0]);
                let aPtr: usize = newNode(NK_ASSIGN, 1, 1);
                setNodeSpan(ctx, aPtr, rcid);
                let an: AstNode = aPtr as AstNode;
                an.op = TK_EQ;
                an.left = idNode;
                an.right = lowerExprCst(ctx, iv.items[2]);
                appendChild(blkPtr, aPtr);
              }
            }
          }
          return blkPtr;
        }
        pr.right = lowerRecordLitCst(ctx, cid);
      } else if (ck == CST_R_EXPR) {
        pr.right = lowerExprCst(ctx, cid);
      }
      i += 1;
    }
    return propPtr;
  }
  return 0;
}

@unsafe
function lowerRecordBodyInto(ctx: CstCtx, bodyId: i32, targetPtr: usize): void {
  let bv: CstVec = cstChildren(ctx, bodyId);
  for (let i: i32 = 0; i < bv.count; i++) {
    let mid: i32 = bv.items[i];
    if (cstNode(ctx, mid).kind == CST_R_RECORD_MEMBER) {
      let mv: CstVec = cstChildren(ctx, mid);
      if (mv.count > 0) {
        let childAst: usize = lowerPropOrSymMember(ctx, mv.items[0]);
        if (childAst != 0) appendChild(targetPtr, childAst);
      }
    }
  }
}

@unsafe
function lowerPrefixDeclCst(ctx: CstCtx, id: i32): usize {
  let cv: CstVec = cstChildren(ctx, id);
  // [ ident("prefix"), ident, "=", str_lit, ";"? ]
  if (cv.count < 4) return 0;
  let p: usize = newNode(NK_PREFIX, 1, 1);
  setNodeSpan(ctx, p, id);
  let n: AstNode = p as AstNode;
  n.namePtr = cstTextPtr(ctx, cv.items[1]);
  n.nameLen = cstTextLen(ctx, cv.items[1]);
  let lenOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  n.extPtr = cstUnquote(ctx, cv.items[3], lenOut);
  n.extLen = lenOut[0];
  return p;
}

@unsafe
function lowerCompClauseCst(ctx: CstCtx, compId: i32): usize {
  let cv: CstVec = cstChildren(ctx, compId);
  // [ expr, "for", ident, "in", expr, ("if", expr)? ]
  let cp: usize = newNode(NK_COMP, 1, 1);
  setNodeSpan(ctx, cp, compId);
  if (cv.count >= 5) {
    let cn: AstNode = cp as AstNode;
    cn.left = lowerExprCst(ctx, cv.items[0]);
    cn.namePtr = cstTextPtr(ctx, cv.items[2]);
    cn.nameLen = cstTextLen(ctx, cv.items[2]);
    cn.right = lowerExprCst(ctx, cv.items[4]);
    if (cv.count >= 7) {
      cn.extra = lowerExprCst(ctx, cv.items[6]);
    }
  }
  return cp;
}

@unsafe
function lowerArrayLitCst(ctx: CstCtx, arrId: i32): usize {
  let cv: CstVec = cstChildren(ctx, arrId);
  // Check for comprehension `[ expr for x in xs ]`
  for (let i: i32 = 0; i < cv.count; i++) {
    if (cstNode(ctx, cv.items[i]).kind == CST_R_COMP_CLAUSE) {
      return lowerCompClauseCst(ctx, cv.items[i]);
    }
  }
  let arrPtr: usize = newNode(NK_ARRAY_LIT, 1, 1);
  setNodeSpan(ctx, arrPtr, arrId);
  for (let i: i32 = 0; i < cv.count; i++) {
    let cid: i32 = cv.items[i];
    if (cstNode(ctx, cid).kind == CST_R_ARRAY_ELEM) {
      let ev: CstVec = cstChildren(ctx, cid);
      if (ev.count == 2 && cstLitEq(ctx, ev.items[0], "..." as usize)) {
        let sp: usize = newNode(NK_SPREAD, 1, 1);
        setNodeSpan(ctx, sp, cid);
        (sp as AstNode).left = lowerExprCst(ctx, ev.items[1]);
        appendChild(arrPtr, sp);
      } else if (ev.count >= 1 && cstNode(ctx, ev.items[0]).kind == CST_R_EXPR) {
        appendChild(arrPtr, lowerExprCst(ctx, ev.items[0]));
      }
    }
  }
  return arrPtr;
}

@unsafe
function lowerRecordLitCst(ctx: CstCtx, recId: i32): usize {
  let cv: CstVec = cstChildren(ctx, recId);
  let recPtr: usize = newNode(NK_RECORD_LIT, 1, 1);
  setNodeSpan(ctx, recPtr, recId);
  let rec: AstNode = recPtr as AstNode;
  let i: i32 = 0;
  if (i < cv.count && (cstNode(ctx, cv.items[i]).kind == CST_R_TYPE_REF)) {
    let tr: usize = lowerTypeRefCst(ctx, cv.items[i]);
    let trN: AstNode = tr as AstNode;
    let idNode: usize = newNode(NK_IDENT, 1, 1);
    setNodeSpan(ctx, idNode, cv.items[i]);
    (idNode as AstNode).namePtr = trN.namePtr;
    (idNode as AstNode).nameLen = trN.nameLen;
    rec.left = idNode;
    rec.extra = trN.firstChild;
    i += 1;
  } else if (i < cv.count && cstNode(ctx, cv.items[i]).firstChild < 0 && cstNode(ctx, cv.items[i]).kind == LEX_IDENT) {
    let idNode: usize = newNode(NK_IDENT, 1, 1);
    setNodeSpan(ctx, idNode, cv.items[i]);
    (idNode as AstNode).namePtr = cstTextPtr(ctx, cv.items[i]);
    (idNode as AstNode).nameLen = cstTextLen(ctx, cv.items[i]);
    rec.left = idNode;
    i += 1;
    if (i < cv.count && cstLitEq(ctx, cv.items[i], "<" as usize)) {
      i += 1;
      if (i < cv.count && cstNode(ctx, cv.items[i]).kind == CST_R_TYPE_REF) {
        rec.extra = lowerTypeRefCst(ctx, cv.items[i]);
        i += 1;
      }
      if (i < cv.count && cstLitEq(ctx, cv.items[i], ">" as usize)) i += 1;
    }
  }
  while (i < cv.count) {
    let cid: i32 = cv.items[i];
    if (cstNode(ctx, cid).kind == CST_R_RECORD_ITEM) {
      let iv: CstVec = cstChildren(ctx, cid);
      if (iv.count >= 2 && cstLitEq(ctx, iv.items[0], "..." as usize)) {
        let sp: usize = newNode(NK_SPREAD, 1, 1);
        setNodeSpan(ctx, sp, cid);
        (sp as AstNode).left = lowerExprCst(ctx, iv.items[1]);
        appendChild(recPtr, sp);
      } else if (iv.count >= 3) {
        let kId: i32 = iv.items[0];
        let pPtr: usize = newNode(NK_PROP, 1, 1);
        setNodeSpan(ctx, pPtr, cid);
        let pn: AstNode = pPtr as AstNode;
        if (cstNode(ctx, kId).kind == LEX_STR) {
          let lenOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
          pn.namePtr = cstUnquote(ctx, kId, lenOut);
          pn.nameLen = lenOut[0];
        } else {
          pn.namePtr = cstTextPtr(ctx, kId);
          pn.nameLen = cstTextLen(ctx, kId);
        }
        pn.right = lowerExprCst(ctx, iv.items[2]);
        appendChild(recPtr, pPtr);
      }
    }
    i += 1;
  }
  return recPtr;
}

@unsafe
function isSpacedQtyCall(exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n: AstNode = exprPtr as AstNode;
  if (n.kind != NK_CALL || n.intVal != 1 || n.left == 0 || n.firstChild == 0) return false;
  let cal: AstNode = n.left as AstNode;
  if (cal.kind != NK_IDENT || cal.nameLen != 5 || !sliceEq(cal.namePtr, 5, "__qty" as usize, 5)) return false;
  let unitPtr: usize = (n.firstChild as AstNode).next;
  return unitPtr != 0 && (unitPtr as AstNode).kind == NK_STR;
}

@unsafe
function splitTrailingSpacedQty(exprPtr: usize, outExprPtr: usize): usize {
  store<usize>(outExprPtr, exprPtr);
  if (exprPtr == 0) return 0;
  if (isSpacedQtyCall(exprPtr)) {
    let qn: AstNode = exprPtr as AstNode;
    let valNode: usize = qn.firstChild;
    let unitPtr: usize = (valNode as AstNode).next;
    let unitStr: AstNode = unitPtr as AstNode;
    (valNode as AstNode).next = 0;
    let idNode: usize = newNode(NK_IDENT, unitStr.line, unitStr.col);
    let idn: AstNode = idNode as AstNode;
    idn.endLine = unitStr.endLine;
    idn.endCol = unitStr.endCol;
    idn.namePtr = unitStr.namePtr;
    idn.nameLen = unitStr.nameLen;
    store<usize>(outExprPtr, valNode);
    return idNode;
  }
  let n: AstNode = exprPtr as AstNode;
  if (n.kind == NK_RANGE || n.kind == NK_BINARY) {
    let idNode: usize = splitTrailingSpacedQty(n.right, outExprPtr);
    if (idNode != 0) {
      n.right = load<usize>(outExprPtr);
      store<usize>(outExprPtr, exprPtr);
      return idNode;
    }
    store<usize>(outExprPtr, exprPtr);
    return 0;
  }
  if (n.kind == NK_UNARY) {
    let idNode: usize = splitTrailingSpacedQty(n.left, outExprPtr);
    if (idNode != 0) {
      n.left = load<usize>(outExprPtr);
      store<usize>(outExprPtr, exprPtr);
      return idNode;
    }
    store<usize>(outExprPtr, exprPtr);
    return 0;
  }
  return 0;
}

@unsafe
function appendGraphQueryClause(qPtr: usize, exprPtr: usize, hasOuterIn: bool): usize {
  if (exprPtr == 0) return 0;
  let n: AstNode = exprPtr as AstNode;
  if (n.kind == NK_BINARY && n.op == TK_IN && n.left != 0) {
    let ln: AstNode = n.left as AstNode;
    if (ln.kind == NK_BINARY && ln.op == TK_IN) {
      let nextId: usize = appendGraphQueryClause(qPtr, n.left, true);
      if (nextId != 0) n.left = nextId;
    }
  }
  let detachedId: usize = 0;
  if (hasOuterIn && n.kind == NK_BINARY && n.op == TK_IN && n.right != 0) {
    let rhsBox: usize = scratchAlloc(8);
    detachedId = splitTrailingSpacedQty(n.right, rhsBox);
    if (detachedId != 0) n.right = load<usize>(rhsBox);
  }
  let cl: usize = newNode(NK_PROP, 1, 1);
  (cl as AstNode).op = 6;
  (cl as AstNode).left = exprPtr;
  appendChild(qPtr, cl);
  return detachedId;
}

@unsafe
function lowerGraphQueryCst(ctx: CstCtx, gqId: i32): usize {
  let cv: CstVec = cstChildren(ctx, gqId);
  if (cv.count == 0) return 0;
  let headIdx: i32 = 0;
  if (cstLitEq(ctx, cv.items[0], "graph" as usize) && cv.count >= 2) headIdx = 1;
  let headId: i32 = cv.items[headIdx];
  // Check if `query { ... }`
  if (cstLitEq(ctx, headId, "query" as usize) || cstLitEq(ctx, headId, "استعلام" as usize)) {
    let qPtr: usize = newNode(NK_QUERY, 1, 1);
    setNodeSpan(ctx, qPtr, gqId);
    (qPtr as AstNode).intVal = 1;
    let i: i32 = 2; // skip `{`
    while (i < cv.count) {
      let cid: i32 = cv.items[i];
      if (cstLitEq(ctx, cid, "}" as usize)) break;
      if (cstTokIs(ctx, cid, TOK_KW_WHERE) && i + 1 < cv.count && cstNode(ctx, cv.items[i + 1]).kind == CST_R_EXPR) {
        let cl: usize = newNode(NK_PROP, 1, 1);
        (cl as AstNode).op = 1;
        (cl as AstNode).left = lowerExprCst(ctx, cv.items[i + 1]);
        appendChild(qPtr, cl);
        i += 2;
        continue;
      }
      if (cstTokIs(ctx, cid, TOK_KW_SELECT) && i + 1 < cv.count && cstNode(ctx, cv.items[i + 1]).kind == CST_R_EXPR) {
        (qPtr as AstNode).right = lowerExprCst(ctx, cv.items[i + 1]);
        i += 2;
        continue;
      }
      if (cstNode(ctx, cid).kind == CST_R_EXPR) {
        appendGraphQueryClause(qPtr, lowerExprCst(ctx, cid), false);
      }
      i += 1;
    }
    return qPtr;
  }

  // Disambiguate `Point { x: 1, y: 2 }` (record_lit) vs `match { ... }` graph query:
  // If children inside `{ ... }` are `ident ":" expr` pairs (no `->` or `-` or `(`), lower as NK_RECORD_LIT!
  let isRecord: bool = true;
  let hasArrowOrParen: bool = false;
  for (let k: i32 = 2; k < cv.count; k++) {
    let cid: i32 = cv.items[k];
    if (cstLitEq(ctx, cid, "->" as usize) || cstLitEq(ctx, cid, "-" as usize) || cstLitEq(ctx, cid, "(" as usize) || cstLitEq(ctx, cid, "[" as usize)) {
      hasArrowOrParen = true;
      isRecord = false;
      break;
    }
  }
  if (isRecord && !hasArrowOrParen) {
    let recPtr: usize = newNode(NK_RECORD_LIT, 1, 1);
    setNodeSpan(ctx, recPtr, gqId);
    let idNode: usize = newNode(NK_IDENT, 1, 1);
    setNodeSpan(ctx, idNode, headId);
    (idNode as AstNode).namePtr = cstTextPtr(ctx, headId);
    (idNode as AstNode).nameLen = cstTextLen(ctx, headId);
    (recPtr as AstNode).left = idNode;
    let i: i32 = 2;
    while (i < cv.count) {
      let cid: i32 = cv.items[i];
      if (cstLitEq(ctx, cid, "}" as usize)) break;
      if (i + 2 < cv.count && (cstLitEq(ctx, cv.items[i + 1], ":" as usize) || cstLitEq(ctx, cv.items[i + 1], "=" as usize))) {
        let pPtr: usize = newNode(NK_PROP, 1, 1);
        setNodeSpan(ctx, pPtr, cid);
        let pn: AstNode = pPtr as AstNode;
        pn.namePtr = cstTextPtr(ctx, cid);
        pn.nameLen = cstTextLen(ctx, cid);
        let valId: i32 = cv.items[i + 2];
        if (cstNode(ctx, valId).kind == CST_R_EXPR) {
          pn.right = lowerExprCst(ctx, valId);
        } else if (cstNode(ctx, valId).kind == LEX_IDENT) {
          let vn: usize = newNode(NK_IDENT, 1, 1);
          setNodeSpan(ctx, vn, valId);
          (vn as AstNode).namePtr = cstTextPtr(ctx, valId);
          (vn as AstNode).nameLen = cstTextLen(ctx, valId);
          pn.right = vn;
        }
        appendChild(recPtr, pPtr);
        i += 3;
        continue;
      }
      i += 1;
    }
    return recPtr;
  }

  let gqPtr: usize = newNode(NK_QUERY, 1, 1);
  setNodeSpan(ctx, gqPtr, gqId);
  (gqPtr as AstNode).intVal = 1;
  return gqPtr;
}

@unsafe
function lowerFromQueryCst(ctx: CstCtx, fqId: i32): usize {
  let cv: CstVec = cstChildren(ctx, fqId);
  let qPtr: usize = newNode(NK_QUERY, 1, 1);
  setNodeSpan(ctx, qPtr, fqId);
  if (cv.count >= 4) {
    let qn: AstNode = qPtr as AstNode;
    qn.namePtr = cstTextPtr(ctx, cv.items[1]);
    qn.nameLen = cstTextLen(ctx, cv.items[1]);
    qn.left = lowerExprCst(ctx, cv.items[3]);
  }
  for (let i: i32 = 4; i < cv.count; i++) {
    let cid: i32 = cv.items[i];
    if (cstNode(ctx, cid).kind == CST_R_FROM_CLAUSE) {
      let fv: CstVec = cstChildren(ctx, cid);
      if (fv.count == 0) continue;
      let kw: i32 = fv.items[0];
      if (cstTokIs(ctx, kw, TOK_KW_WHERE) && fv.count >= 2) {
        let cl: usize = newNode(NK_PROP, 1, 1);
        (cl as AstNode).op = 1;
        (cl as AstNode).left = lowerExprCst(ctx, fv.items[1]);
        appendChild(qPtr, cl);
      } else if (cstTokIs(ctx, kw, TOK_KW_LET) && fv.count >= 4) {
        let cl: usize = newNode(NK_PROP, 1, 1);
        let cn: AstNode = cl as AstNode;
        cn.op = 7;
        cn.namePtr = cstTextPtr(ctx, fv.items[1]);
        cn.nameLen = cstTextLen(ctx, fv.items[1]);
        cn.left = lowerExprCst(ctx, fv.items[3]);
        appendChild(qPtr, cl);
      } else if (cstTokIs(ctx, kw, TOK_KW_FROM) && fv.count >= 4) {
        let cl: usize = newNode(NK_PROP, 1, 1);
        let cn: AstNode = cl as AstNode;
        cn.op = 6;
        cn.namePtr = cstTextPtr(ctx, fv.items[1]);
        cn.nameLen = cstTextLen(ctx, fv.items[1]);
        cn.left = lowerExprCst(ctx, fv.items[3]);
        appendChild(qPtr, cl);
      } else if (cstTokIs(ctx, kw, TOK_KW_JOIN) && fv.count >= 6) {
        let cl: usize = newNode(NK_PROP, 1, 1);
        let cn: AstNode = cl as AstNode;
        cn.op = 2;
        cn.namePtr = cstTextPtr(ctx, fv.items[1]);
        cn.nameLen = cstTextLen(ctx, fv.items[1]);
        cn.left = lowerExprCst(ctx, fv.items[3]);
        cn.right = lowerExprCst(ctx, fv.items[5]);
        appendChild(qPtr, cl);
      } else if (cstTokIs(ctx, kw, TOK_KW_JOIN) && fv.count == 2) {
        let je: usize = lowerExprCst(ctx, fv.items[1]);
        if (je != 0 && (je as AstNode).kind == NK_BINARY && (je as AstNode).op == TK_IN) {
          let jl: AstNode = ((je as AstNode).left) as AstNode;
          if (jl.kind == NK_IDENT) {
            let cl: usize = newNode(NK_PROP, 1, 1);
            let cn: AstNode = cl as AstNode;
            cn.op = 2;
            cn.namePtr = jl.namePtr;
            cn.nameLen = jl.nameLen;
            cn.left = (je as AstNode).right;
            if (i + 1 < cv.count && cstNode(ctx, cv.items[i + 1]).kind == CST_R_FROM_CLAUSE) {
              let nv: CstVec = cstChildren(ctx, cv.items[i + 1]);
              if (nv.count >= 2 && (cstLitEq(ctx, nv.items[0], "on" as usize) || cstLitEq(ctx, nv.items[0], "على" as usize))) {
                cn.right = lowerExprCst(ctx, nv.items[1]);
                i += 1;
              }
            }
            appendChild(qPtr, cl);
          }
        }
      } else if ((cstLitEq(ctx, kw, "optional" as usize) || cstLitEq(ctx, kw, "اختياري" as usize)) && fv.count >= 7 && cstTokIs(ctx, fv.items[1], TOK_KW_JOIN)) {
        let cl: usize = newNode(NK_PROP, 1, 1);
        let cn: AstNode = cl as AstNode;
        cn.op = 8;
        cn.namePtr = cstTextPtr(ctx, fv.items[2]);
        cn.nameLen = cstTextLen(ctx, fv.items[2]);
        cn.left = lowerExprCst(ctx, fv.items[4]);
        cn.right = lowerExprCst(ctx, fv.items[6]);
        appendChild(qPtr, cl);
      } else if ((cstLitEq(ctx, kw, "order" as usize) || cstLitEq(ctx, kw, "رتب" as usize)) && fv.count >= 3) {
        let cl: usize = newNode(NK_PROP, 1, 1);
        let cn: AstNode = cl as AstNode;
        cn.op = 4;
        cn.left = lowerExprCst(ctx, fv.items[2]);
        if (fv.count >= 4 && (cstLitEq(ctx, fv.items[3], "desc" as usize) || cstLitEq(ctx, fv.items[3], "descending" as usize) || cstLitEq(ctx, fv.items[3], "تنازلي" as usize))) cn.intVal = 1;
        appendChild(qPtr, cl);
      } else if ((cstLitEq(ctx, kw, "group" as usize) || cstLitEq(ctx, kw, "جمع" as usize) || cstLitEq(ctx, kw, "جمّع" as usize)) && fv.count >= 3) {
        let cl: usize = newNode(NK_PROP, 1, 1);
        let cn: AstNode = cl as AstNode;
        cn.op = 3;
        cn.left = lowerExprCst(ctx, fv.items[2]);
        if (fv.count >= 5 && cstTokIs(ctx, fv.items[3], TOK_KW_INTO)) {
          cn.namePtr = cstTextPtr(ctx, fv.items[4]);
          cn.nameLen = cstTextLen(ctx, fv.items[4]);
        }
        appendChild(qPtr, cl);
      } else if ((cstLitEq(ctx, kw, "having" as usize) || cstLitEq(ctx, kw, "بشرط" as usize)) && fv.count >= 2) {
        let cl: usize = newNode(NK_PROP, 1, 1);
        (cl as AstNode).op = 9;
        (cl as AstNode).left = lowerExprCst(ctx, fv.items[1]);
        appendChild(qPtr, cl);
      } else if ((cstLitEq(ctx, kw, "offset" as usize) || cstLitEq(ctx, kw, "تخطى" as usize)) && fv.count >= 2) {
        let cl: usize = newNode(NK_PROP, 1, 1);
        (cl as AstNode).op = 10;
        (cl as AstNode).left = lowerExprCst(ctx, fv.items[1]);
        appendChild(qPtr, cl);
      } else if ((cstLitEq(ctx, kw, "limit" as usize) || cstLitEq(ctx, kw, "حد" as usize)) && fv.count >= 2) {
        let cl: usize = newNode(NK_PROP, 1, 1);
        (cl as AstNode).op = 5;
        (cl as AstNode).left = lowerExprCst(ctx, fv.items[1]);
        appendChild(qPtr, cl);
      } else if (cstTokIs(ctx, kw, TOK_KW_SELECT) && fv.count >= 2) {
        if (fv.count >= 3 && cstTokIs(ctx, fv.items[1], TOK_KW_DISTINCT)) {
          (qPtr as AstNode).intVal = 2;
          (qPtr as AstNode).right = lowerExprCst(ctx, fv.items[2]);
        } else {
          (qPtr as AstNode).right = lowerExprCst(ctx, fv.items[1]);
        }
      }
    }
  }
  return qPtr;
}

@unsafe
function makeMsxIdent(namePtr: usize, nameLen: i32): usize {
  let id: usize = newNode(NK_IDENT, 1, 1);
  (id as AstNode).namePtr = namePtr;
  (id as AstNode).nameLen = nameLen;
  return id;
}

@unsafe
function makeMsxCall3(fnPtr: usize, fnLen: i32, a: usize, b: usize, c: usize, arity: i32): usize {
  let cp: usize = newNode(NK_CALL, 1, 1);
  (cp as AstNode).left = makeMsxIdent(fnPtr, fnLen);
  if (arity >= 1) appendChild(cp, a);
  if (arity >= 2) appendChild(cp, b);
  if (arity >= 3) appendChild(cp, c);
  return cp;
}

@unsafe
function lowerMsxElemCst(ctx: CstCtx, msxId: i32): usize {
  let cv: CstVec = cstChildren(ctx, msxId);
  let isFrag: bool = cv.count > 0 && cstLitEq(ctx, cv.items[0], "<>" as usize);

  let propKeys: usize = scratchAlloc(128 * 8);
  let propKeyLens: usize = scratchAlloc(128 * 4);
  let propVals: usize = scratchAlloc(128 * 8);
  let propCount: i32 = 0;

  let childNodes: usize = scratchAlloc(256 * 8);
  let childCount: i32 = 0;

  for (let i: i32 = 0; i < cv.count; i++) {
    let cid: i32 = cv.items[i];
    let ck: i32 = cstNode(ctx, cid).kind;
    if (ck == CST_R_MSX_ATTR) {
      let av: CstVec = cstChildren(ctx, cid);
      if (av.count >= 1 && propCount < 128) {
        let valExpr: usize = 0;
        if (av.count >= 3 && cstNode(ctx, av.items[2]).kind == LEX_STR) {
          let lenOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
          let sn: usize = newNode(NK_STR, 1, 1);
          (sn as AstNode).namePtr = cstUnquote(ctx, av.items[2], lenOut);
          (sn as AstNode).nameLen = lenOut[0];
          valExpr = sn;
        } else if (av.count >= 4 && cstNode(ctx, av.items[3]).kind == CST_R_EXPR) {
          valExpr = lowerExprCst(ctx, av.items[3]);
        } else {
          let sn: usize = newNode(NK_STR, 1, 1);
          (sn as AstNode).namePtr = "true" as usize;
          (sn as AstNode).nameLen = 4;
          valExpr = sn;
        }
        store<usize>(propKeys + ((propCount * 8) as usize), cstTextPtr(ctx, av.items[0]));
        store<i32>(propKeyLens + ((propCount * 4) as usize), cstTextLen(ctx, av.items[0]));
        store<usize>(propVals + ((propCount * 8) as usize), valExpr);
        propCount += 1;
      }
    } else if (ck == CST_R_MSX_CHILD) {
      let chv: CstVec = cstChildren(ctx, cid);
      let cNode: usize = 0;
      if (chv.count == 1 && cstNode(ctx, chv.items[0]).kind == CST_R_MSX_ELEM) {
        cNode = lowerMsxElemCst(ctx, chv.items[0]);
      } else if (chv.count >= 3 && cstNode(ctx, chv.items[1]).kind == CST_R_EXPR) {
        cNode = lowerExprCst(ctx, chv.items[1]);
      } else if (chv.count == 1 && cstNode(ctx, chv.items[0]).kind == LEX_STR) {
        let lenOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
        let sn: usize = newNode(NK_STR, 1, 1);
        (sn as AstNode).namePtr = cstUnquote(ctx, chv.items[0], lenOut);
        (sn as AstNode).nameLen = lenOut[0];
        cNode = makeMsxCall3("msxText" as usize, 7, sn, 0, 0, 1);
      }
      if (cNode != 0 && childCount < 256) {
        store<usize>(childNodes + ((childCount * 8) as usize), cNode);
        childCount += 1;
      }
    }
  }

  let childrenList: usize = newNode(NK_INT, 1, 1);
  let ci: i32 = childCount - 1;
  while (ci >= 0) {
    let cn: usize = load<usize>(childNodes + ((ci * 8) as usize));
    childrenList = makeMsxCall3("msxChild" as usize, 8, cn, childrenList, 0, 2);
    ci -= 1;
  }

  if (isFrag) {
    let fragCall: usize = makeMsxCall3("msxFragment" as usize, 11, childrenList, 0, 0, 1);
    setNodeSpan(ctx, fragCall, msxId);
    return fragCall;
  }

  let propsList: usize = newNode(NK_INT, 1, 1);
  let pi: i32 = propCount - 1;
  while (pi >= 0) {
    let ks: usize = newNode(NK_STR, 1, 1);
    (ks as AstNode).namePtr = load<usize>(propKeys + ((pi * 8) as usize));
    (ks as AstNode).nameLen = load<i32>(propKeyLens + ((pi * 4) as usize));
    let ve: usize = load<usize>(propVals + ((pi * 8) as usize));
    propsList = makeMsxCall3("msxProp" as usize, 7, ks, ve, propsList, 3);
    pi -= 1;
  }

  let tagPtr: usize = 0;
  let tagLen: i32 = 0;
  if (cv.count >= 2) {
    tagPtr = cstTextPtr(ctx, cv.items[1]);
    tagLen = cstTextLen(ctx, cv.items[1]);
  }
  let firstCh: i32 = (load<u8>(tagPtr) as i32) if (tagPtr != 0 && tagLen > 0) else 0;
  let callPtr: usize = 0;
  if (firstCh >= 65 && firstCh <= 90) {
    callPtr = makeMsxCall3(tagPtr, tagLen, propsList, childrenList, 0, 2);
  } else {
    let tagNode: usize = newNode(NK_STR, 1, 1);
    (tagNode as AstNode).namePtr = tagPtr;
    (tagNode as AstNode).nameLen = tagLen;
    callPtr = makeMsxCall3("msx" as usize, 3, tagNode, propsList, childrenList, 3);
  }
  setNodeSpan(ctx, callPtr, msxId);
  return callPtr;
}

@unsafe
function lowerArgListInto(ctx: CstCtx, argListId: i32, callPtr: usize): void {
  let av: CstVec = cstChildren(ctx, argListId);
  for (let j: i32 = 0; j < av.count; j++) {
    let aid: i32 = av.items[j];
    let ak: i32 = cstNode(ctx, aid).kind;
    if (ak == CST_R_EXPR) {
      appendChild(callPtr, lowerExprCst(ctx, aid));
    } else if (ak == CST_R_ARG) {
      let gv: CstVec = cstChildren(ctx, aid);
      if (gv.count == 1 && cstNode(ctx, gv.items[0]).kind == CST_R_EXPR) {
        appendChild(callPtr, lowerExprCst(ctx, gv.items[0]));
      } else if (gv.count >= 3 && cstNode(ctx, gv.items[2]).kind == CST_R_EXPR) {
        let pPtr: usize = newNode(NK_PROP, 1, 1);
        setNodeSpan(ctx, pPtr, aid);
        let pn: AstNode = pPtr as AstNode;
        pn.namePtr = cstTextPtr(ctx, gv.items[0]);
        pn.nameLen = cstTextLen(ctx, gv.items[0]);
        pn.right = lowerExprCst(ctx, gv.items[2]);
        appendChild(callPtr, pPtr);
      }
    }
  }
}

@unsafe
function lowerPatternAtomExprCst(ctx: CstCtx, atomId: i32): usize {
  let av: CstVec = cstChildren(ctx, atomId);
  if (av.count == 0) return newNode(NK_INT, 1, 1);
  let i: i32 = 0;
  let neg: bool = false;
  if (cstLitEq(ctx, av.items[0], "-" as usize) && av.count >= 2) { neg = true; i = 1; }
  let tokId: i32 = av.items[i];
  let tk: i32 = cstNode(ctx, tokId).kind;
  if (tk == LEX_INT) {
    let ip: usize = newNode(NK_INT, 1, 1);
    setNodeSpan(ctx, ip, atomId);
    let v64: i64 = cstParseInt64(ctx, tokId);
    if (neg) v64 = -v64;
    (ip as AstNode).intVal = v64 as i32;
    (ip as AstNode).intVal64 = v64;
    return ip;
  }
  if (tk == LEX_FLOAT) {
    let fp: usize = newNode(NK_FLOAT, 1, 1);
    setNodeSpan(ctx, fp, atomId);
    let fv: f64 = cstParseFloat(ctx, tokId);
    if (neg) fv = -fv;
    (fp as AstNode).floatVal = fv;
    return fp;
  }
  if (tk == LEX_STR) {
    let sp: usize = newNode(NK_STR, 1, 1);
    setNodeSpan(ctx, sp, atomId);
    let lenOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    (sp as AstNode).namePtr = cstUnquote(ctx, tokId, lenOut);
    (sp as AstNode).nameLen = lenOut[0];
    return sp;
  }
  if (cstTokIs(ctx, tokId, TOK_KW_TRUE) || cstTokIs(ctx, tokId, TOK_KW_FALSE)) {
    let bp: usize = newNode(NK_BOOL, 1, 1);
    setNodeSpan(ctx, bp, atomId);
    (bp as AstNode).intVal = 1 if cstTokIs(ctx, tokId, TOK_KW_TRUE) else 0;
    return bp;
  }
  if (tk == CST_R_QNAME) {
    let qv: CstVec = cstChildren(ctx, tokId);
    let qnPtr: usize = newNode(NK_QNAME, 1, 1);
    setNodeSpan(ctx, qnPtr, tokId);
    if (qv.count >= 3) {
      let qn: AstNode = qnPtr as AstNode;
      qn.extPtr = cstTextPtr(ctx, qv.items[0]);
      qn.extLen = cstTextLen(ctx, qv.items[0]);
      qn.namePtr = cstTextPtr(ctx, qv.items[2]);
      qn.nameLen = cstTextLen(ctx, qv.items[2]);
    }
    return qnPtr;
  }
  let idPtr: usize = newNode(NK_IDENT, 1, 1);
  setNodeSpan(ctx, idPtr, tokId);
  (idPtr as AstNode).namePtr = cstTextPtr(ctx, tokId);
  (idPtr as AstNode).nameLen = cstTextLen(ctx, tokId);
  return idPtr;
}

@unsafe
function lowerMatchCst(ctx: CstCtx, id: i32): usize {
  let cv: CstVec = cstChildren(ctx, id);
  let mPtr: usize = newNode(NK_MATCH, 1, 1);
  setNodeSpan(ctx, mPtr, id);
  if (cv.count >= 3 && cstNode(ctx, cv.items[2]).kind == CST_R_EXPR) {
    (mPtr as AstNode).left = lowerExprCst(ctx, cv.items[2]);
  }
  for (let i: i32 = 4; i < cv.count; i++) {
    let cid: i32 = cv.items[i];
    if (cstNode(ctx, cid).kind == CST_R_MATCH_ARM) {
      let av: CstVec = cstChildren(ctx, cid);
      if (av.count == 0) continue;
      let armPtr: usize = newNode(NK_PROP, 1, 1);
      setNodeSpan(ctx, armPtr, cid);
      let arm: AstNode = armPtr as AstNode;
      let p0: i32 = av.items[0];
      let j: i32 = 1;
      if (cstNode(ctx, p0).kind == LEX_INT) {
        arm.intVal = cstParseInt(ctx, p0);
        arm.op = 1;
      } else {
        arm.namePtr = cstTextPtr(ctx, p0);
        arm.nameLen = cstTextLen(ctx, p0);
        if (arm.nameLen == 1 && (load<u8>(arm.namePtr) as i32) == 95) {
          arm.op = 2;
        } else if (j < av.count && cstLitEq(ctx, av.items[j], "(" as usize)) {
          j += 1;
          if (j < av.count && cstNode(ctx, av.items[j]).kind == LEX_IDENT) {
            arm.extPtr = cstTextPtr(ctx, av.items[j]);
            arm.extLen = cstTextLen(ctx, av.items[j]);
            j += 1;
          }
          if (j < av.count && cstLitEq(ctx, av.items[j], ")" as usize)) j += 1;
        }
      }
      while (j < av.count && !cstLitEq(ctx, av.items[j], "=>" as usize)) j += 1;
      if (j + 1 < av.count) {
        let rhsId: i32 = av.items[j + 1];
        let rk: i32 = cstNode(ctx, rhsId).kind;
        if (rk == CST_R_BLOCK || rk == CST_R_RETURN_STMT || rk == CST_R_STMT) {
          arm.right = lowerStmtCst(ctx, rhsId);
        } else if (rk == CST_R_EXPR) {
          arm.right = lowerExprCst(ctx, rhsId);
        }
      }
      appendChild(mPtr, armPtr);
    }
  }
  return mPtr;
}

function isPrimTypeSuffix(ctx: CstCtx, tokId: i32): bool {
  return (
    cstLitEq(ctx, tokId, "i8" as usize) || cstLitEq(ctx, tokId, "i16" as usize) ||
    cstLitEq(ctx, tokId, "i32" as usize) || cstLitEq(ctx, tokId, "i64" as usize) ||
    cstLitEq(ctx, tokId, "u8" as usize) || cstLitEq(ctx, tokId, "u16" as usize) ||
    cstLitEq(ctx, tokId, "u32" as usize) || cstLitEq(ctx, tokId, "u64" as usize) ||
    cstLitEq(ctx, tokId, "f32" as usize) || cstLitEq(ctx, tokId, "f64" as usize) ||
    cstLitEq(ctx, tokId, "f16" as usize) || cstLitEq(ctx, tokId, "bf16" as usize) ||
    cstLitEq(ctx, tokId, "f8e4m3" as usize) || cstLitEq(ctx, tokId, "f8e5m2" as usize) ||
    cstLitEq(ctx, tokId, "usize" as usize) || cstLitEq(ctx, tokId, "isize" as usize)
  );
}

@unsafe
function lowerQtyLitCst(ctx: CstCtx, spanId: i32, nTok: i32, uTok: i32): usize {
  if (isPrimTypeSuffix(ctx, uTok)) {
    let litPtr: usize = 0;
    if (cstNode(ctx, nTok).kind == LEX_FLOAT) {
      litPtr = newNode(NK_FLOAT, 1, 1);
      setNodeSpan(ctx, litPtr, nTok);
      (litPtr as AstNode).floatVal = cstParseFloat(ctx, nTok);
    } else {
      litPtr = newNode(NK_INT, 1, 1);
      setNodeSpan(ctx, litPtr, nTok);
      let v64: i64 = cstParseInt64(ctx, nTok);
      (litPtr as AstNode).intVal = v64 as i32;
      (litPtr as AstNode).intVal64 = v64;
    }
    let tyNode: usize = newNode(NK_IDENT, 1, 1);
    setNodeSpan(ctx, tyNode, uTok);
    (tyNode as AstNode).namePtr = cstTextPtr(ctx, uTok);
    (tyNode as AstNode).nameLen = cstTextLen(ctx, uTok);
    let castPtr: usize = newNode(NK_CAST, 1, 1);
    setNodeSpan(ctx, castPtr, spanId);
    (castPtr as AstNode).left = litPtr;
    (castPtr as AstNode).typeNode = tyNode;
    return castPtr;
  }
  let callPtr: usize = newNode(NK_CALL, 1, 1);
  setNodeSpan(ctx, callPtr, spanId);
  let fnId: usize = newNode(NK_IDENT, 1, 1);
  (fnId as AstNode).namePtr = "__qty" as usize;
  (fnId as AstNode).nameLen = 5;
  (callPtr as AstNode).left = fnId;
  let nk: i32 = cstNode(ctx, nTok).kind;
  if (nk == LEX_FLOAT) {
    let fp: usize = newNode(NK_FLOAT, 1, 1);
    setNodeSpan(ctx, fp, nTok);
    (fp as AstNode).floatVal = cstParseFloat(ctx, nTok);
    appendChild(callPtr, fp);
  } else {
    let ip: usize = newNode(NK_INT, 1, 1);
    setNodeSpan(ctx, ip, nTok);
    let v64: i64 = cstParseInt64(ctx, nTok);
    (ip as AstNode).intVal = v64 as i32;
    (ip as AstNode).intVal64 = v64;
    appendChild(callPtr, ip);
  }
  let sp: usize = newNode(NK_STR, 1, 1);
  setNodeSpan(ctx, sp, uTok);
  (sp as AstNode).namePtr = cstTextPtr(ctx, uTok);
  (sp as AstNode).nameLen = cstTextLen(ctx, uTok);
  appendChild(callPtr, sp);
  // Flag whitespace-separated `<num> <ident>` so `query { ... }` can split fused `var in lo..hi nextVar in ...` clauses.
  if (cstNode(ctx, nTok).end < cstNode(ctx, uTok).start) {
    (callPtr as AstNode).intVal = 1;
  }
  return callPtr;
}

@unsafe
function lowerPrimaryCst(ctx: CstCtx, priId: i32): usize {
  let cv: CstVec = cstChildren(ctx, priId);
  if (cv.count == 0) return newNode(NK_INT, 1, 1);
  let first: i32 = cv.items[0];
  let fk: i32 = cstNode(ctx, first).kind;

  if (fk == CST_R_MSX_ELEM) return lowerMsxElemCst(ctx, first);
  if (fk == CST_R_FROM_QUERY_EXPR) return lowerFromQueryCst(ctx, first);
  if (fk == CST_R_GRAPH_QUERY_EXPR) return lowerGraphQueryCst(ctx, first);
  if (fk == CST_R_ARRAY_LIT) return lowerArrayLitCst(ctx, first);
  if (fk == CST_R_RECORD_LIT) return lowerRecordLitCst(ctx, first);
  if (fk == CST_R_DO_EXPR) {
    let dv: CstVec = cstChildren(ctx, first);
    for (let j: i32 = 0; j < dv.count; j++) {
      if (cstNode(ctx, dv.items[j]).kind == CST_R_EXPR_BLOCK) {
        return lowerIfArmCst(ctx, dv.items[j]);
      }
    }
    return newNode(NK_INT, 1, 1);
  }
  if (fk == CST_R_SWITCH_EXPR) return lowerMatchCst(ctx, first);
  if (fk == CST_R_MACRO_CALL_EXPR) {
    let mv: CstVec = cstChildren(ctx, first);
    let callPtr: usize = newNode(NK_CALL, 1, 1);
    setNodeSpan(ctx, callPtr, first);
    (callPtr as AstNode).op = 2;
    if (mv.count >= 2) {
      let idPtr: usize = newNode(NK_IDENT, 1, 1);
      setNodeSpan(ctx, idPtr, mv.items[1]);
      (idPtr as AstNode).namePtr = cstTextPtr(ctx, mv.items[1]);
      (idPtr as AstNode).nameLen = cstTextLen(ctx, mv.items[1]);
      (callPtr as AstNode).left = idPtr;
    }
    for (let j: i32 = 2; j < mv.count; j++) {
      if (cstNode(ctx, mv.items[j]).kind == CST_R_ARG_LIST) lowerArgListInto(ctx, mv.items[j], callPtr);
    }
    return callPtr;
  }
  if (fk == CST_R_QUOTE_EXPR) {
    let qv: CstVec = cstChildren(ctx, first);
    let callPtr: usize = newNode(NK_CALL, 1, 1);
    setNodeSpan(ctx, callPtr, first);
    let idPtr: usize = newNode(NK_IDENT, 1, 1);
    (idPtr as AstNode).namePtr = "__quote" as usize;
    (idPtr as AstNode).nameLen = 7;
    (callPtr as AstNode).left = idPtr;
    for (let j: i32 = 0; j < qv.count; j++) {
      if (cstNode(ctx, qv.items[j]).kind == CST_R_BLOCK) appendChild(callPtr, lowerBlockCst(ctx, qv.items[j]));
    }
    return callPtr;
  }
  if (fk == CST_R_QNAME) {
    let qv: CstVec = cstChildren(ctx, first);
    let qnPtr: usize = newNode(NK_QNAME, 1, 1);
    setNodeSpan(ctx, qnPtr, first);
    if (qv.count >= 3) {
      let qn: AstNode = qnPtr as AstNode;
      qn.extPtr = cstTextPtr(ctx, qv.items[0]);
      qn.extLen = cstTextLen(ctx, qv.items[0]);
      qn.namePtr = cstTextPtr(ctx, qv.items[2]);
      qn.nameLen = cstTextLen(ctx, qv.items[2]);
    }
    return qnPtr;
  }
  if (fk == CST_R_QTY_LIT) {
    let qv: CstVec = cstChildren(ctx, first);
    if (qv.count >= 2) return lowerQtyLitCst(ctx, first, qv.items[0], qv.items[1]);
    if (qv.count == 1) {
      let nTok: i32 = qv.items[0];
      if (cstNode(ctx, nTok).kind == LEX_FLOAT) {
        let fp: usize = newNode(NK_FLOAT, 1, 1);
        setNodeSpan(ctx, fp, nTok);
        (fp as AstNode).floatVal = cstParseFloat(ctx, nTok);
        return fp;
      }
      let ip: usize = newNode(NK_INT, 1, 1);
      setNodeSpan(ctx, ip, nTok);
      let v64: i64 = cstParseInt64(ctx, nTok);
      (ip as AstNode).intVal = v64 as i32;
      (ip as AstNode).intVal64 = v64;
      return ip;
    }
    return newNode(NK_INT, 1, 1);
  }
  if (cv.count >= 2 && (fk == LEX_FLOAT || fk == LEX_INT) && cstNode(ctx, cv.items[1]).kind == LEX_IDENT) {
    return lowerQtyLitCst(ctx, priId, first, cv.items[1]);
  }
  if (fk == LEX_FLOAT) {
    let fp: usize = newNode(NK_FLOAT, 1, 1);
    setNodeSpan(ctx, fp, first);
    (fp as AstNode).floatVal = cstParseFloat(ctx, first);
    return fp;
  }
  if (fk == LEX_INT) {
    let ip: usize = newNode(NK_INT, 1, 1);
    setNodeSpan(ctx, ip, first);
    let v64: i64 = cstParseInt64(ctx, first);
    (ip as AstNode).intVal = v64 as i32;
    (ip as AstNode).intVal64 = v64;
    return ip;
  }
  if (cv.count >= 2 && fk == LEX_IDENT && cstNode(ctx, cv.items[1]).kind == LEX_STR) {
    let lenOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let fp: usize = newNode(NK_FSTR, 1, 1);
    setNodeSpan(ctx, fp, priId);
    (fp as AstNode).namePtr = cstUnquote(ctx, cv.items[1], lenOut);
    (fp as AstNode).nameLen = lenOut[0];
    return fp;
  }
  if (fk == LEX_STR) {
    let lenOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let sp: usize = newNode(NK_STR, 1, 1);
    setNodeSpan(ctx, sp, first);
    (sp as AstNode).namePtr = cstUnquote(ctx, first, lenOut);
    (sp as AstNode).nameLen = lenOut[0];
    return sp;
  }
  if (cstTokIs(ctx, first, TOK_KW_TRUE)) {
    let bp: usize = newNode(NK_BOOL, 1, 1);
    setNodeSpan(ctx, bp, first);
    (bp as AstNode).intVal = 1;
    return bp;
  }
  if (cstTokIs(ctx, first, TOK_KW_FALSE)) {
    let bp: usize = newNode(NK_BOOL, 1, 1);
    setNodeSpan(ctx, bp, first);
    (bp as AstNode).intVal = 0;
    return bp;
  }
  if (cv.count >= 2 && cstLitEq(ctx, first, "(" as usize) && cstNode(ctx, cv.items[1]).kind == CST_R_EXPR) {
    let hasComma: bool = false;
    for (let j: i32 = 2; j < cv.count; j++) {
      if (cstLitEq(ctx, cv.items[j], "," as usize)) { hasComma = true; break; }
    }
    if (!hasComma) return lowerExprCst(ctx, cv.items[1]);
    let tupPtr: usize = newNode(NK_ARRAY_LIT, 1, 1);
    setNodeSpan(ctx, tupPtr, priId);
    (tupPtr as AstNode).op = 1;
    for (let j: i32 = 1; j < cv.count; j++) {
      if (cstNode(ctx, cv.items[j]).kind == CST_R_EXPR) appendChild(tupPtr, lowerExprCst(ctx, cv.items[j]));
    }
    return tupPtr;
  }
  let idPtr: usize = newNode(NK_IDENT, 1, 1);
  setNodeSpan(ctx, idPtr, first);
  (idPtr as AstNode).namePtr = cstTextPtr(ctx, first);
  (idPtr as AstNode).nameLen = cstTextLen(ctx, first);
  return idPtr;
}

@unsafe
function lowerPostfixCst(ctx: CstCtx, postId: i32): usize {
  let cv: CstVec = cstChildren(ctx, postId);
  if (cv.count == 0) return newNode(NK_INT, 1, 1);
  let expr: usize = lowerPrimaryCst(ctx, cv.items[0]);
  let i: i32 = 1;
  while (i < cv.count) {
    let cid: i32 = cv.items[i];
    if (cstLitEq(ctx, cid, "<" as usize) && i + 2 < cv.count && (cstNode(ctx, cv.items[i + 1]).kind == CST_R_TYPE_REF || cstNode(ctx, cv.items[i + 1]).kind == CST_R_TYPE_ARG)) {
      let tHead: usize = 0;
      let tTail: usize = 0;
      let j: i32 = i + 1;
      while (j < cv.count && !cstLitEq(ctx, cv.items[j], ">" as usize)) {
        let tid: i32 = cv.items[j];
        let tk: i32 = cstNode(ctx, tid).kind;
        let tNode: usize = 0;
        if (tk == CST_R_TYPE_REF) {
          tNode = lowerTypeRefCst(ctx, tid);
        } else if (tk == CST_R_TYPE_ARG) {
          let av: CstVec = cstChildren(ctx, tid);
          if (av.count >= 1) {
            let aId: i32 = av.items[0];
            let ak: i32 = cstNode(ctx, aId).kind;
            if (ak == CST_R_TYPE_REF) {
              tNode = lowerTypeRefCst(ctx, aId);
            } else if (ak == LEX_INT) {
              tNode = newNode(NK_INT, 1, 1);
              setNodeSpan(ctx, tNode, aId);
              let intN: AstNode = tNode as AstNode;
              let v64: i64 = cstParseInt64(ctx, aId);
              intN.intVal = v64 as i32;
              intN.intVal64 = v64;
              intN.namePtr = cstTextPtr(ctx, aId);
              intN.nameLen = cstTextLen(ctx, aId);
            }
          }
        }
        if (tNode != 0) {
          if (tHead == 0) tHead = tNode;
          else (tTail as AstNode).next = tNode;
          tTail = tNode;
        }
        j += 1;
      }
      i = j + 1; // skip `>`
      if (i < cv.count && cstLitEq(ctx, cv.items[i], "(" as usize)) {
        let gCall: usize = newNode(NK_CALL, 1, 1);
        setNodeSpan(ctx, gCall, postId);
        let gc: AstNode = gCall as AstNode;
        gc.left = expr;
        gc.extra = tHead;
        i += 1;
        if (i < cv.count && cstNode(ctx, cv.items[i]).kind == CST_R_ARG_LIST) {
          lowerArgListInto(ctx, cv.items[i], gCall);
          i += 1;
        }
        if (i < cv.count && cstLitEq(ctx, cv.items[i], ")" as usize)) i += 1;
        expr = gCall;
        continue;
      }
      continue;
    }
    if (cstLitEq(ctx, cid, ".(" as usize)) {
      let bCall: usize = newNode(NK_CALL, 1, 1);
      setNodeSpan(ctx, bCall, postId);
      (bCall as AstNode).left = expr;
      (bCall as AstNode).op = 1;
      i += 1;
      if (i < cv.count && cstNode(ctx, cv.items[i]).kind == CST_R_ARG_LIST) {
        lowerArgListInto(ctx, cv.items[i], bCall);
        i += 1;
      }
      if (i < cv.count && cstLitEq(ctx, cv.items[i], ")" as usize)) i += 1;
      expr = bCall;
      continue;
    }
    if (cstLitEq(ctx, cid, "(" as usize)) {
      let callPtr: usize = newNode(NK_CALL, 1, 1);
      setNodeSpan(ctx, callPtr, postId);
      (callPtr as AstNode).left = expr;
      i += 1;
      if (i < cv.count) {
        let ak: i32 = cstNode(ctx, cv.items[i]).kind;
        if (ak == CST_R_COMP_CLAUSE) {
          let cp: usize = lowerCompClauseCst(ctx, cv.items[i]);
          (cp as AstNode).intVal = 1;
          appendChild(callPtr, cp);
          i += 1;
        } else if (ak == CST_R_ARG_LIST) {
          lowerArgListInto(ctx, cv.items[i], callPtr);
          i += 1;
        }
      }
      if (i < cv.count && cstLitEq(ctx, cv.items[i], ")" as usize)) i += 1;
      expr = callPtr;
      continue;
    }
    if (cstLitEq(ctx, cid, "?." as usize) && i + 1 < cv.count) {
      let mId: i32 = cv.items[i + 1];
      let memPtr: usize = newNode(NK_OPT_MEMBER, 1, 1);
      setNodeSpan(ctx, memPtr, mId);
      let mem: AstNode = memPtr as AstNode;
      mem.left = expr;
      if (cstNode(ctx, mId).kind == CST_R_QNAME) {
        let qv: CstVec = cstChildren(ctx, mId);
        if (qv.count >= 3) {
          mem.extPtr = cstTextPtr(ctx, qv.items[0]);
          mem.extLen = cstTextLen(ctx, qv.items[0]);
          mem.namePtr = cstTextPtr(ctx, qv.items[2]);
          mem.nameLen = cstTextLen(ctx, qv.items[2]);
          mem.op = 2;
        }
      } else {
        mem.namePtr = cstTextPtr(ctx, mId);
        mem.nameLen = cstTextLen(ctx, mId);
      }
      expr = memPtr;
      i += 2;
      continue;
    }
    if (cstLitEq(ctx, cid, "." as usize) && i + 1 < cv.count) {
      if (cstLitEq(ctx, cv.items[i + 1], "^" as usize) && i + 2 < cv.count) {
        let mId: i32 = cv.items[i + 2];
        let invPtr: usize = newNode(NK_PATH_INV, 1, 1);
        setNodeSpan(ctx, invPtr, mId);
        let inv: AstNode = invPtr as AstNode;
        inv.left = expr;
        if (cstNode(ctx, mId).kind == CST_R_QNAME) {
          let qv: CstVec = cstChildren(ctx, mId);
          if (qv.count >= 3) {
            inv.extPtr = cstTextPtr(ctx, qv.items[0]);
            inv.extLen = cstTextLen(ctx, qv.items[0]);
            inv.namePtr = cstTextPtr(ctx, qv.items[2]);
            inv.nameLen = cstTextLen(ctx, qv.items[2]);
            inv.op = 2;
          }
        } else {
          inv.namePtr = cstTextPtr(ctx, mId);
          inv.nameLen = cstTextLen(ctx, mId);
        }
        expr = invPtr;
        i += 3;
        continue;
      }
      let mId: i32 = cv.items[i + 1];
      let memPtr: usize = newNode(NK_MEMBER, 1, 1);
      setNodeSpan(ctx, memPtr, mId);
      let mem: AstNode = memPtr as AstNode;
      mem.left = expr;
      if (cstLitEq(ctx, mId, "*" as usize)) {
        mem.namePtr = cstTextPtr(ctx, mId);
        mem.nameLen = 1;
        mem.op = 1;
      } else if (cstNode(ctx, mId).kind == CST_R_QNAME) {
        let qv: CstVec = cstChildren(ctx, mId);
        if (qv.count >= 3) {
          mem.extPtr = cstTextPtr(ctx, qv.items[0]);
          mem.extLen = cstTextLen(ctx, qv.items[0]);
          mem.namePtr = cstTextPtr(ctx, qv.items[2]);
          mem.nameLen = cstTextLen(ctx, qv.items[2]);
          mem.op = 2;
        }
      } else {
        mem.namePtr = cstTextPtr(ctx, mId);
        mem.nameLen = cstTextLen(ctx, mId);
      }
      expr = memPtr;
      i += 2;
      continue;
    }
    if (cstLitEq(ctx, cid, ".." as usize) && i + 1 < cv.count) {
      let mId: i32 = cv.items[i + 1];
      let recPtr: usize = newNode(NK_PATH_REC, 1, 1);
      setNodeSpan(ctx, recPtr, mId);
      let rec: AstNode = recPtr as AstNode;
      rec.left = expr;
      if (cstNode(ctx, mId).kind == CST_R_QNAME) {
        let qv: CstVec = cstChildren(ctx, mId);
        if (qv.count >= 3) {
          rec.extPtr = cstTextPtr(ctx, qv.items[0]);
          rec.extLen = cstTextLen(ctx, qv.items[0]);
          rec.namePtr = cstTextPtr(ctx, qv.items[2]);
          rec.nameLen = cstTextLen(ctx, qv.items[2]);
          rec.op = 2;
        }
      } else {
        rec.namePtr = cstTextPtr(ctx, mId);
        rec.nameLen = cstTextLen(ctx, mId);
      }
      expr = recPtr;
      i += 2;
      continue;
    }
    if (cstLitEq(ctx, cid, "[" as usize)) {
      i += 1;
      if (i < cv.count && cstNode(ctx, cv.items[i]).kind == CST_R_INDEX_ARGS) {
        let iav: CstVec = cstChildren(ctx, cv.items[i]);
        let itemCount: i32 = 0;
        let lastIdxPtr: usize = 0;
        for (let j: i32 = 0; j < iav.count; j++) {
          if (cstNode(ctx, iav.items[j]).kind == CST_R_SLICE_ITEM) {
            let sv: CstVec = cstChildren(ctx, iav.items[j]);
            let hasColon: bool = false;
            let loExpr: usize = 0;
            let hiExpr: usize = 0;
            let stepExpr: usize = 0;
            let k: i32 = 0;
            if (k < sv.count && cstNode(ctx, sv.items[k]).kind == CST_R_EXPR) {
              loExpr = lowerExprCst(ctx, sv.items[k]);
              k += 1;
            }
            if (k < sv.count && cstLitEq(ctx, sv.items[k], ":" as usize)) {
              hasColon = true;
              k += 1;
              if (k < sv.count && cstNode(ctx, sv.items[k]).kind == CST_R_EXPR) {
                hiExpr = lowerExprCst(ctx, sv.items[k]);
                k += 1;
              }
              if (k < sv.count && cstLitEq(ctx, sv.items[k], ":" as usize)) {
                k += 1;
                if (k < sv.count && cstNode(ctx, sv.items[k]).kind == CST_R_EXPR) {
                  stepExpr = lowerExprCst(ctx, sv.items[k]);
                  k += 1;
                }
              }
            }
            if (itemCount == 0 && iav.count == 1) {
              if (hasColon) {
                let slPtr: usize = newNode(NK_SLICE, 1, 1);
                setNodeSpan(ctx, slPtr, cid);
                let sl: AstNode = slPtr as AstNode;
                sl.left = expr;
                sl.right = loExpr;
                sl.extra = hiExpr;
                if (stepExpr != 0) appendChild(slPtr, stepExpr);
                expr = slPtr;
              } else {
                let idxPtr: usize = newNode(NK_INDEX, 1, 1);
                setNodeSpan(ctx, idxPtr, cid);
                let idxN: AstNode = idxPtr as AstNode;
                idxN.left = expr;
                idxN.right = loExpr;
                expr = idxPtr;
              }
              lastIdxPtr = expr;
            } else {
              if (itemCount == 0) {
                let idxPtr: usize = newNode(NK_INDEX, 1, 1);
                setNodeSpan(ctx, idxPtr, cid);
                let idxN: AstNode = idxPtr as AstNode;
                idxN.left = expr;
                if (hasColon) {
                  let rNode: usize = newNode(NK_SLICE, 1, 1);
                  setNodeSpan(ctx, rNode, cid);
                  (rNode as AstNode).right = loExpr;
                  (rNode as AstNode).extra = hiExpr;
                  idxN.right = rNode;
                } else {
                  idxN.right = loExpr;
                }
                expr = idxPtr;
                lastIdxPtr = idxPtr;
              } else if (lastIdxPtr != 0) {
                if (hasColon) {
                  let rNode: usize = newNode(NK_SLICE, 1, 1);
                  setNodeSpan(ctx, rNode, cid);
                  (rNode as AstNode).right = loExpr;
                  (rNode as AstNode).extra = hiExpr;
                  appendChild(lastIdxPtr, rNode);
                } else if (loExpr != 0) {
                  appendChild(lastIdxPtr, loExpr);
                }
              }
            }
            itemCount += 1;
          }
        }
        i += 1;
      }
      if (i < cv.count && cstLitEq(ctx, cv.items[i], "]" as usize)) i += 1;
      continue;
    }
    if (cstTokIs(ctx, cid, TOK_KW_AS) && i + 1 < cv.count) {
      let ty: usize = lowerTypeRefCst(ctx, cv.items[i + 1]);
      let castPtr: usize = newNode(NK_CAST, 1, 1);
      setNodeSpan(ctx, castPtr, cid);
      let castN: AstNode = castPtr as AstNode;
      castN.left = expr;
      castN.typeNode = ty;
      expr = castPtr;
      i += 2;
      continue;
    }
    if (cstLitEq(ctx, cid, "++" as usize) || cstLitEq(ctx, cid, "--" as usize)) {
      let isInc: bool = cstLitEq(ctx, cid, "++" as usize);
      let onePtr: usize = newNode(NK_INT, 1, 1);
      (onePtr as AstNode).intVal = 1;
      let assignPtr: usize = newNode(NK_ASSIGN, 1, 1);
      setNodeSpan(ctx, assignPtr, cid);
      let a: AstNode = assignPtr as AstNode;
      a.op = TK_PLUSEQ if isInc else TK_MINUSEQ;
      a.left = expr;
      a.right = onePtr;
      expr = assignPtr;
      i += 1;
      continue;
    }
    if (cstLitEq(ctx, cid, "?" as usize)) {
      let uPtr: usize = newNode(NK_UNARY, 1, 1);
      setNodeSpan(ctx, uPtr, cid);
      let un: AstNode = uPtr as AstNode;
      un.op = 999;
      un.left = expr;
      expr = uPtr;
      i += 1;
      continue;
    }
    if (cstLitEq(ctx, cid, ".?" as usize)) {
      let qPtr: usize = newNode(NK_UNARY, 1, 1);
      setNodeSpan(ctx, qPtr, cid);
      let qn: AstNode = qPtr as AstNode;
      qn.op = 41; // TK_QUESTION
      qn.left = expr;
      expr = qPtr;
      i += 1;
      continue;
    }
    i += 1;
  }
  return expr;
}

@unsafe
function lowerPowCst(ctx: CstCtx, powId: i32): usize {
  let cv: CstVec = cstChildren(ctx, powId);
  if (cv.count == 0) return newNode(NK_INT, 1, 1);
  let lhs: usize = lowerPostfixCst(ctx, cv.items[0]);
  if (cv.count >= 3) {
    let callPtr: usize = newNode(NK_CALL, 1, 1);
    setNodeSpan(ctx, callPtr, powId);
    let idPtr: usize = newNode(NK_IDENT, 1, 1);
    let isDot: bool = cstLitEq(ctx, cv.items[1], ".**" as usize);
    (idPtr as AstNode).namePtr = ("__bpow" if isDot else "__pow") as usize;
    (idPtr as AstNode).nameLen = 6 if isDot else 5;
    (callPtr as AstNode).left = idPtr;
    appendChild(callPtr, lhs);
    appendChild(callPtr, lowerUnaryCst(ctx, cv.items[2]));
    return callPtr;
  }
  return lhs;
}

@unsafe
function lowerUnaryCst(ctx: CstCtx, unId: i32): usize {
  let cv: CstVec = cstChildren(ctx, unId);
  if (cv.count == 0) return newNode(NK_INT, 1, 1);
  if (cv.count == 1 && cstNode(ctx, cv.items[0]).kind == CST_R_POW_EXPR) {
    return lowerPowCst(ctx, cv.items[0]);
  }
  if (cv.count >= 2) {
    let opId: i32 = cv.items[0];
    if (cstLitEq(ctx, opId, "**" as usize)) {
      let inner: usize = newNode(NK_UNARY, 1, 1);
      setNodeSpan(ctx, inner, unId);
      (inner as AstNode).op = TK_STAR;
      (inner as AstNode).left = lowerUnaryCst(ctx, cv.items[1]);
      let outer: usize = newNode(NK_UNARY, 1, 1);
      setNodeSpan(ctx, outer, unId);
      (outer as AstNode).op = TK_STAR;
      (outer as AstNode).left = inner;
      return outer;
    }
    let op: i32 = 0;
    if (cstLitEq(ctx, opId, "-" as usize)) op = TK_MINUS;
    else if (cstLitEq(ctx, opId, "!" as usize)) op = TK_BANG;
    else if (cstLitEq(ctx, opId, "~" as usize)) op = TK_TILDE;
    else if (cstLitEq(ctx, opId, "*" as usize)) op = TK_STAR;
    else if (cstLitEq(ctx, opId, "&" as usize)) op = TK_AMP;
    let u: usize = newNode(NK_UNARY, 1, 1);
    setNodeSpan(ctx, u, unId);
    let un: AstNode = u as AstNode;
    un.op = op;
    un.left = lowerUnaryCst(ctx, cv.items[1]);
    return u;
  }
  return newNode(NK_INT, 1, 1);
}

@unsafe
function cstBinOpCode(ctx: CstCtx, opId: i32): i32 {
  if (cstLitEq(ctx, opId, "??" as usize)) return TK_QMARK_QMARK;
  if (cstLitEq(ctx, opId, "||" as usize)) return TK_OROR;
  if (cstLitEq(ctx, opId, "&&" as usize)) return TK_ANDAND;
  if (cstLitEq(ctx, opId, "|" as usize)) return TK_PIPE;
  if (cstLitEq(ctx, opId, "^" as usize)) return TK_CARET;
  if (cstLitEq(ctx, opId, "&" as usize)) return TK_AMP;
  if (cstLitEq(ctx, opId, "==" as usize)) return TK_EQEQ;
  if (cstLitEq(ctx, opId, "!=" as usize)) return TK_NEQ;
  if (cstLitEq(ctx, opId, "<=" as usize)) return TK_LTE;
  if (cstLitEq(ctx, opId, ">=" as usize)) return TK_GTE;
  if (cstLitEq(ctx, opId, "<" as usize)) return TK_LT;
  if (cstLitEq(ctx, opId, ">" as usize)) return TK_GT;
  if (cstTokIs(ctx, opId, TOK_KW_IN)) return TK_IN;
  if (cstTokIs(ctx, opId, TOK_KW_IS)) return TK_IS;
  if (cstLitEq(ctx, opId, ".." as usize)) return TK_DOTDOT;
  if (cstLitEq(ctx, opId, "<<" as usize)) return TK_SHL;
  if (cstLitEq(ctx, opId, ">>" as usize)) return TK_SHR;
  if (cstLitEq(ctx, opId, "+" as usize) || cstLitEq(ctx, opId, ".+" as usize)) return TK_PLUS;
  if (cstLitEq(ctx, opId, "-" as usize) || cstLitEq(ctx, opId, ".-" as usize)) return TK_MINUS;
  if (cstLitEq(ctx, opId, "*" as usize) || cstLitEq(ctx, opId, ".*" as usize)) return TK_STAR;
  if (cstLitEq(ctx, opId, "@" as usize)) return TK_AT;
  if (cstLitEq(ctx, opId, "/" as usize) || cstLitEq(ctx, opId, "./" as usize)) return TK_SLASH;
  if (cstLitEq(ctx, opId, "%" as usize)) return TK_PERCENT;
  return 0;
}

@unsafe
function lowerBinLevelCst(ctx: CstCtx, id: i32): usize {
  let k: i32 = cstNode(ctx, id).kind;
  if (k == CST_R_UNARY_EXPR) return lowerUnaryCst(ctx, id);
  if (k == CST_R_POSTFIX_EXPR) return lowerPostfixCst(ctx, id);
  if (k == CST_R_PRIMARY_EXPR) return lowerPrimaryCst(ctx, id);
  let cv: CstVec = cstChildren(ctx, id);
  if (cv.count == 0) return newNode(NK_INT, 1, 1);

  if (k == CST_R_COALESCE_EXPR) {
    let acc: usize = lowerBinLevelCst(ctx, cv.items[0]);
    let i: i32 = 1;
    while (i + 1 < cv.count) {
      let cPtr: usize = newNode(NK_COALESCE, 1, 1);
      setNodeSpan(ctx, cPtr, cv.items[i]);
      (cPtr as AstNode).left = acc;
      (cPtr as AstNode).right = lowerBinLevelCst(ctx, cv.items[i + 1]);
      acc = cPtr;
      i += 2;
    }
    return acc;
  }

  if (k == CST_R_RANGE_EXPR) {
    let acc: usize = lowerBinLevelCst(ctx, cv.items[0]);
    if (cv.count >= 3 && cstLitEq(ctx, cv.items[1], ".." as usize)) {
      let rPtr: usize = newNode(NK_RANGE, 1, 1);
      setNodeSpan(ctx, rPtr, cv.items[1]);
      (rPtr as AstNode).left = acc;
      (rPtr as AstNode).right = lowerBinLevelCst(ctx, cv.items[2]);
      return rPtr;
    }
    return acc;
  }

  if (k == CST_R_REL_EXPR && cv.count >= 3) {
    let firstOp: i32 = cstBinOpCode(ctx, cv.items[1]);
    if (firstOp == TK_IS) {
      let isPtr: usize = newNode(NK_IS, 1, 1);
      setNodeSpan(ctx, isPtr, cv.items[1]);
      (isPtr as AstNode).left = lowerBinLevelCst(ctx, cv.items[0]);
      // Note: `rel_expr` has `range_expr` on RHS of `is`; extract type_ref or ident
      let rhsExpr: usize = lowerBinLevelCst(ctx, cv.items[2]);
      if (rhsExpr != 0 && (rhsExpr as AstNode).kind == NK_IDENT) {
        let tNode: usize = newNode(NK_TYPE_NAMED, 1, 1);
        (tNode as AstNode).namePtr = (rhsExpr as AstNode).namePtr;
        (tNode as AstNode).nameLen = (rhsExpr as AstNode).nameLen;
        (isPtr as AstNode).typeNode = tNode;
      }
      return isPtr;
    }
    if (firstOp != TK_IN && cv.count >= 5) {
      // Recover generic call `ident < Type > ( args )` when GLR picked `rel_expr`
      if (cstLitEq(ctx, cv.items[1], "<" as usize) && cstLitEq(ctx, cv.items[3], ">" as usize)) {
        let lhsE: usize = lowerBinLevelCst(ctx, cv.items[0]);
        let midE: usize = lowerBinLevelCst(ctx, cv.items[2]);
        let rhsE: usize = lowerBinLevelCst(ctx, cv.items[4]);
        let lhsK: i32 = (lhsE as AstNode).kind if lhsE != 0 else 0;
        let midK: i32 = (midE as AstNode).kind if midE != 0 else 0;
        if ((lhsK == NK_IDENT || lhsK == NK_MEMBER) && midK == NK_IDENT && rhsE != 0) {
          // Verify cv.items[4]'s leftmost token is `(` so we never rewrite `a < b > c`
          let rProbe: i32 = cv.items[4];
          while (rProbe >= 0 && cstNode(ctx, rProbe).firstChild >= 0) {
            rProbe = cstNode(ctx, rProbe).firstChild;
          }
          if (rProbe >= 0 && cstLitEq(ctx, rProbe, "(" as usize)) {
            let tNode: usize = newNode(NK_TYPE_NAMED, 1, 1);
            setNodeSpan(ctx, tNode, cv.items[2]);
            let mn: AstNode = midE as AstNode;
            let tn: AstNode = tNode as AstNode;
            tn.namePtr = mn.namePtr;
            tn.nameLen = mn.nameLen;
            tn.extPtr = mn.extPtr;
            tn.extLen = mn.extLen;
            tn.op = mn.op;
            // Find the innermost left-spine node that came from `(...)`
            // Wait: if rhsE has postfix ops like `NK_MEMBER((x), field)`, walk left to the base expr
            let parentOfBase: usize = 0;
            let baseNode: usize = rhsE;
            while (baseNode != 0) {
              let bk: i32 = (baseNode as AstNode).kind;
              if (bk == NK_MEMBER || bk == NK_OPT_MEMBER || bk == NK_INDEX || bk == NK_SLICE || bk == NK_CAST || bk == NK_PATH_INV || bk == NK_PATH_REC) {
                parentOfBase = baseNode;
                baseNode = (baseNode as AstNode).left;
              } else {
                break;
              }
            }
            let gCall: usize = newNode(NK_CALL, 1, 1);
            setNodeSpan(ctx, gCall, id);
            let gc: AstNode = gCall as AstNode;
            gc.left = lhsE;
            gc.extra = tNode;
            if (baseNode != 0) {
              let bn: AstNode = baseNode as AstNode;
              if (bn.kind == NK_ARRAY_LIT && bn.op == 1) {
                let chArg: usize = bn.firstChild;
                while (chArg != 0) {
                  let nxtArg: usize = (chArg as AstNode).next;
                  (chArg as AstNode).next = 0;
                  appendChild(gCall, chArg);
                  chArg = nxtArg;
                }
              } else {
                appendChild(gCall, baseNode);
              }
            }
            let resNode: usize = gCall;
            if (parentOfBase != 0) {
              (parentOfBase as AstNode).left = gCall;
              resNode = rhsE;
            }
            if (cv.count == 5) return resNode;
            let chainAcc: usize = 0;
            let prevRhs: usize = resNode;
            let i: i32 = 5;
            while (i + 1 < cv.count) {
              let rOp: i32 = cstBinOpCode(ctx, cv.items[i]);
              let rhs: usize = lowerBinLevelCst(ctx, cv.items[i + 1]);
              let cmp: usize = newNode(NK_BINARY, 1, 1);
              setNodeSpan(ctx, cmp, cv.items[i]);
              let cm: AstNode = cmp as AstNode;
              cm.op = rOp;
              cm.left = prevRhs;
              cm.right = rhs;
              if (chainAcc == 0) chainAcc = cmp;
              else {
                let andP: usize = newNode(NK_BINARY, 1, 1);
                let an: AstNode = andP as AstNode;
                an.op = TK_ANDAND;
                an.left = chainAcc;
                an.right = cmp;
                chainAcc = andP;
              }
              prevRhs = rhs;
              i += 2;
            }
            return chainAcc;
          }
        }
      }
      // Chained relational comparisons: a < b < c -> (a < b) && (b < c)
      let chainAcc: usize = 0;
      let prevRhs: usize = lowerBinLevelCst(ctx, cv.items[0]);
      let i: i32 = 1;
      while (i + 1 < cv.count) {
        let rOp: i32 = cstBinOpCode(ctx, cv.items[i]);
        let rhs: usize = lowerBinLevelCst(ctx, cv.items[i + 1]);
        let cmp: usize = newNode(NK_BINARY, 1, 1);
        setNodeSpan(ctx, cmp, cv.items[i]);
        let cm: AstNode = cmp as AstNode;
        cm.op = rOp;
        cm.left = prevRhs;
        cm.right = rhs;
        if (chainAcc == 0) chainAcc = cmp;
        else {
          let andP: usize = newNode(NK_BINARY, 1, 1);
          let an: AstNode = andP as AstNode;
          an.op = TK_ANDAND;
          an.left = chainAcc;
          an.right = cmp;
          chainAcc = andP;
        }
        prevRhs = rhs;
        i += 2;
      }
      return chainAcc;
    }
  }

  let acc: usize = lowerBinLevelCst(ctx, cv.items[0]);
  let i: i32 = 1;
  while (i + 1 < cv.count) {
    let op: i32 = cstBinOpCode(ctx, cv.items[i]);
    let step: i32 = 2;
    if (k == CST_R_SHIFT_EXPR && op == TK_GT && i + 2 < cv.count && cstLitEq(ctx, cv.items[i + 1], ">" as usize)) {
      op = TK_SHR;
      step = 3;
    }
    let rhs: usize = lowerBinLevelCst(ctx, cv.items[i + step - 1]);
    let bPtr: usize = newNode(NK_BINARY, 1, 1);
    setNodeSpan(ctx, bPtr, cv.items[i]);
    let bn: AstNode = bPtr as AstNode;
    bn.op = op;
    bn.left = acc;
    bn.right = rhs;
    if (cstTextLen(ctx, cv.items[i]) == 2 && load<u8>(cstTextPtr(ctx, cv.items[i])) == 46) {
      bn.intVal = 1;
    }
    acc = bPtr;
    i += step;
  }
  return acc;
}

@unsafe
function lowerTernaryCst(ctx: CstCtx, id: i32): usize {
  if (cstNode(ctx, id).kind == CST_R_COND_EXPR) {
    let cv: CstVec = cstChildren(ctx, id);
    if (cv.count == 0) return newNode(NK_INT, 1, 1);
    let thenExpr: usize = lowerBinLevelCst(ctx, cv.items[0]);
    if (cv.count >= 5) {
      let tPtr: usize = newNode(NK_TERNARY, 1, 1);
      setNodeSpan(ctx, tPtr, id);
      let tn: AstNode = tPtr as AstNode;
      tn.left = lowerBinLevelCst(ctx, cv.items[2]);
      tn.right = thenExpr;
      tn.extra = lowerTernaryCst(ctx, cv.items[4]);
      return tPtr;
    }
    return thenExpr;
  }
  return lowerBinLevelCst(ctx, id);
}

@unsafe
function lowerLambdaCst(ctx: CstCtx, lamId: i32): usize {
  let cv: CstVec = cstChildren(ctx, lamId);
  let lamPtr: usize = newNode(NK_LAMBDA, 1, 1);
  setNodeSpan(ctx, lamPtr, lamId);
  let i: i32 = 0;
  if (i < cv.count && cstNode(ctx, cv.items[i]).kind == LEX_IDENT) {
    let pPtr: usize = newNode(NK_PARAM, 1, 1);
    setNodeSpan(ctx, pPtr, cv.items[i]);
    (pPtr as AstNode).namePtr = cstTextPtr(ctx, cv.items[i]);
    (pPtr as AstNode).nameLen = cstTextLen(ctx, cv.items[i]);
    appendChild(lamPtr, pPtr);
    i += 1;
  } else {
    while (i < cv.count && !cstLitEq(ctx, cv.items[i], "=>" as usize)) {
      if (cstNode(ctx, cv.items[i]).kind == CST_R_LAMBDA_PARAM_LIST) {
        let pv: CstVec = cstChildren(ctx, cv.items[i]);
        for (let j: i32 = 0; j < pv.count; j++) {
          if (cstNode(ctx, pv.items[j]).kind == CST_R_LAMBDA_PARAM) {
            let lpv: CstVec = cstChildren(ctx, pv.items[j]);
            if (lpv.count >= 1) {
              let pPtr: usize = newNode(NK_PARAM, 1, 1);
              setNodeSpan(ctx, pPtr, pv.items[j]);
              (pPtr as AstNode).namePtr = cstTextPtr(ctx, lpv.items[0]);
              (pPtr as AstNode).nameLen = cstTextLen(ctx, lpv.items[0]);
              if (lpv.count >= 3) (pPtr as AstNode).typeNode = lowerTypeRefCst(ctx, lpv.items[2]);
              appendChild(lamPtr, pPtr);
            }
          }
        }
      }
      i += 1;
    }
  }
  while (i < cv.count && !cstLitEq(ctx, cv.items[i], "=>" as usize)) i += 1;
  if (i + 1 < cv.count) {
    let bodyId: i32 = cv.items[i + 1];
    if (cstNode(ctx, bodyId).kind == CST_R_BLOCK) {
      (lamPtr as AstNode).right = lowerBlockCst(ctx, bodyId);
    } else {
      (lamPtr as AstNode).right = lowerExprCst(ctx, bodyId);
    }
  }
  return lamPtr;
}

@unsafe
function compoundBinOpCst(aOp: i32): i32 {
  if (aOp == TK_STAREQ) return TK_STAR;
  if (aOp == TK_SLASHEQ) return TK_SLASH;
  if (aOp == TK_PERCENTEQ) return TK_PERCENT;
  if (aOp == TK_AMPEQ) return TK_AMP;
  if (aOp == TK_PIPEEQ) return TK_PIPE;
  if (aOp == TK_CARETEQ) return TK_CARET;
  return 0;
}

@unsafe
function lowerAssignOpCode(ctx: CstCtx, opId: i32): i32 {
  if (cstLitEq(ctx, opId, "=" as usize)) return TK_EQ;
  if (cstLitEq(ctx, opId, "+=" as usize)) return TK_PLUSEQ;
  if (cstLitEq(ctx, opId, "-=" as usize)) return TK_MINUSEQ;
  if (cstLitEq(ctx, opId, "*=" as usize)) return TK_STAREQ;
  if (cstLitEq(ctx, opId, "/=" as usize)) return TK_SLASHEQ;
  if (cstLitEq(ctx, opId, "%=" as usize)) return TK_PERCENTEQ;
  if (cstLitEq(ctx, opId, "&=" as usize)) return TK_AMPEQ;
  if (cstLitEq(ctx, opId, "|=" as usize)) return TK_PIPEEQ;
  if (cstLitEq(ctx, opId, "^=" as usize)) return TK_CARETEQ;
  return 0;
}

@unsafe
function lowerIfArmCst(ctx: CstCtx, armId: i32): usize {
  let k: i32 = cstNode(ctx, armId).kind;
  if (k == CST_R_EXPR) return lowerExprCst(ctx, armId);
  if (k == CST_R_EXPR_BLOCK) {
    let bv: CstVec = cstChildren(ctx, armId);
    let blkPtr: usize = newNode(NK_BLOCK, 1, 1);
    setNodeSpan(ctx, blkPtr, armId);
    for (let i: i32 = 0; i < bv.count; i++) {
      let ck: i32 = cstNode(ctx, bv.items[i]).kind;
      if (ck == CST_R_STMT) appendChild(blkPtr, lowerStmtCst(ctx, bv.items[i]));
      else if (ck == CST_R_EXPR) appendChild(blkPtr, lowerExprCst(ctx, bv.items[i]));
    }
    return blkPtr;
  }
  return newNode(NK_INT, 1, 1);
}

@unsafe
function lowerExprCst(ctx: CstCtx, id: i32): usize {
  if (id < 0) return 0;
  let n: CstNode = cstNode(ctx, id);
  if (n.kind == CST_R_COALESCE_EXPR) return lowerBinLevelCst(ctx, id);
  if (n.kind == CST_R_COND_EXPR) return lowerTernaryCst(ctx, id);
  if (n.kind == CST_R_EXPR) {
    let cv: CstVec = cstChildren(ctx, id);
    if (cv.count == 0) return newNode(NK_INT, 1, 1);
    return lowerExprCst(ctx, cv.items[0]);
  }
  if (n.kind == CST_R_ASSIGN_EXPR || n.kind == CST_R_STMT_EXPR) {
    let cv: CstVec = cstChildren(ctx, id);
    if (cv.count == 0) return newNode(NK_INT, 1, 1);
    if (cstNode(ctx, cv.items[0]).kind == CST_R_LAMBDA_EXPR) {
      return lowerLambdaCst(ctx, cv.items[0]);
    }
    if (cstNode(ctx, cv.items[0]).kind == CST_R_FROM_QUERY_EXPR) {
      return lowerFromQueryCst(ctx, cv.items[0]);
    }
    let lhs: usize = lowerTernaryCst(ctx, cv.items[0]);
    if (cv.count >= 3) {
      let aOp: i32 = lowerAssignOpCode(ctx, cv.items[1]);
      if (aOp != 0) {
        let rhs: usize = lowerExprCst(ctx, cv.items[2]);
        let binOp: i32 = compoundBinOpCst(aOp);
        if (binOp != 0) {
          let binPtr: usize = newNode(NK_BINARY, 1, 1);
          setNodeSpan(ctx, binPtr, id);
          let bn: AstNode = binPtr as AstNode;
          bn.op = binOp;
          bn.left = lhs;
          bn.right = rhs;
          let aPtr: usize = newNode(NK_ASSIGN, 1, 1);
          setNodeSpan(ctx, aPtr, id);
          let an: AstNode = aPtr as AstNode;
          an.op = TK_EQ;
          an.left = lhs;
          an.right = binPtr;
          return aPtr;
        }
        let aPtr: usize = newNode(NK_ASSIGN, 1, 1);
        setNodeSpan(ctx, aPtr, id);
        let an: AstNode = aPtr as AstNode;
        an.op = aOp;
        an.left = lhs;
        an.right = rhs;
        return aPtr;
      }
    }
    return lhs;
  }
  return lowerBinLevelCst(ctx, id);
}

@unsafe
function lowerIfStmtCst(ctx: CstCtx, id: i32): usize {
  let cv: CstVec = cstChildren(ctx, id);
  let isComptime: bool = cstNode(ctx, id).kind == CST_R_COMPTIME_IF_STMT;
  let p: usize = newNode(NK_COMPTIME_IF if isComptime else NK_IF, 1, 1);
  setNodeSpan(ctx, p, id);
  let n: AstNode = p as AstNode;
  let i: i32 = 0;
  while (i < cv.count && cstNode(ctx, cv.items[i]).kind != CST_R_EXPR) i += 1;
  if (i < cv.count) {
    n.left = lowerExprCst(ctx, cv.items[i]);
    i += 1;
  }
  while (i < cv.count && cstNode(ctx, cv.items[i]).kind != CST_R_STMT) i += 1;
  if (i < cv.count) {
    n.right = lowerStmtCst(ctx, cv.items[i]);
    i += 1;
  }
  while (i < cv.count && cstNode(ctx, cv.items[i]).kind != CST_R_STMT) i += 1;
  if (i < cv.count) {
    n.extra = lowerStmtCst(ctx, cv.items[i]);
  }
  return p;
}

@unsafe
function lowerPatternAtomExprCst(ctx: CstCtx, atomId: i32): usize {
  let av: CstVec = cstChildren(ctx, atomId);
  if (av.count == 0) return newNode(NK_INT, 1, 1);
  let i: i32 = 0;
  let neg: bool = false;
  if (cstLitEq(ctx, av.items[0], "-" as usize) && av.count >= 2) { neg = true; i = 1; }
  let tokId: i32 = av.items[i];
  let tk: i32 = cstNode(ctx, tokId).kind;
  if (tk == LEX_INT) {
    let ip: usize = newNode(NK_INT, 1, 1);
    setNodeSpan(ctx, ip, atomId);
    let v64: i64 = cstParseInt64(ctx, tokId);
    if (neg) v64 = -v64;
    (ip as AstNode).intVal = v64 as i32;
    (ip as AstNode).intVal64 = v64;
    return ip;
  }
  if (tk == LEX_FLOAT) {
    let fp: usize = newNode(NK_FLOAT, 1, 1);
    setNodeSpan(ctx, fp, atomId);
    let fv: f64 = cstParseFloat(ctx, tokId);
    if (neg) fv = -fv;
    (fp as AstNode).floatVal = fv;
    return fp;
  }
  if (tk == LEX_STR) {
    let sp: usize = newNode(NK_STR, 1, 1);
    setNodeSpan(ctx, sp, atomId);
    let lenOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    (sp as AstNode).namePtr = cstUnquote(ctx, tokId, lenOut);
    (sp as AstNode).nameLen = lenOut[0];
    return sp;
  }
  if (cstTokIs(ctx, tokId, TOK_KW_TRUE) || cstTokIs(ctx, tokId, TOK_KW_FALSE)) {
    let bp: usize = newNode(NK_BOOL, 1, 1);
    setNodeSpan(ctx, bp, atomId);
    (bp as AstNode).intVal = 1 if cstTokIs(ctx, tokId, TOK_KW_TRUE) else 0;
    return bp;
  }
  if (tk == CST_R_QNAME) {
    let qv: CstVec = cstChildren(ctx, tokId);
    let qnPtr: usize = newNode(NK_QNAME, 1, 1);
    setNodeSpan(ctx, qnPtr, tokId);
    if (qv.count >= 3) {
      let qn: AstNode = qnPtr as AstNode;
      qn.extPtr = cstTextPtr(ctx, qv.items[0]);
      qn.extLen = cstTextLen(ctx, qv.items[0]);
      qn.namePtr = cstTextPtr(ctx, qv.items[2]);
      qn.nameLen = cstTextLen(ctx, qv.items[2]);
    }
    return qnPtr;
  }
  let idPtr: usize = newNode(NK_IDENT, 1, 1);
  setNodeSpan(ctx, idPtr, tokId);
  (idPtr as AstNode).namePtr = cstTextPtr(ctx, tokId);
  (idPtr as AstNode).nameLen = cstTextLen(ctx, tokId);
  return idPtr;
}

@unsafe
function lowerMatchCst(ctx: CstCtx, id: i32): usize {
  let cv: CstVec = cstChildren(ctx, id);
  let mPtr: usize = newNode(NK_MATCH, 1, 1);
  setNodeSpan(ctx, mPtr, id);
  if (cv.count >= 3 && cstNode(ctx, cv.items[2]).kind == CST_R_EXPR) {
    (mPtr as AstNode).left = lowerExprCst(ctx, cv.items[2]);
  }
  for (let i: i32 = 4; i < cv.count; i++) {
    let cid: i32 = cv.items[i];
    if (cstNode(ctx, cid).kind == CST_R_MATCH_ARM) {
      let av: CstVec = cstChildren(ctx, cid);
      if (av.count == 0) continue;
      let armPtr: usize = newNode(NK_PROP, 1, 1);
      setNodeSpan(ctx, armPtr, cid);
      let arm: AstNode = armPtr as AstNode;
      let p0: i32 = av.items[0];
      if (cstNode(ctx, p0).kind == CST_R_PATTERN) {
        let pv: CstVec = cstChildren(ctx, p0);
        if (pv.count >= 1 && cstNode(ctx, pv.items[0]).kind == CST_R_PATTERN_ATOM) {
          let pav: CstVec = cstChildren(ctx, pv.items[0]);
          if (pav.count >= 1) {
            let a0: i32 = pav.items[0];
            if (cstNode(ctx, a0).kind == LEX_INT) {
              arm.intVal = cstParseInt(ctx, a0);
              arm.op = 1;
            } else {
              arm.namePtr = cstTextPtr(ctx, a0);
              arm.nameLen = cstTextLen(ctx, a0);
              if (arm.nameLen == 1 && (load<u8>(arm.namePtr) as i32) == 95) {
                arm.op = 2;
              } else if (pav.count >= 3 && cstLitEq(ctx, pav.items[1], "(" as usize)) {
                let inner: i32 = pav.items[2];
                arm.extPtr = cstTextPtr(ctx, inner);
                arm.extLen = cstTextLen(ctx, inner);
              }
            }
          }
        }
      } else if (cstNode(ctx, p0).kind == LEX_INT) {
        arm.intVal = cstParseInt(ctx, p0);
        arm.op = 1;
      } else {
        arm.namePtr = cstTextPtr(ctx, p0);
        arm.nameLen = cstTextLen(ctx, p0);
        if (arm.nameLen == 1 && (load<u8>(arm.namePtr) as i32) == 95) arm.op = 2;
      }
      let j: i32 = 1;
      while (j < av.count && !cstLitEq(ctx, av.items[j], "=>" as usize)) {
        if (cstNode(ctx, av.items[j]).kind == CST_R_EXPR) {
          arm.extra = lowerExprCst(ctx, av.items[j]);
        }
        j += 1;
      }
      if (j + 1 < av.count) {
        let rhsId: i32 = av.items[j + 1];
        let rk: i32 = cstNode(ctx, rhsId).kind;
        if (rk == CST_R_BLOCK || rk == CST_R_RETURN_STMT) {
          arm.right = lowerStmtCst(ctx, rhsId);
        } else if (rk == CST_R_EXPR) {
          let es: usize = newNode(NK_EXPR_STMT, 1, 1);
          setNodeSpan(ctx, es, rhsId);
          (es as AstNode).left = lowerExprCst(ctx, rhsId);
          arm.right = es;
        }
      }
      appendChild(mPtr, armPtr);
    }
  }
  return mPtr;
}

@unsafe
function collectPatternIdentsInto(ctx: CstCtx, patNodeId: i32, targetPtr: usize): void {
  let cv: CstVec = cstChildren(ctx, patNodeId);
  for (let i: i32 = 0; i < cv.count; i++) {
    let cid: i32 = cv.items[i];
    let cn: CstNode = cstNode(ctx, cid);
    if (cn.firstChild < 0 && cn.kind == LEX_IDENT) {
      let idPtr: usize = newNode(NK_IDENT, 1, 1);
      setNodeSpan(ctx, idPtr, cid);
      (idPtr as AstNode).namePtr = cstTextPtr(ctx, cid);
      (idPtr as AstNode).nameLen = cstTextLen(ctx, cid);
      appendChild(targetPtr, idPtr);
    } else if (cn.firstChild >= 0) {
      collectPatternIdentsInto(ctx, cid, targetPtr);
    }
  }
}

@unsafe
function lowerStmtCst(ctx: CstCtx, id: i32): usize {
  if (id < 0) return 0;
  let k: i32 = cstNode(ctx, id).kind;
  if (k == CST_R_STMT) {
    let cv: CstVec = cstChildren(ctx, id);
    if (cv.count == 0) return newNode(NK_BLOCK, 1, 1);
    let inner: i32 = cv.items[0];
    let ik: i32 = cstNode(ctx, inner).kind;
    if (ik == CST_R_EXPR || ik == CST_R_STMT_EXPR) {
      let p: usize = newNode(NK_EXPR_STMT, 1, 1);
      setNodeSpan(ctx, p, inner);
      (p as AstNode).left = lowerExprCst(ctx, inner);
      return p;
    }
    if (cstNode(ctx, inner).firstChild < 0 && cstLitEq(ctx, inner, ";" as usize)) {
      return newNode(NK_BLOCK, 1, 1);
    }
    return lowerStmtCst(ctx, inner);
  }
  if (k == CST_R_BLOCK) return lowerBlockCst(ctx, id);
  if (k == CST_R_PREFIX_DECL) return lowerPrefixDeclCst(ctx, id);
  if (k == CST_R_IF_STMT || k == CST_R_COMPTIME_IF_STMT) return lowerIfStmtCst(ctx, id);
  if (k == CST_R_LET_STMT) {
    let cv: CstVec = cstChildren(ctx, id);
    let p: usize = newNode(NK_LET, 1, 1);
    setNodeSpan(ctx, p, id);
    let n: AstNode = p as AstNode;
    let idx: i32 = 0;
    while (idx < cv.count && cstNode(ctx, cv.items[idx]).kind == CST_R_ANNOTATION) {
      let ap: usize = lowerAnnotationCst(ctx, cv.items[idx]);
      if (ap != 0) {
        let an: AstNode = ap as AstNode;
        if (an.nameLen == 6 && cstLitEq(ctx, cstChildren(ctx, cv.items[idx]).items[1], "shared" as usize)) {
          let total: i32 = 0;
          let intCount: i32 = 0;
          let ac: usize = an.firstChild;
          while (ac != 0) {
            let acn: AstNode = ac as AstNode;
            if (acn.kind == NK_INT) {
              if (intCount == 0) total = acn.intVal;
              else total = total * acn.intVal;
              intCount += 1;
            }
            ac = acn.next;
          }
          if (intCount == 0) total = an.intVal if an.intVal > 0 else 256;
          if (total <= 0) total = 256;
          n.op = 64;
          n.intVal = total;
        }
      }
      idx += 1;
    }
    if (cv.count >= idx + 2) {
      let patId: i32 = cv.items[idx + 1];
      let pk: i32 = cstNode(ctx, patId).kind;
      if (pk == CST_R_PATTERN || pk == CST_R_PATTERN_DESTRUCTURE) {
        if (n.op == 0) n.op = 1;
        collectPatternIdentsInto(ctx, patId, p);
      } else {
        n.namePtr = cstTextPtr(ctx, patId);
        n.nameLen = cstTextLen(ctx, patId);
      }
    }
    for (let i: i32 = idx + 2; i < cv.count; i++) {
      let ck: i32 = cstNode(ctx, cv.items[i]).kind;
      if (ck == CST_R_TYPE_REF) n.typeNode = lowerTypeRefCst(ctx, cv.items[i]);
      else if (ck == CST_R_EXPR) n.right = lowerExprCst(ctx, cv.items[i]);
    }
    return p;
  }
  if (k == CST_R_RETURN_STMT) {
    let cv: CstVec = cstChildren(ctx, id);
    let p: usize = newNode(NK_RETURN, 1, 1);
    setNodeSpan(ctx, p, id);
    if (cv.count >= 2 && cstNode(ctx, cv.items[1]).kind == CST_R_EXPR) {
      (p as AstNode).left = lowerExprCst(ctx, cv.items[1]);
    }
    return p;
  }
  if (k == CST_R_LAUNCH_STMT) {
    // launch kernelName[gx (, gy)?](args...);  ->  kernelName__launch_cpu(gx, gy, args...);
    let cv: CstVec = cstChildren(ctx, id);
    let esPtr: usize = newNode(NK_EXPR_STMT, 1, 1);
    setNodeSpan(ctx, esPtr, id);
    let callPtr: usize = newNode(NK_CALL, 1, 1);
    setNodeSpan(ctx, callPtr, id);
    let kNamePtr: usize = 0;
    let kNameLen: i32 = 0;
    let gxExpr: usize = 0;
    let gyExpr: usize = 0;
    let argListId: i32 = -1;
    let exprSeen: i32 = 0;
    if (cv.count >= 2) {
      kNamePtr = cstTextPtr(ctx, cv.items[1]);
      kNameLen = cstTextLen(ctx, cv.items[1]);
    }
    for (let i: i32 = 2; i < cv.count; i++) {
      let ck: i32 = cstNode(ctx, cv.items[i]).kind;
      if (ck == CST_R_EXPR) {
        if (exprSeen == 0) gxExpr = lowerExprCst(ctx, cv.items[i]);
        else if (exprSeen == 1) gyExpr = lowerExprCst(ctx, cv.items[i]);
        exprSeen += 1;
      } else if (ck == CST_R_ARG_LIST) {
        argListId = cv.items[i];
      }
    }
    let sfx: ptr<u8> = "__launch_cpu" as ptr<u8>;
    let totalLen: i32 = kNameLen + 12;
    let fnBuf: usize = alloc(totalLen + 1);
    for (let j: i32 = 0; j < kNameLen; j++) {
      store<u8>(fnBuf + (j as usize), load<u8>(kNamePtr + (j as usize)));
    }
    for (let j: i32 = 0; j < 12; j++) {
      store<u8>(fnBuf + ((kNameLen + j) as usize), sfx[j]);
    }
    store<u8>(fnBuf + (totalLen as usize), 0);
    let calleePtr: usize = newNode(NK_IDENT, 1, 1);
    setNodeSpan(ctx, calleePtr, id);
    (calleePtr as AstNode).namePtr = fnBuf;
    (calleePtr as AstNode).nameLen = totalLen;
    (callPtr as AstNode).left = calleePtr;
    if (gxExpr == 0) {
      gxExpr = newNode(NK_INT, 1, 1);
      (gxExpr as AstNode).intVal = 1;
      (gxExpr as AstNode).intVal64 = 1i64;
    }
    if (gyExpr == 0) {
      gyExpr = newNode(NK_INT, 1, 1);
      (gyExpr as AstNode).intVal = 1;
      (gyExpr as AstNode).intVal64 = 1i64;
    }
    appendChild(callPtr, gxExpr);
    appendChild(callPtr, gyExpr);
    if (argListId >= 0) lowerArgListInto(ctx, argListId, callPtr);
    (esPtr as AstNode).left = callPtr;
    return esPtr;
  }
  if (k == CST_R_WHILE_STMT) {
    let cv: CstVec = cstChildren(ctx, id);
    let p: usize = newNode(NK_WHILE, 1, 1);
    setNodeSpan(ctx, p, id);
    let n: AstNode = p as AstNode;
    for (let i: i32 = 0; i < cv.count; i++) {
      let ck: i32 = cstNode(ctx, cv.items[i]).kind;
      if (ck == CST_R_EXPR) n.left = lowerExprCst(ctx, cv.items[i]);
      else if (ck == CST_R_STMT) n.right = lowerStmtCst(ctx, cv.items[i]);
    }
    return p;
  }
  if (k == CST_R_FOR_STMT) {
    let cv: CstVec = cstChildren(ctx, id);
    // Check `for (pattern in expr) stmt`
    if (cv.count >= 6 && cstTokIs(ctx, cv.items[3], TOK_KW_IN)) {
      let fp: usize = newNode(NK_FOR_IN, 1, 1);
      setNodeSpan(ctx, fp, id);
      let fn2: AstNode = fp as AstNode;
      let patId: i32 = cv.items[2];
      let pk2: i32 = cstNode(ctx, patId).kind;
      if (pk2 == CST_R_PATTERN || pk2 == CST_R_PATTERN_DESTRUCTURE) {
        fn2.op = 1;
        collectPatternIdentsInto(ctx, patId, fp);
      } else {
        fn2.namePtr = cstTextPtr(ctx, patId);
        fn2.nameLen = cstTextLen(ctx, patId);
      }
      fn2.left = lowerExprCst(ctx, cv.items[4]);
      fn2.right = lowerStmtCst(ctx, cv.items[cv.count - 1]);
      return fp;
    }
    let p: usize = newNode(NK_FOR, 1, 1);
    setNodeSpan(ctx, p, id);
    let n: AstNode = p as AstNode;
    // Walk `for ( init ; cond ; step ) body`
    let i: i32 = 2; // skip `for`, `(`
    let bodyId: i32 = cv.items[cv.count - 1];
    let limit: i32 = cv.count - 2; // before `)`
    if (i < limit) {
      let ck: i32 = cstNode(ctx, cv.items[i]).kind;
      if (ck == CST_R_LET_STMT) {
        n.extra = lowerStmtCst(ctx, cv.items[i]);
        i += 1;
      } else if (ck == CST_R_EXPR) {
        let es: usize = newNode(NK_EXPR_STMT, 1, 1);
        (es as AstNode).left = lowerExprCst(ctx, cv.items[i]);
        n.extra = es;
        i += 1;
        if (i < limit && cstLitEq(ctx, cv.items[i], ";" as usize)) i += 1;
      } else if (cstLitEq(ctx, cv.items[i], ";" as usize)) {
        i += 1;
      }
    }
    if (i < limit && cstNode(ctx, cv.items[i]).kind == CST_R_EXPR) {
      n.left = lowerExprCst(ctx, cv.items[i]);
      i += 1;
    }
    if (i < limit && cstLitEq(ctx, cv.items[i], ";" as usize)) i += 1;
    if (i < limit && cstNode(ctx, cv.items[i]).kind == CST_R_EXPR) {
      n.right = lowerExprCst(ctx, cv.items[i]);
    }
    n.firstChild = lowerStmtCst(ctx, bodyId);
    return p;
  }
  if (k == CST_R_SWITCH_STMT) {
    let cv: CstVec = cstChildren(ctx, id);
    for (let mi: i32 = 4; mi < cv.count; mi++) {
      if (cstNode(ctx, cv.items[mi]).kind == CST_R_MATCH_ARM) return lowerMatchCst(ctx, id);
    }
    let swBlk: usize = newNode(NK_BLOCK, 1, 1);
    setNodeSpan(ctx, swBlk, id);
    let scrutinee: usize = lowerExprCst(ctx, cv.items[2]) if cv.count >= 3 else newNode(NK_INT, 1, 1);
    let swNamePtr: usize = alloc(4);
    store<u8>(swNamePtr, 95); store<u8>(swNamePtr + 1, 115); store<u8>(swNamePtr + 2, 119);
    let letSw: usize = newNode(NK_LET, 1, 1);
    let lsw: AstNode = letSw as AstNode;
    lsw.namePtr = swNamePtr;
    lsw.nameLen = 3;
    lsw.right = scrutinee;
    appendChild(swBlk, letSw);

    let rootIf: usize = 0;
    let lastIf: usize = 0;
    let defaultBlk: usize = 0;
    for (let i: i32 = 4; i < cv.count; i++) {
      let cid: i32 = cv.items[i];
      let ck: i32 = cstNode(ctx, cid).kind;
      if (ck == CST_R_CASE_ARM) {
        let av: CstVec = cstChildren(ctx, cid);
        let armBlk: usize = newNode(NK_BLOCK, 1, 1);
        for (let j: i32 = 3; j < av.count; j++) {
          if (cstNode(ctx, av.items[j]).kind == CST_R_STMT) {
            let armSt: usize = lowerStmtCst(ctx, av.items[j]);
            appendChild(armBlk, armSt);
          }
        }
        let cmp: usize = 0;
        if (av.count >= 2 && cstNode(ctx, av.items[1]).kind == CST_R_PATTERN) {
          let pv: CstVec = cstChildren(ctx, av.items[1]);
          for (let pi: i32 = 0; pi < pv.count; pi++) {
            if (cstNode(ctx, pv.items[pi]).kind != CST_R_PATTERN_ATOM) continue;
            let atomVal: usize = lowerPatternAtomExprCst(ctx, pv.items[pi]);
            let idSw: usize = newNode(NK_IDENT, 1, 1);
            (idSw as AstNode).namePtr = swNamePtr;
            (idSw as AstNode).nameLen = 3;
            let eqNode: usize = newNode(NK_BINARY, 1, 1);
            let eqN: AstNode = eqNode as AstNode;
            eqN.op = TK_EQEQ;
            eqN.left = idSw;
            eqN.right = atomVal;
            if (cmp == 0) cmp = eqNode;
            else {
              let orNode: usize = newNode(NK_BINARY, 1, 1);
              let orN: AstNode = orNode as AstNode;
              orN.op = TK_OROR;
              orN.left = cmp;
              orN.right = eqNode;
              cmp = orNode;
            }
          }
        } else {
          let caseVal: usize = lowerExprCst(ctx, av.items[1]) if av.count >= 2 else newNode(NK_INT, 1, 1);
          let idSw: usize = newNode(NK_IDENT, 1, 1);
          (idSw as AstNode).namePtr = swNamePtr;
          (idSw as AstNode).nameLen = 3;
          cmp = newNode(NK_BINARY, 1, 1);
          let cmpN: AstNode = cmp as AstNode;
          cmpN.op = TK_EQEQ;
          cmpN.left = idSw;
          cmpN.right = caseVal;
        }
        if (cmp == 0) cmp = newNode(NK_INT, 1, 1);
        let ifPtr: usize = newNode(NK_IF, 1, 1);
        let ifN: AstNode = ifPtr as AstNode;
        ifN.left = cmp;
        ifN.right = armBlk;
        if (rootIf == 0) rootIf = ifPtr;
        else (lastIf as AstNode).extra = ifPtr;
        lastIf = ifPtr;
      } else if (ck == CST_R_DEFAULT_ARM) {
        let dv: CstVec = cstChildren(ctx, cid);
        defaultBlk = newNode(NK_BLOCK, 1, 1);
        for (let j: i32 = 2; j < dv.count; j++) {
          if (cstNode(ctx, dv.items[j]).kind == CST_R_STMT) {
            let defSt: usize = lowerStmtCst(ctx, dv.items[j]);
            appendChild(defaultBlk, defSt);
          }
        }
      }
    }
    if (lastIf != 0 && defaultBlk != 0) (lastIf as AstNode).extra = defaultBlk;
    if (rootIf != 0) appendChild(swBlk, rootIf);
    else if (defaultBlk != 0) appendChild(swBlk, defaultBlk);
    return swBlk;
  }
  if (k == CST_R_WHEN_STMT) {
    let cv: CstVec = cstChildren(ctx, id);
    let p: usize = newNode(NK_IF, 1, 1);
    setNodeSpan(ctx, p, id);
    let n: AstNode = p as AstNode;
    n.op = 1; // when marker
    for (let i: i32 = 0; i < cv.count; i++) {
      let ck: i32 = cstNode(ctx, cv.items[i]).kind;
      if (ck == CST_R_EXPR && n.left == 0) n.left = lowerExprCst(ctx, cv.items[i]);
      else if (ck == CST_R_BLOCK && n.right == 0) n.right = lowerBlockCst(ctx, cv.items[i]);
    }
    return p;
  }
  if (k == CST_R_WITH_STMT) {
    let cv: CstVec = cstChildren(ctx, id);
    let wPtr: usize = newNode(NK_WITH, 1, 1);
    setNodeSpan(ctx, wPtr, id);
    if (cv.count >= 5) {
      (wPtr as AstNode).left = lowerExprCst(ctx, cv.items[2]);
      (wPtr as AstNode).right = lowerBlockCst(ctx, cv.items[4]);
    }
    return wPtr;
  }
  if (k == CST_R_DEFER_STMT) {
    let cv: CstVec = cstChildren(ctx, id);
    let dPtr: usize = newNode(NK_DEFER, 1, 1);
    setNodeSpan(ctx, dPtr, id);
    if (cv.count >= 2) {
      (dPtr as AstNode).op = 1 if cstTokIs(ctx, cv.items[0], TOK_KW_ERRDEFER) else 0;
      (dPtr as AstNode).left = lowerStmtCst(ctx, cv.items[1]);
    }
    return dPtr;
  }
  if (k == CST_R_BREAK_STMT) {
    let p: usize = newNode(NK_BREAK, 1, 1);
    setNodeSpan(ctx, p, id);
    return p;
  }
  if (k == CST_R_CONTINUE_STMT) {
    let p: usize = newNode(NK_CONTINUE, 1, 1);
    setNodeSpan(ctx, p, id);
    return p;
  }
  if (k == CST_R_LABEL_STMT) {
    let cv: CstVec = cstChildren(ctx, id);
    let lPtr: usize = newNode(NK_LABEL, 1, 1);
    setNodeSpan(ctx, lPtr, id);
    if (cv.count >= 1) {
      (lPtr as AstNode).namePtr = cstTextPtr(ctx, cv.items[0]);
      (lPtr as AstNode).nameLen = cstTextLen(ctx, cv.items[0]);
    }
    for (let i: i32 = 1; i < cv.count; i++) {
      if (cstNode(ctx, cv.items[i]).kind == CST_R_PARAM_LIST) {
        lowerParamListInto(ctx, cv.items[i], lPtr);
      }
    }
    return lPtr;
  }
  if (k == CST_R_JUMP_STMT) {
    let cv: CstVec = cstChildren(ctx, id);
    let jPtr: usize = newNode(NK_JUMP, 1, 1);
    setNodeSpan(ctx, jPtr, id);
    let jn: AstNode = jPtr as AstNode;
    let i: i32 = 1;
    if (i < cv.count) {
      jn.namePtr = cstTextPtr(ctx, cv.items[i]);
      jn.nameLen = cstTextLen(ctx, cv.items[i]);
      i += 1;
    }
    if (i < cv.count && cstLitEq(ctx, cv.items[i], "(" as usize)) {
      i += 1;
      if (i < cv.count && cstNode(ctx, cv.items[i]).kind == CST_R_ARG_LIST) {
        lowerArgListInto(ctx, cv.items[i], jPtr);
        i += 1;
      }
      if (i < cv.count && cstLitEq(ctx, cv.items[i], ")" as usize)) i += 1;
    }
    if (i < cv.count && cstTokIs(ctx, cv.items[i], TOK_KW_IF)) {
      i += 1;
      if (i < cv.count && !cstTokIs(ctx, cv.items[i], TOK_KW_ELSE)) {
        jn.left = lowerExprCst(ctx, cv.items[i]);
        i += 1;
      }
      if (i < cv.count && cstTokIs(ctx, cv.items[i], TOK_KW_ELSE)) i += 1;
      if (i < cv.count) {
        jn.extPtr = cstTextPtr(ctx, cv.items[i]);
        jn.extLen = cstTextLen(ctx, cv.items[i]);
        i += 1;
      }
      if (i < cv.count && cstLitEq(ctx, cv.items[i], "(" as usize)) {
        let elseBlk: usize = newNode(NK_BLOCK, 1, 1);
        i += 1;
        if (i < cv.count && cstNode(ctx, cv.items[i]).kind == CST_R_ARG_LIST) {
          lowerArgListInto(ctx, cv.items[i], elseBlk);
        }
        jn.right = elseBlk;
      }
    }
    return jPtr;
  }
  return newNode(NK_BLOCK, 1, 1);
}

@unsafe
function lowerBlockStmtsInto(ctx: CstCtx, nodeId: i32, blkPtr: usize): void {
  let ch: i32 = cstNode(ctx, nodeId).firstChild;
  while (ch >= 0) {
    let cn: CstNode = cstNode(ctx, ch);
    if (cn.kind == CST_R_STMT) {
      appendChild(blkPtr, lowerStmtCst(ctx, ch));
    } else if (cn.kind == CST_R_EXPR || cn.kind == CST_R_STMT_EXPR) {
      let es: usize = newNode(NK_EXPR_STMT, 1, 1);
      setNodeSpan(ctx, es, ch);
      (es as AstNode).left = lowerExprCst(ctx, ch);
      appendChild(blkPtr, es);
    } else if (cn.kind != CST_ERROR && cn.firstChild >= 0 && !cstIsNamedRule(cn.kind)) {
      lowerBlockStmtsInto(ctx, ch, blkPtr);
    }
    ch = cn.nextSibling;
  }
}

@unsafe
function lowerBlockCst(ctx: CstCtx, blkId: i32): usize {
  let blkPtr: usize = newNode(NK_BLOCK, 1, 1);
  setNodeSpan(ctx, blkPtr, blkId);
  lowerBlockStmtsInto(ctx, blkId, blkPtr);
  return blkPtr;
}

@unsafe
function lowerModifiersCst(ctx: CstCtx, modId: i32): i32 {
  let mv: CstVec = cstChildren(ctx, modId);
  let flags: i32 = 0;
  for (let i: i32 = 0; i < mv.count; i++) {
    let cid: i32 = mv.items[i];
    if (cstTokIs(ctx, cid, TOK_KW_EXPORT)) flags = flags | 1;
    else if (cstTokIs(ctx, cid, TOK_KW_DECLARE)) flags = flags | 2;
  }
  return flags;
}

@unsafe
function lowerFnDeclCst(ctx: CstCtx, fnId: i32): usize {
  let cv: CstVec = cstChildren(ctx, fnId);
  let fk: i32 = cstNode(ctx, fnId).kind;
  let fnPtr: usize = newNode(NK_MACRO_FN if fk == CST_R_MACRO_FN_DECL else NK_FN, 1, 1);
  setNodeSpan(ctx, fnPtr, fnId);
  let fnNode: AstNode = fnPtr as AstNode;

  let flags: i32 = 0;
  let i: i32 = 0;
  while (i < cv.count) {
    let cid: i32 = cv.items[i];
    if (cstNode(ctx, cid).kind == CST_R_MODIFIERS) { flags = flags | lowerModifiersCst(ctx, cid); i += 1; }
    else if (cstTokIs(ctx, cid, TOK_KW_EXPORT)) { flags = flags | 1; i += 1; }
    else if (cstTokIs(ctx, cid, TOK_KW_DECLARE)) { flags = flags | 2; i += 1; }
    else if (cstTokIs(ctx, cid, TOK_KW_MACRO)) { i += 1; }
    else if (cstTokIs(ctx, cid, TOK_KW_IR)) {
      flags = flags | 4;
      i += 1;
      if (i < cv.count && cstLitEq(ctx, cv.items[i], "(" as usize)) {
        i += 1;
        if (i < cv.count && cstLitEq(ctx, cv.items[i], "ssa" as usize)) { flags = flags | 8; i += 1; }
        else if (i < cv.count && !cstLitEq(ctx, cv.items[i], ")" as usize)) { i += 1; }
        if (i < cv.count && cstLitEq(ctx, cv.items[i], ")" as usize)) i += 1;
      }
      break;
    } else if (cstTokIs(ctx, cid, TOK_KW_FUNCTION)) {
      i += 1;
      break;
    } else {
      break;
    }
  }
  if (i < cv.count) {
    fnNode.namePtr = cstTextPtr(ctx, cv.items[i]);
    fnNode.nameLen = cstTextLen(ctx, cv.items[i]);
    i += 1;
  }
  if (i < cv.count && cstNode(ctx, cv.items[i]).kind == CST_R_TYPE_PARAMS) {
    fnNode.left = lowerTypeParamsList(ctx, cv.items[i]);
    i += 1;
  }
  while (i < cv.count) {
    let cid: i32 = cv.items[i];
    let ck: i32 = cstNode(ctx, cid).kind;
    if (ck == CST_R_PARAM_LIST) {
      lowerParamListInto(ctx, cid, fnPtr);
    } else if (ck == CST_R_TYPE_REF) {
      fnNode.extra = lowerTypeRefCst(ctx, cid);
    } else if (ck == CST_R_WHERE_CLAUSE) {
      applyWhereClauseBounds(ctx, cid, fnNode.left);
    } else if (ck == CST_R_BLOCK) {
      fnNode.right = lowerBlockCst(ctx, cid);
    }
    i += 1;
  }
  if (ctx.modFlags != 0) flags = flags | ctx.modFlags;
  if (ctx.annPtr != 0) {
    fnNode.typeNode = ctx.annPtr;
    let aCur: usize = ctx.annPtr;
    while (aCur != 0) {
      let an: AstNode = aCur as AstNode;
      let isNoGc: bool = an.nameLen == 5 && load<u8>(an.namePtr) == 110 && load<u8>(an.namePtr + 1) == 111 && load<u8>(an.namePtr + 2) == 95 && load<u8>(an.namePtr + 3) == 103 && load<u8>(an.namePtr + 4) == 99;
      let isGc: bool = an.nameLen == 2 && load<u8>(an.namePtr) == 103 && load<u8>(an.namePtr + 1) == 99;
      let isKernel: bool = an.nameLen == 6 && load<u8>(an.namePtr) == 107 && load<u8>(an.namePtr + 1) == 101 && load<u8>(an.namePtr + 2) == 114 && load<u8>(an.namePtr + 3) == 110 && load<u8>(an.namePtr + 4) == 101 && load<u8>(an.namePtr + 5) == 108;
      if (isNoGc || isKernel) flags = flags | 16;
      if (isGc) flags = flags & (~16);
      aCur = an.next;
    }
  }
  fnNode.op = flags;
  fnNode.extPtr = ctx.extPtr;
  fnNode.extLen = ctx.extLen;
  return fnPtr;
}

@unsafe
function lowerStructDeclCst(ctx: CstCtx, stId: i32): usize {
  let cv: CstVec = cstChildren(ctx, stId);
  let isClass: bool = cstNode(ctx, stId).kind == CST_R_CLASS_DECL;
  let sPtr: usize = newNode(NK_CLASS if isClass else NK_STRUCT, 1, 1);
  setNodeSpan(ctx, sPtr, stId);
  let sn: AstNode = sPtr as AstNode;
  let i: i32 = 0;
  if (i < cv.count && cstNode(ctx, cv.items[i]).kind == CST_R_MODIFIERS) { sn.op = lowerModifiersCst(ctx, cv.items[i]) & 1; i += 1; }
  else if (i < cv.count && cstTokIs(ctx, cv.items[i], TOK_KW_EXPORT)) { sn.op = 1; i += 1; }
  if (i < cv.count) i += 1; // skip `struct` / `class`
  if (i < cv.count) {
    sn.namePtr = cstTextPtr(ctx, cv.items[i]);
    sn.nameLen = cstTextLen(ctx, cv.items[i]);
    i += 1;
  }
  if (i < cv.count && cstNode(ctx, cv.items[i]).kind == CST_R_TYPE_PARAMS) {
    sn.left = lowerTypeParamsList(ctx, cv.items[i]);
    i += 1;
  }
  let packedFlags: i32 = 0;
  if (ctx.annPtr != 0) {
    sn.extra = ctx.annPtr;
    let aCur: usize = ctx.annPtr;
    while (aCur != 0) {
      let an: AstNode = aCur as AstNode;
      if (an.nameLen == 6 && load<u8>(an.namePtr) == 112 && load<u8>(an.namePtr + 1) == 97 && load<u8>(an.namePtr + 2) == 99 && load<u8>(an.namePtr + 3) == 107 && load<u8>(an.namePtr + 4) == 101 && load<u8>(an.namePtr + 5) == 100) {
        packedFlags = packedFlags | 1;
      } else if (an.nameLen == 5 && load<u8>(an.namePtr) == 97 && load<u8>(an.namePtr + 1) == 108 && load<u8>(an.namePtr + 2) == 105 && load<u8>(an.namePtr + 3) == 103 && load<u8>(an.namePtr + 4) == 110 && an.intVal > 0) {
        packedFlags = packedFlags | ((an.intVal & 255) << 8);
      }
      aCur = an.next;
    }
  }
  sn.intVal = packedFlags;

  let savedAnn: usize = ctx.annPtr;
  let savedExtPtr: usize = ctx.extPtr;
  let savedExtLen: i32 = ctx.extLen;
  while (i < cv.count) {
    let cid: i32 = cv.items[i];
    let ck: i32 = cstNode(ctx, cid).kind;
    if (ck == CST_R_FN_DECL || ck == CST_R_METHOD_DECL) {
      ctx.annPtr = 0; ctx.extPtr = 0; ctx.extLen = 0;
      appendChild(sPtr, lowerFnDeclCst(ctx, cid));
    } else if (ck == CST_R_WHERE_CLAUSE) {
      applyWhereClauseBounds(ctx, cid, sn.left);
    } else if (ck == CST_R_FIELD_DECL) {
      let fv: CstVec = cstChildren(ctx, cid);
      let fi: i32 = collectTopAnnotations(ctx, fv, 0);
      if (fi < fv.count) {
        let fPtr: usize = newNode(NK_FIELD, 1, 1);
        setNodeSpan(ctx, fPtr, cid);
        let fn2: AstNode = fPtr as AstNode;
        fn2.namePtr = cstTextPtr(ctx, fv.items[fi]);
        fn2.nameLen = cstTextLen(ctx, fv.items[fi]);
        if (ctx.annPtr != 0) fn2.extra = ctx.annPtr;
        for (let k: i32 = fi + 1; k < fv.count; k++) {
          let fck: i32 = cstNode(ctx, fv.items[k]).kind;
          if (fck == CST_R_TYPE_REF) fn2.typeNode = lowerTypeRefCst(ctx, fv.items[k]);
          else if (fck == CST_R_EXPR) fn2.right = lowerExprCst(ctx, fv.items[k]);
        }
        appendChild(sPtr, fPtr);
      }
    }
    i += 1;
  }
  ctx.annPtr = savedAnn;
  ctx.extPtr = savedExtPtr;
  ctx.extLen = savedExtLen;
  return sPtr;
}

@unsafe
function lowerTopDeclCst(ctx: CstCtx, topId: i32): usize {
  let cv: CstVec = cstChildren(ctx, topId);
  let i: i32 = collectTopAnnotations(ctx, cv, 0);
  if (ctx.annPtr != 0) {
    let aCur: usize = ctx.annPtr;
    while (aCur != 0) {
      let an: AstNode = aCur as AstNode;
      if (an.nameLen == 6 && bytesEq(an.namePtr, 6, "module" as usize, 6)) {
        let mArg: usize = an.firstChild;
        while (mArg != 0) {
          let mn: AstNode = mArg as AstNode;
          if (mn.kind == NK_IDENT) {
            if (bytesEq(mn.namePtr, mn.nameLen, "no_gc" as usize, 5)) ctx.modFlags = ctx.modFlags | 16;
            else if (bytesEq(mn.namePtr, mn.nameLen, "no_alloc" as usize, 8)) ctx.modFlags = ctx.modFlags | 32;
            else if (bytesEq(mn.namePtr, mn.nameLen, "unsafe" as usize, 6)) ctx.modFlags = ctx.modFlags | 64;
          }
          mArg = mn.next;
        }
      }
      aCur = an.next;
    }
  }
  if (i >= cv.count) return 0;
  let dId: i32 = cv.items[i];
  let dk: i32 = cstNode(ctx, dId).kind;

  if (dk == CST_R_FN_DECL || dk == CST_R_IR_FN_DECL || dk == CST_R_MACRO_FN_DECL) {
    return lowerFnDeclCst(ctx, dId);
  }
  if (dk == CST_R_STRUCT_DECL || dk == CST_R_CLASS_DECL) {
    return lowerStructDeclCst(ctx, dId);
  }
  if (dk == CST_R_IMPORT_DECL || dk == CST_R_REEXPORT_DECL) {
    let iv: CstVec = cstChildren(ctx, dId);
    let impPtr: usize = newNode(NK_IMPORT, 1, 1);
    setNodeSpan(ctx, impPtr, dId);
    if (dk == CST_R_REEXPORT_DECL) {
      (impPtr as AstNode).intVal = 1;
    }
    for (let j: i32 = 0; j < iv.count; j++) {
      let cid: i32 = iv.items[j];
      let ck: i32 = cstNode(ctx, cid).kind;
      if (ck == CST_R_IMPORT_LIST || ck == CST_R_REEXPORT_LIST) {
        let lv: CstVec = cstChildren(ctx, cid);
        for (let k: i32 = 0; k < lv.count; k++) {
          let sk: i32 = cstNode(ctx, lv.items[k]).kind;
          if (sk == CST_R_IMPORT_SPEC || sk == CST_R_REEXPORT_SPEC) {
            let sv: CstVec = cstChildren(ctx, lv.items[k]);
            if (sv.count >= 3 && cstTokIs(ctx, sv.items[1], TOK_KW_AS)) {
              let ap: usize = newNode(NK_PROP, 1, 1);
              let an: AstNode = ap as AstNode;
              an.extPtr = cstTextPtr(ctx, sv.items[0]);
              an.extLen = cstTextLen(ctx, sv.items[0]);
              an.namePtr = cstTextPtr(ctx, sv.items[2]);
              an.nameLen = cstTextLen(ctx, sv.items[2]);
              appendChild(impPtr, ap);
            } else if (sv.count >= 1) {
              let ap: usize = newNode(NK_PROP, 1, 1);
              let an: AstNode = ap as AstNode;
              an.extPtr = cstTextPtr(ctx, sv.items[0]);
              an.extLen = cstTextLen(ctx, sv.items[0]);
              an.namePtr = 0;
              an.nameLen = 0;
              appendChild(impPtr, ap);
            }
          }
        }
      } else if (ck == LEX_STR) {
        let lenOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
        (impPtr as AstNode).namePtr = cstUnquote(ctx, cid, lenOut);
        (impPtr as AstNode).nameLen = lenOut[0];
      }
    }
    return impPtr;
  }
  if (dk == CST_R_NEWTYPE_DECL || dk == CST_R_TYPE_ALIAS_DECL) {
    let nv: CstVec = cstChildren(ctx, dId);
    let ntPtr: usize = newNode(NK_NEWTYPE, 1, 1);
    setNodeSpan(ctx, ntPtr, dId);
    let nt: AstNode = ntPtr as AstNode;
    let j: i32 = 0;
    if (j < nv.count && cstNode(ctx, nv.items[j]).kind == CST_R_MODIFIERS) { nt.op = lowerModifiersCst(ctx, nv.items[j]) & 1; j += 1; }
    else if (j < nv.count && cstTokIs(ctx, nv.items[j], TOK_KW_EXPORT)) { nt.op = 1; j += 1; }
    j += 1; // skip `newtype`
    if (j < nv.count) {
      nt.namePtr = cstTextPtr(ctx, nv.items[j]);
      nt.nameLen = cstTextLen(ctx, nv.items[j]);
    }
    for (let k: i32 = j + 1; k < nv.count; k++) {
      if (cstNode(ctx, nv.items[k]).kind == CST_R_TYPE_REF) {
        nt.typeNode = lowerTypeRefCst(ctx, nv.items[k]);
        break;
      }
    }
    let aCur: usize = ctx.annPtr;
    while (aCur != 0) {
      let an: AstNode = aCur as AstNode;
      if (an.nameLen == 4 && load<u8>(an.namePtr) == 117 && load<u8>(an.namePtr + 1) == 110 && load<u8>(an.namePtr + 2) == 105 && load<u8>(an.namePtr + 3) == 116) {
        nt.extPtr = an.extPtr;
        nt.extLen = an.extLen;
      }
      aCur = an.next;
    }
    return ntPtr;
  }
  if (dk == CST_R_ENUM_DECL) {
    let ev: CstVec = cstChildren(ctx, dId);
    let enPtr: usize = newNode(NK_ENUM, 1, 1);
    setNodeSpan(ctx, enPtr, dId);
    let en: AstNode = enPtr as AstNode;
    let j: i32 = 0;
    if (j < ev.count && cstNode(ctx, ev.items[j]).kind == CST_R_MODIFIERS) { en.op = lowerModifiersCst(ctx, ev.items[j]) & 1; j += 1; }
    else if (j < ev.count && cstNode(ctx, ev.items[j]).kind == CST_R_MODIFIERS) { en.op = lowerModifiersCst(ctx, ev.items[j]) & 1; j += 1; }
    else if (j < ev.count && cstTokIs(ctx, ev.items[j], TOK_KW_EXPORT)) { en.op = 1; j += 1; }
    j += 1; // skip `enum`
    if (j < ev.count) {
      en.namePtr = cstTextPtr(ctx, ev.items[j]);
      en.nameLen = cstTextLen(ctx, ev.items[j]);
      j += 1;
    }
    for (let k: i32 = j; k < ev.count; k++) {
      if (cstNode(ctx, ev.items[k]).kind == CST_R_ENUM_VARIANT) {
        let vv: CstVec = cstChildren(ctx, ev.items[k]);
        if (vv.count >= 1) {
          let vPtr: usize = newNode(NK_PROP, 1, 1);
          setNodeSpan(ctx, vPtr, ev.items[k]);
          let vn: AstNode = vPtr as AstNode;
          vn.namePtr = cstTextPtr(ctx, vv.items[0]);
          vn.nameLen = cstTextLen(ctx, vv.items[0]);
          for (let m: i32 = 1; m < vv.count; m++) {
            let mk: i32 = cstNode(ctx, vv.items[m]).kind;
            if (mk == CST_R_EXPR) vn.right = lowerExprCst(ctx, vv.items[m]);
            else if (mk == CST_R_TYPE_REF) vn.typeNode = lowerTypeRefCst(ctx, vv.items[m]);
          }
          appendChild(enPtr, vPtr);
        }
      }
    }
    return enPtr;
  }
  if (dk == CST_R_INTERFACE_DECL) {
    let tv: CstVec = cstChildren(ctx, dId);
    let trPtr: usize = newNode(NK_TRAIT, 1, 1);
    setNodeSpan(ctx, trPtr, dId);
    let tr: AstNode = trPtr as AstNode;
    let j: i32 = 0;
    if (j < tv.count && cstNode(ctx, tv.items[j]).kind == CST_R_MODIFIERS) { tr.op = lowerModifiersCst(ctx, tv.items[j]) & 1; j += 1; }
    else if (j < tv.count && cstTokIs(ctx, tv.items[j], TOK_KW_EXPORT)) { tr.op = 1; j += 1; }
    j += 1;
    if (j < tv.count) {
      tr.namePtr = cstTextPtr(ctx, tv.items[j]);
      tr.nameLen = cstTextLen(ctx, tv.items[j]);
    }
    for (let k: i32 = j + 1; k < tv.count; k++) {
      let tk: i32 = cstNode(ctx, tv.items[k]).kind;
      if (tk == CST_R_FN_DECL || tk == CST_R_METHOD_DECL) {
        ctx.annPtr = 0; ctx.extPtr = 0; ctx.extLen = 0;
        appendChild(trPtr, lowerFnDeclCst(ctx, tv.items[k]));
      }
    }
    return trPtr;
  }
  if (dk == CST_R_EXTEND_DECL) {
    let ev: CstVec = cstChildren(ctx, dId);
    let imPtr: usize = newNode(NK_IMPL, 1, 1);
    setNodeSpan(ctx, imPtr, dId);
    let im: AstNode = imPtr as AstNode;
    let j: i32 = 0;
    if (j < ev.count && cstNode(ctx, ev.items[j]).kind == CST_R_MODIFIERS) { im.op = lowerModifiersCst(ctx, ev.items[j]) & 1; j += 1; }
    else if (j < ev.count && cstTokIs(ctx, ev.items[j], TOK_KW_EXPORT)) { im.op = 1; j += 1; }
    j += 1; // skip `extend`
    if (j < ev.count && cstNode(ctx, ev.items[j]).kind == CST_R_TYPE_PARAMS) {
      im.left = lowerTypeParamsList(ctx, ev.items[j]);
      j += 1;
    }
    if (j < ev.count && cstNode(ctx, ev.items[j]).kind == CST_R_TYPE_REF) {
      im.typeNode = lowerTypeRefCst(ctx, ev.items[j]);
      j += 1;
    }
    while (j < ev.count) {
      let ck: i32 = cstNode(ctx, ev.items[j]).kind;
      if (ck == CST_R_TYPE_LIST && im.nameLen == 0) {
        let tv: CstVec = cstChildren(ctx, ev.items[j]);
        if (tv.count > 0) {
          let firstTy: usize = lowerTypeRefCst(ctx, tv.items[0]);
          let fn0: AstNode = firstTy as AstNode;
          im.namePtr = fn0.namePtr;
          im.nameLen = fn0.nameLen;
        }
      } else if (ck == CST_R_WHERE_CLAUSE) {
        applyWhereClauseBounds(ctx, ev.items[j], im.left);
      } else if (ck == CST_R_FN_DECL || ck == CST_R_METHOD_DECL) {
        ctx.annPtr = 0; ctx.extPtr = 0; ctx.extLen = 0;
        appendChild(imPtr, lowerFnDeclCst(ctx, ev.items[j]));
      }
      j += 1;
    }
    return imPtr;
  }
  if (dk == CST_R_GLOBAL_LET) {
    let gv: CstVec = cstChildren(ctx, dId);
    let gPtr: usize = newNode(NK_GLOBAL_LET, 1, 1);
    setNodeSpan(ctx, gPtr, dId);
    let gn: AstNode = gPtr as AstNode;
    let j: i32 = 0;
    if (j < gv.count && cstNode(ctx, gv.items[j]).kind == CST_R_MODIFIERS) { gn.op = lowerModifiersCst(ctx, gv.items[j]) & 1; j += 1; }
    else if (j < gv.count && cstTokIs(ctx, gv.items[j], TOK_KW_EXPORT)) { gn.op = 1; j += 1; }
    if (j < gv.count) {
      if (cstTokIs(ctx, gv.items[j], TOK_KW_CONST)) gn.intVal = 1;
      j += 1;
    }
    if (j < gv.count) {
      gn.namePtr = cstTextPtr(ctx, gv.items[j]);
      gn.nameLen = cstTextLen(ctx, gv.items[j]);
      j += 1;
    }
    for (let k: i32 = j; k < gv.count; k++) {
      let ck: i32 = cstNode(ctx, gv.items[k]).kind;
      if (ck == CST_R_TYPE_REF) gn.typeNode = lowerTypeRefCst(ctx, gv.items[k]);
      else if (ck == CST_R_EXPR) gn.right = lowerExprCst(ctx, gv.items[k]);
    }
    return gPtr;
  }
  if (dk == CST_R_META_DECL) {
    let mv: CstVec = cstChildren(ctx, dId);
    let mPtr: usize = newNode(NK_METACLASS, 1, 1);
    setNodeSpan(ctx, mPtr, dId);
    let mn: AstNode = mPtr as AstNode;
    let j: i32 = 0;
    if (j < mv.count && cstNode(ctx, mv.items[j]).kind == CST_R_MODIFIERS) { mn.op = lowerModifiersCst(ctx, mv.items[j]) & 1; j += 1; }
    else if (j < mv.count && cstTokIs(ctx, mv.items[j], TOK_KW_EXPORT)) { mn.op = 1; j += 1; }
    j += 1; // skip `meta`
    if (j < mv.count) {
      mn.namePtr = cstTextPtr(ctx, mv.items[j]);
      mn.nameLen = cstTextLen(ctx, mv.items[j]);
      j += 1;
    }
    if (ctx.annPtr != 0) mn.extra = ctx.annPtr;
    for (let k: i32 = j; k < mv.count; k++) {
      let ck: i32 = cstNode(ctx, mv.items[k]).kind;
      if (ck == CST_R_TYPE_REF) mn.left = lowerTypeRefCst(ctx, mv.items[k]);
      else if (ck == CST_R_RECORD_BODY) lowerRecordBodyInto(ctx, mv.items[k], mPtr);
    }
    return mPtr;
  }
  if (dk == CST_R_ENTITY_DECL) {
    let ev: CstVec = cstChildren(ctx, dId);
    let ePtr: usize = newNode(NK_ENTITY, 1, 1);
    setNodeSpan(ctx, ePtr, dId);
    let en: AstNode = ePtr as AstNode;
    let j: i32 = 0;
    if (j < ev.count && cstNode(ctx, ev.items[j]).kind == CST_R_MODIFIERS) { en.op = lowerModifiersCst(ctx, ev.items[j]) & 1; j += 1; }
    else if (j < ev.count && cstNode(ctx, ev.items[j]).kind == CST_R_MODIFIERS) { en.op = lowerModifiersCst(ctx, ev.items[j]) & 1; j += 1; }
    else if (j < ev.count && cstTokIs(ctx, ev.items[j], TOK_KW_EXPORT)) { en.op = 1; j += 1; }
    if (j < ev.count && !cstTokIs(ctx, ev.items[j], TOK_KW_ENTITY)) {
      let metaTy: usize = newNode(NK_TYPE_NAMED, 1, 1);
      setNodeSpan(ctx, metaTy, ev.items[j]);
      (metaTy as AstNode).namePtr = cstTextPtr(ctx, ev.items[j]);
      (metaTy as AstNode).nameLen = cstTextLen(ctx, ev.items[j]);
      en.typeNode = metaTy;
    }
    j += 1;
    if (j < ev.count) {
      en.namePtr = cstTextPtr(ctx, ev.items[j]);
      en.nameLen = cstTextLen(ctx, ev.items[j]);
      j += 1;
    }
    if (ctx.annPtr != 0) en.extra = ctx.annPtr;
    for (let k: i32 = j; k < ev.count; k++) {
      let ck: i32 = cstNode(ctx, ev.items[k]).kind;
      if (ck == CST_R_TYPE_REF) en.left = lowerTypeRefCst(ctx, ev.items[k]);
      else if (ck == CST_R_RECORD_BODY) lowerRecordBodyInto(ctx, ev.items[k], ePtr);
    }
    return ePtr;
  }
  if (dk == CST_R_PREFIX_DECL) return lowerPrefixDeclCst(ctx, dId);
  if (dk == CST_R_COMPTIME_IF_STMT) return lowerIfStmtCst(ctx, dId);
  if (
    dk == CST_R_IF_STMT ||
    dk == CST_R_WHILE_STMT ||
    dk == CST_R_FOR_STMT ||
    dk == CST_R_SWITCH_STMT ||
    dk == CST_R_WITH_STMT ||
    dk == CST_R_RETURN_STMT ||
    dk == CST_R_DEFER_STMT
  ) {
    return lowerStmtCst(ctx, dId);
  }
  if (dk == CST_R_EXPR || dk == CST_R_STMT_EXPR) {
    let ePtr: usize = lowerExprCst(ctx, dId);
    if (i + 1 < cv.count && cstNode(ctx, cv.items[i + 1]).firstChild < 0 && cstLitEq(ctx, cv.items[i + 1], ";" as usize)) {
      let esPtr: usize = newNode(NK_EXPR_STMT, 1, 1);
      setNodeSpan(ctx, esPtr, dId);
      (esPtr as AstNode).left = ePtr;
      return esPtr;
    }
    return ePtr;
  }
  return 0;
}

export function isTopExecStmtKind(kind: i32): bool {
  return (
    kind == NK_EXPR_STMT ||
    kind == NK_IF ||
    kind == NK_WHILE ||
    kind == NK_FOR ||
    kind == NK_FOR_IN ||
    kind == NK_MATCH ||
    kind == NK_WITH ||
    kind == NK_RETURN ||
    kind == NK_DEFER ||
    kind == NK_BLOCK
  );
}

@unsafe
export function hasTopExecStmts(progPtr: usize): bool {
  if (progPtr == 0) return false;
  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    if (isTopExecStmtKind((cur as AstNode).kind)) return true;
    cur = (cur as AstNode).next;
  }
  return false;
}

@unsafe
export function synthesizeMainFromTopStmts(progPtr: usize): i32 {
  if (progPtr == 0) return 0;
  let prog: AstNode = progPtr as AstNode;
  let hasMain: bool = false;
  let hasExec: bool = false;
  let firstLine: i32 = 1;
  let firstCol: i32 = 1;

  let cur: usize = prog.firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && bytesEq(d.namePtr, d.nameLen, "main" as usize, 4)) {
      hasMain = true;
    } else if (isTopExecStmtKind(d.kind)) {
      if (!hasExec) {
        firstLine = d.line;
        firstCol = d.col;
      }
      hasExec = true;
    }
    cur = d.next;
  }

  if (!hasExec) return 0;
  if (hasMain) return -1;

  let blkPtr: usize = newNode(NK_BLOCK, firstLine, firstCol);
  let declHead: usize = 0;
  let declTail: usize = 0;

  cur = prog.firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    let nxt: usize = d.next;
    d.next = 0;
    if (isTopExecStmtKind(d.kind)) {
      appendChild(blkPtr, cur);
    } else {
      if (declHead == 0) declHead = cur;
      else (declTail as AstNode).next = cur;
      declTail = cur;
    }
    cur = nxt;
  }
  prog.firstChild = declHead;

  // Append implicit `return 0;` so `main(): i32` always returns a valid exit code.
  let retZero: usize = newNode(NK_INT, firstLine, firstCol);
  let retStmt: usize = newNode(NK_RETURN, firstLine, firstCol);
  (retStmt as AstNode).left = retZero;
  appendChild(blkPtr, retStmt);

  let retTy: usize = newNode(NK_TYPE_NAMED, firstLine, firstCol);
  let retTyNode: AstNode = retTy as AstNode;
  retTyNode.namePtr = "i32" as usize;
  retTyNode.nameLen = 3;

  let fnPtr: usize = newNode(NK_FN, firstLine, firstCol);
  let fnNode: AstNode = fnPtr as AstNode;
  fnNode.namePtr = "main" as usize;
  fnNode.nameLen = 4;
  fnNode.op = 1; // export
  fnNode.extra = retTy;
  fnNode.right = blkPtr;
  appendChild(progPtr, fnPtr);
  return 1;
}

@unsafe
function lowerTopDeclsInto(ctx: CstCtx, nodeId: i32, progPtr: usize): void {
  let ch: i32 = cstNode(ctx, nodeId).firstChild;
  while (ch >= 0) {
    let cn: CstNode = cstNode(ctx, ch);
    if (cn.kind == CST_R_TOP_DECL) {
      let d: usize = lowerTopDeclCst(ctx, ch);
      if (d != 0) appendChild(progPtr, d);
    } else if (cn.kind != CST_ERROR && cn.firstChild >= 0 && !cstIsNamedRule(cn.kind)) {
      lowerTopDeclsInto(ctx, ch, progPtr);
    }
    ch = cn.nextSibling;
  }
}

@unsafe
export function prepareGlrLeaves(arenaPtr: usize, rootId: i32, srcPtr: usize): usize {
  lastLowerErrCount = 0;
  let scMark: usize = scratchMark();
  let ctx: CstCtx = (scratchAlloc(sizeof(CstCtx))) as CstCtx;
  ctx.arenaPtr = arenaPtr;
  ctx.srcPtr = srcPtr;
  ctx.lcBuf = scratchAlloc(16);
  ctx.scMark = scMark;
  let a: CstArena = arenaPtr as CstArena;
  let maxOff: i32 = a.srcLen;
  if (rootId >= 0) {
    let rn: CstNode = cstNode(ctx, rootId);
    if (rn.end > maxOff) maxOff = rn.end;
  }
  buildLineStarts(ctx, maxOff);
  return (ctx as usize);
}

@unsafe
export function lowerPreparedGlrLeaves(ctxPtr: usize, rootId: i32): usize {
  let ctx: CstCtx = ctxPtr as CstCtx;
  let scMark: usize = ctx.scMark;
  let prog: usize = newNode(NK_PROGRAM, 1, 1);
  if (rootId >= 0) {
    lowerTopDeclsInto(ctx, rootId, prog);
  }
  scratchReset(scMark);
  return prog;
}

@unsafe
export function lowerGlrCstToAst(arenaPtr: usize, rootId: i32, srcPtr: usize): usize {
  let ctxPtr: usize = prepareGlrLeaves(arenaPtr, rootId, srcPtr);
  return lowerPreparedGlrLeaves(ctxPtr, rootId);
}
