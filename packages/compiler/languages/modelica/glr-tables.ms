// Auto-generated idiomatic ModelScript AOT GLR parser (delta-VLQ64 tables)
import { alloc, arenaInit } from "../../stage0/arena";
import { dslAddBlockComment, dslAddKeyword, dslAddKeywordLang, dslAddLineComment, dslAddOp, dslNewLexer, dslSetCaseInsensitive, dslSetDefaultComments, dslSetSingleQuoteIdent, dslTokenize } from "../../dsl/automata";
import { CST_ERROR, CstArena, CstNode, cstChildByField, cstNewArena, cstNewNode, cstNodePtr } from "../../dsl/linear-cst";
import { glrPrecSet, glrPrecTableNew, glrSetActivePrecTable } from "../../dsl/glr-disambig";
import { glrParse, GlrTable } from "../../dsl/glr-runtime";

export const GLR_NUM_STATES: i32 = 801;
export const GLR_NUM_TERMS: i32 = 94;
export const GLR_NUM_PRODS: i32 = 597;

export enum AotRuleKind {
  Program = 102,
  WithinClause = 105,
  TopClass = 106,
  ClassDefinition = 109,
  Name = 113,
  QuotedOp = 114,
  ClassIdent = 134,
  TypeSpecifier = 136,
  ClassPrefixes = 143,
  ClassSpecifier = 144,
  ClassKind = 145,
  LongClassSpecifier = 163,
  ShortClassSpecifier = 164,
  DerClassSpecifier = 165,
  ClassModification = 169,
  DescriptionString = 171,
  Composition = 172,
  TypePrefix = 182,
  ArraySubscripts = 184,
  Description = 186,
  EnumList = 195,
  EnumerationLiteral = 202,
  ElementList = 206,
  CompSection = 208,
  ExternalTail = 210,
  EquationSection = 213,
  AlgorithmSection = 214,
  ExternalClause = 215,
  AnnotationClause = 218,
  ExternalFunctionCall = 223,
  ComponentReference = 225,
  ExpressionList = 227,
  Element = 232,
  ElemPrefix = 233,
  ImportClause = 237,
  ExtendsClause = 238,
  ComponentClause = 243,
  ConstrainingClause = 246,
  ImportSuffix = 252,
  ImportList = 256,
  ClassOrInhModification = 262,
  ArgOrInhList = 268,
  ArgOrInh = 269,
  Argument = 272,
  InheritanceModification = 273,
  ConnectEquation = 276,
  ComponentList = 279,
  FlowStream = 282,
  VarPrefix = 285,
  DirPrefix = 289,
  ComponentDeclaration = 295,
  Declaration = 298,
  ConditionAttribute = 300,
  Expression = 302,
  Modification = 307,
  ModificationExpression = 310,
  ArgumentList = 312,
  ElementModOrRepl = 315,
  ElementRedeclaration = 316,
  ElementModification = 321,
  ElementReplaceable = 322,
  ComponentClause1 = 328,
  SomeEquation = 339,
  Statement = 345,
  IfEquation = 350,
  ForEquation = 351,
  WhenEquation = 352,
  FunctionCallArgs = 358,
  OutputExpressionList = 361,
  FunctionCall = 362,
  IfStatement = 364,
  ForStatement = 365,
  WhileStatement = 366,
  WhenStatement = 367,
  ElseifEqBranch = 368,
  ElseifStmtBranch = 384,
  ForIndices = 395,
  ForIndex = 402,
  ElsewhenEqBranch = 412,
  ElsewhenStmtBranch = 422,
  ElseifExpr = 429,
  IfExpression = 430,
  RelOp = 432,
  AddOp = 433,
  MulOp = 434,
  PowOp = 435,
  SimpleExpression = 436,
  LogicalExpr = 437,
  LogicalTerm = 438,
  LogicalFactor = 442,
  Relation = 447,
  ArithmeticExpr = 448,
  Term = 449,
  Factor = 454,
  PostfixExpr = 457,
  Primary = 458,
  TrailingDotFloat = 459,
  FunctionArguments = 469,
  MatrixRows = 475,
  ArrayArguments = 478,
  CompRefSeg = 481,
  FunctionPartialApplication = 487,
  FunctionArgument = 490,
  NamedArguments = 493,
  NamedArgument = 508,
  OptExpr = 513,
  Subscript = 519
}

export enum AotFieldKind {
  Name = 1,
  Type = 2,
  Cond = 3,
  Value = 4
}

export const CST_R_PROGRAM: i32 = 102;
export const CST_R_WITHIN_CLAUSE: i32 = 105;
export const CST_R_TOP_CLASS: i32 = 106;
export const TOK_KW_FINAL: i32 = 100;
export const CST_R_CLASS_DEFINITION: i32 = 109;
export const TOK_KW_WITHIN: i32 = 101;
export const CST_R_NAME: i32 = 113;
export const CST_R_QUOTED_OP: i32 = 114;
export const CST_R_CLASS_IDENT: i32 = 134;
export const CST_R_TYPE_SPECIFIER: i32 = 136;
export const TOK_KW_ENCAPSULATED: i32 = 102;
export const CST_R_CLASS_PREFIXES: i32 = 143;
export const CST_R_CLASS_SPECIFIER: i32 = 144;
export const CST_R_CLASS_KIND: i32 = 145;
export const TOK_KW_CLASS: i32 = 103;
export const TOK_KW_MODEL: i32 = 104;
export const TOK_KW_BLOCK: i32 = 105;
export const TOK_KW_TYPE: i32 = 106;
export const TOK_KW_PACKAGE: i32 = 107;
export const TOK_KW_RECORD: i32 = 108;
export const TOK_KW_CONNECTOR: i32 = 109;
export const TOK_KW_FUNCTION: i32 = 110;
export const TOK_KW_EXPANDABLE: i32 = 111;
export const TOK_KW_PURE: i32 = 112;
export const TOK_KW_IMPURE: i32 = 113;
export const TOK_KW_OPERATOR: i32 = 114;
export const TOK_KW_PARTIAL: i32 = 115;
export const CST_R_LONG_CLASS_SPECIFIER: i32 = 163;
export const CST_R_SHORT_CLASS_SPECIFIER: i32 = 164;
export const CST_R_DER_CLASS_SPECIFIER: i32 = 165;
export const TOK_KW_EXTENDS: i32 = 116;
export const CST_R_CLASS_MODIFICATION: i32 = 169;
export const CST_R_DESCRIPTION_STRING: i32 = 171;
export const CST_R_COMPOSITION: i32 = 172;
export const TOK_KW_END: i32 = 117;
export const CST_R_TYPE_PREFIX: i32 = 182;
export const CST_R_ARRAY_SUBSCRIPTS: i32 = 184;
export const CST_R_DESCRIPTION: i32 = 186;
export const TOK_KW_ENUMERATION: i32 = 118;
export const CST_R_ENUM_LIST: i32 = 195;
export const TOK_KW_DER: i32 = 119;
export const CST_R_ENUMERATION_LITERAL: i32 = 202;
export const CST_R_ELEMENT_LIST: i32 = 206;
export const CST_R_COMP_SECTION: i32 = 208;
export const CST_R_EXTERNAL_TAIL: i32 = 210;
export const TOK_KW_PUBLIC: i32 = 120;
export const TOK_KW_PROTECTED: i32 = 121;
export const CST_R_EQUATION_SECTION: i32 = 213;
export const CST_R_ALGORITHM_SECTION: i32 = 214;
export const CST_R_EXTERNAL_CLAUSE: i32 = 215;
export const CST_R_ANNOTATION_CLAUSE: i32 = 218;
export const TOK_KW_EXTERNAL: i32 = 122;
export const CST_R_EXTERNAL_FUNCTION_CALL: i32 = 223;
export const CST_R_COMPONENT_REFERENCE: i32 = 225;
export const CST_R_EXPRESSION_LIST: i32 = 227;
export const CST_R_ELEMENT: i32 = 232;
export const CST_R_ELEM_PREFIX: i32 = 233;
export const TOK_KW_REDECLARE: i32 = 123;
export const TOK_KW_INNER: i32 = 124;
export const TOK_KW_OUTER: i32 = 125;
export const CST_R_IMPORT_CLAUSE: i32 = 237;
export const CST_R_EXTENDS_CLAUSE: i32 = 238;
export const TOK_KW_REPLACEABLE: i32 = 126;
export const CST_R_COMPONENT_CLAUSE: i32 = 243;
export const CST_R_CONSTRAINING_CLAUSE: i32 = 246;
export const TOK_KW_IMPORT: i32 = 127;
export const CST_R_IMPORT_SUFFIX: i32 = 252;
export const CST_R_IMPORT_LIST: i32 = 256;
export const CST_R_CLASS_OR_INH_MODIFICATION: i32 = 262;
export const TOK_KW_CONSTRAINEDBY: i32 = 128;
export const CST_R_ARG_OR_INH_LIST: i32 = 268;
export const CST_R_ARG_OR_INH: i32 = 269;
export const CST_R_ARGUMENT: i32 = 272;
export const CST_R_INHERITANCE_MODIFICATION: i32 = 273;
export const TOK_KW_BREAK: i32 = 129;
export const CST_R_CONNECT_EQUATION: i32 = 276;
export const CST_R_COMPONENT_LIST: i32 = 279;
export const CST_R_FLOW_STREAM: i32 = 282;
export const TOK_KW_FLOW: i32 = 130;
export const TOK_KW_STREAM: i32 = 131;
export const CST_R_VAR_PREFIX: i32 = 285;
export const TOK_KW_DISCRETE: i32 = 132;
export const TOK_KW_PARAMETER: i32 = 133;
export const TOK_KW_CONSTANT: i32 = 134;
export const CST_R_DIR_PREFIX: i32 = 289;
export const TOK_KW_INPUT: i32 = 135;
export const TOK_KW_OUTPUT: i32 = 136;
export const CST_R_COMPONENT_DECLARATION: i32 = 295;
export const CST_R_DECLARATION: i32 = 298;
export const CST_R_CONDITION_ATTRIBUTE: i32 = 300;
export const TOK_KW_IF: i32 = 137;
export const CST_R_EXPRESSION: i32 = 302;
export const CST_R_MODIFICATION: i32 = 307;
export const CST_R_MODIFICATION_EXPRESSION: i32 = 310;
export const CST_R_ARGUMENT_LIST: i32 = 312;
export const CST_R_ELEMENT_MOD_OR_REPL: i32 = 315;
export const CST_R_ELEMENT_REDECLARATION: i32 = 316;
export const TOK_KW_EACH: i32 = 138;
export const CST_R_ELEMENT_MODIFICATION: i32 = 321;
export const CST_R_ELEMENT_REPLACEABLE: i32 = 322;
export const CST_R_COMPONENT_CLAUSE1: i32 = 328;
export const TOK_KW_INITIAL: i32 = 139;
export const TOK_KW_EQUATION: i32 = 140;
export const CST_R_SOME_EQUATION: i32 = 339;
export const TOK_KW_ALGORITHM: i32 = 141;
export const CST_R_STATEMENT: i32 = 345;
export const CST_R_IF_EQUATION: i32 = 350;
export const CST_R_FOR_EQUATION: i32 = 351;
export const CST_R_WHEN_EQUATION: i32 = 352;
export const CST_R_FUNCTION_CALL_ARGS: i32 = 358;
export const CST_R_OUTPUT_EXPRESSION_LIST: i32 = 361;
export const CST_R_FUNCTION_CALL: i32 = 362;
export const TOK_KW_RETURN: i32 = 142;
export const CST_R_IF_STATEMENT: i32 = 364;
export const CST_R_FOR_STATEMENT: i32 = 365;
export const CST_R_WHILE_STATEMENT: i32 = 366;
export const CST_R_WHEN_STATEMENT: i32 = 367;
export const CST_R_ELSEIF_EQ_BRANCH: i32 = 368;
export const TOK_KW_ELSEIF: i32 = 143;
export const TOK_KW_THEN: i32 = 144;
export const TOK_KW_ELSE: i32 = 145;
export const CST_R_ELSEIF_STMT_BRANCH: i32 = 384;
export const TOK_KW_FOR: i32 = 146;
export const CST_R_FOR_INDICES: i32 = 395;
export const TOK_KW_LOOP: i32 = 147;
export const CST_R_FOR_INDEX: i32 = 402;
export const TOK_KW_IN: i32 = 148;
export const TOK_KW_WHILE: i32 = 149;
export const CST_R_ELSEWHEN_EQ_BRANCH: i32 = 412;
export const TOK_KW_ELSEWHEN: i32 = 150;
export const TOK_KW_WHEN: i32 = 151;
export const CST_R_ELSEWHEN_STMT_BRANCH: i32 = 422;
export const TOK_KW_CONNECT: i32 = 152;
export const CST_R_ELSEIF_EXPR: i32 = 429;
export const CST_R_IF_EXPRESSION: i32 = 430;
export const CST_R_REL_OP: i32 = 432;
export const CST_R_ADD_OP: i32 = 433;
export const CST_R_MUL_OP: i32 = 434;
export const CST_R_POW_OP: i32 = 435;
export const CST_R_SIMPLE_EXPRESSION: i32 = 436;
export const CST_R_LOGICAL_EXPR: i32 = 437;
export const CST_R_LOGICAL_TERM: i32 = 438;
export const TOK_KW_OR: i32 = 153;
export const CST_R_LOGICAL_FACTOR: i32 = 442;
export const TOK_KW_AND: i32 = 154;
export const TOK_KW_NOT: i32 = 155;
export const CST_R_RELATION: i32 = 447;
export const CST_R_ARITHMETIC_EXPR: i32 = 448;
export const CST_R_TERM: i32 = 449;
export const CST_R_FACTOR: i32 = 454;
export const CST_R_POSTFIX_EXPR: i32 = 457;
export const CST_R_PRIMARY: i32 = 458;
export const CST_R_TRAILING_DOT_FLOAT: i32 = 459;
export const TOK_KW_FALSE: i32 = 156;
export const TOK_KW_TRUE: i32 = 157;
export const TOK_KW_TIME: i32 = 158;
export const CST_R_FUNCTION_ARGUMENTS: i32 = 469;
export const CST_R_MATRIX_ROWS: i32 = 475;
export const CST_R_ARRAY_ARGUMENTS: i32 = 478;
export const CST_R_COMP_REF_SEG: i32 = 481;
export const CST_R_FUNCTION_PARTIAL_APPLICATION: i32 = 487;
export const CST_R_FUNCTION_ARGUMENT: i32 = 490;
export const CST_R_NAMED_ARGUMENTS: i32 = 493;
export const CST_R_NAMED_ARGUMENT: i32 = 508;
export const CST_R_OPT_EXPR: i32 = 513;
export const CST_R_SUBSCRIPT: i32 = 519;
export const TOK_KW_ANNOTATION: i32 = 159;

export function aotGlrIsNamedRule(kind: i32): bool {
  switch (kind) {
    102 => { return true; },
    105 => { return true; },
    106 => { return true; },
    109 => { return true; },
    113 => { return true; },
    114 => { return true; },
    134 => { return true; },
    136 => { return true; },
    143 => { return true; },
    144 => { return true; },
    145 => { return true; },
    163 => { return true; },
    164 => { return true; },
    165 => { return true; },
    169 => { return true; },
    171 => { return true; },
    172 => { return true; },
    182 => { return true; },
    184 => { return true; },
    186 => { return true; },
    195 => { return true; },
    202 => { return true; },
    206 => { return true; },
    208 => { return true; },
    210 => { return true; },
    213 => { return true; },
    214 => { return true; },
    215 => { return true; },
    218 => { return true; },
    223 => { return true; },
    225 => { return true; },
    227 => { return true; },
    232 => { return true; },
    233 => { return true; },
    237 => { return true; },
    238 => { return true; },
    243 => { return true; },
    246 => { return true; },
    252 => { return true; },
    256 => { return true; },
    262 => { return true; },
    268 => { return true; },
    269 => { return true; },
    272 => { return true; },
    273 => { return true; },
    276 => { return true; },
    279 => { return true; },
    282 => { return true; },
    285 => { return true; },
    289 => { return true; },
    295 => { return true; },
    298 => { return true; },
    300 => { return true; },
    302 => { return true; },
    307 => { return true; },
    310 => { return true; },
    312 => { return true; },
    315 => { return true; },
    316 => { return true; },
    321 => { return true; },
    322 => { return true; },
    328 => { return true; },
    339 => { return true; },
    345 => { return true; },
    350 => { return true; },
    351 => { return true; },
    352 => { return true; },
    358 => { return true; },
    361 => { return true; },
    362 => { return true; },
    364 => { return true; },
    365 => { return true; },
    366 => { return true; },
    367 => { return true; },
    368 => { return true; },
    384 => { return true; },
    395 => { return true; },
    402 => { return true; },
    412 => { return true; },
    422 => { return true; },
    429 => { return true; },
    430 => { return true; },
    432 => { return true; },
    433 => { return true; },
    434 => { return true; },
    435 => { return true; },
    436 => { return true; },
    437 => { return true; },
    438 => { return true; },
    442 => { return true; },
    447 => { return true; },
    448 => { return true; },
    449 => { return true; },
    454 => { return true; },
    457 => { return true; },
    458 => { return true; },
    459 => { return true; },
    469 => { return true; },
    475 => { return true; },
    478 => { return true; },
    481 => { return true; },
    487 => { return true; },
    490 => { return true; },
    493 => { return true; },
    508 => { return true; },
    513 => { return true; },
    519 => { return true; },
    _ => { return false; }
  }
}

export const CST_F_NAME: i32 = 1;
@inline
export function cstField_name(arenaPtr: usize, nodeId: i32): i32 {
  return cstChildByField(arenaPtr, nodeId, 1);
}
export const CST_F_TYPE: i32 = 2;
@inline
export function cstField_type(arenaPtr: usize, nodeId: i32): i32 {
  return cstChildByField(arenaPtr, nodeId, 2);
}
export const CST_F_COND: i32 = 3;
@inline
export function cstField_cond(arenaPtr: usize, nodeId: i32): i32 {
  return cstChildByField(arenaPtr, nodeId, 3);
}
export const CST_F_VALUE: i32 = 4;
@inline
export function cstField_value(arenaPtr: usize, nodeId: i32): i32 {
  return cstChildByField(arenaPtr, nodeId, 4);
}

export struct AotParseResult {
  arena: usize;
  root: i32;
  errorCount: i32;
}

let lastArenaPtr: usize = 0;
let lastRootId: i32 = -1;
let cachedTblPtr: usize = 0;
let cachedTermMapPtr: usize = 0;
let cachedPrecTblPtr: usize = 0;
export function aotGlrAlloc(bytes: i32): usize { return alloc(bytes); }
export function aotGlrLastArena(): usize { return lastArenaPtr; }
export function aotGlrLastRoot(): i32 { return lastRootId; }
export function aotGlrNumStates(): i32 { return 801; }
export function aotGlrNumProds(): i32 { return 597; }

@inline
function decodeB64(c: i32): i32 {
  if (c >= 65 && c <= 90) return c - 65;
  if (c >= 97 && c <= 122) return c - 71;
  if (c >= 48 && c <= 57) return c + 4;
  return 62 if c == 43 else 63;
}

@unsafe
function decodeSparseVlq(strPtr: usize, strLen: i32, dstPtr: usize, initIdx: i32): void {
  let curIdx: i32 = initIdx;
  let p: i32 = 0;
  while (p < strLen) {
    let delta: i32 = 0;
    let sh: i32 = 0;
    while (p < strLen) {
      let c: i32 = decodeB64(load<u8>(strPtr + (p as usize)) as i32);
      p += 1;
      delta = delta | ((c & 31) << sh);
      sh += 5;
      if ((c & 32) == 0) break;
    }
    curIdx += delta;
    let loTag: i32 = 0;
    sh = 0;
    while (p < strLen) {
      let c: i32 = decodeB64(load<u8>(strPtr + (p as usize)) as i32);
      p += 1;
      loTag = loTag | ((c & 31) << sh);
      sh += 5;
      if ((c & 32) == 0) break;
    }
    let val: i32 = (loTag >> 1) & 0xffffff;
    if ((loTag & 1) != 0) {
      let hi8: i32 = 0;
      sh = 0;
      while (p < strLen) {
        let c: i32 = decodeB64(load<u8>(strPtr + (p as usize)) as i32);
        p += 1;
        hi8 = hi8 | ((c & 31) << sh);
        sh += 5;
        if ((c & 32) == 0) break;
      }
      val = (hi8 << 24) | val;
    }
    store<i32>(dstPtr + ((curIdx * 4) as usize), val);
  }
}

export function aotGlrCountErrors(nodeId: i32, depth: i32): i32 {
  if (lastArenaPtr == 0 || depth > 1024 || nodeId < 0) return 0;
  let n: CstNode = ((cstNodePtr(lastArenaPtr, nodeId)) as CstNode);
  let cnt: i32 = 1 if n.kind == CST_ERROR else 0;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    cnt += aotGlrCountErrors(ch, depth + 1);
    ch = ((cstNodePtr(lastArenaPtr, ch)) as CstNode).nextSibling;
  }
  return cnt;
}

export function parseWithAotGlr(srcPtr: usize, srcLen: i32): i32 {
  arenaInit(32);
  let lexPtr: usize = dslNewLexer(srcPtr, srcLen);
  dslAddKeyword(lexPtr, "final" as usize, 5, 100);
  dslAddKeyword(lexPtr, "within" as usize, 6, 101);
  dslAddOp(lexPtr, ".+" as usize, 2, 500);
  dslAddOp(lexPtr, ".-" as usize, 2, 501);
  dslAddOp(lexPtr, ".*" as usize, 2, 502);
  dslAddOp(lexPtr, "./" as usize, 2, 503);
  dslAddOp(lexPtr, ".^" as usize, 2, 504);
  dslAddOp(lexPtr, "==" as usize, 2, 505);
  dslAddOp(lexPtr, "<>" as usize, 2, 506);
  dslAddOp(lexPtr, "<=" as usize, 2, 507);
  dslAddOp(lexPtr, ">=" as usize, 2, 508);
  dslAddKeyword(lexPtr, "encapsulated" as usize, 12, 102);
  dslAddKeyword(lexPtr, "class" as usize, 5, 103);
  dslAddKeyword(lexPtr, "model" as usize, 5, 104);
  dslAddKeyword(lexPtr, "block" as usize, 5, 105);
  dslAddKeyword(lexPtr, "type" as usize, 4, 106);
  dslAddKeyword(lexPtr, "package" as usize, 7, 107);
  dslAddKeyword(lexPtr, "record" as usize, 6, 108);
  dslAddKeyword(lexPtr, "connector" as usize, 9, 109);
  dslAddKeyword(lexPtr, "function" as usize, 8, 110);
  dslAddKeyword(lexPtr, "expandable" as usize, 10, 111);
  dslAddKeyword(lexPtr, "pure" as usize, 4, 112);
  dslAddKeyword(lexPtr, "impure" as usize, 6, 113);
  dslAddKeyword(lexPtr, "operator" as usize, 8, 114);
  dslAddKeyword(lexPtr, "partial" as usize, 7, 115);
  dslAddKeyword(lexPtr, "extends" as usize, 7, 116);
  dslAddKeyword(lexPtr, "end" as usize, 3, 117);
  dslAddKeyword(lexPtr, "enumeration" as usize, 11, 118);
  dslAddKeyword(lexPtr, "der" as usize, 3, 119);
  dslAddKeyword(lexPtr, "public" as usize, 6, 120);
  dslAddKeyword(lexPtr, "protected" as usize, 9, 121);
  dslAddKeyword(lexPtr, "external" as usize, 8, 122);
  dslAddKeyword(lexPtr, "redeclare" as usize, 9, 123);
  dslAddKeyword(lexPtr, "inner" as usize, 5, 124);
  dslAddKeyword(lexPtr, "outer" as usize, 5, 125);
  dslAddKeyword(lexPtr, "replaceable" as usize, 11, 126);
  dslAddKeyword(lexPtr, "import" as usize, 6, 127);
  dslAddKeyword(lexPtr, "constrainedby" as usize, 13, 128);
  dslAddKeyword(lexPtr, "break" as usize, 5, 129);
  dslAddKeyword(lexPtr, "flow" as usize, 4, 130);
  dslAddKeyword(lexPtr, "stream" as usize, 6, 131);
  dslAddKeyword(lexPtr, "discrete" as usize, 8, 132);
  dslAddKeyword(lexPtr, "parameter" as usize, 9, 133);
  dslAddKeyword(lexPtr, "constant" as usize, 8, 134);
  dslAddKeyword(lexPtr, "input" as usize, 5, 135);
  dslAddKeyword(lexPtr, "output" as usize, 6, 136);
  dslAddKeyword(lexPtr, "if" as usize, 2, 137);
  dslAddKeyword(lexPtr, "each" as usize, 4, 138);
  dslAddKeyword(lexPtr, "initial" as usize, 7, 139);
  dslAddKeyword(lexPtr, "equation" as usize, 8, 140);
  dslAddKeyword(lexPtr, "algorithm" as usize, 9, 141);
  dslAddOp(lexPtr, ":=" as usize, 2, 509);
  dslAddKeyword(lexPtr, "return" as usize, 6, 142);
  dslAddKeyword(lexPtr, "elseif" as usize, 6, 143);
  dslAddKeyword(lexPtr, "then" as usize, 4, 144);
  dslAddKeyword(lexPtr, "else" as usize, 4, 145);
  dslAddKeyword(lexPtr, "for" as usize, 3, 146);
  dslAddKeyword(lexPtr, "loop" as usize, 4, 147);
  dslAddKeyword(lexPtr, "in" as usize, 2, 148);
  dslAddKeyword(lexPtr, "while" as usize, 5, 149);
  dslAddKeyword(lexPtr, "elsewhen" as usize, 8, 150);
  dslAddKeyword(lexPtr, "when" as usize, 4, 151);
  dslAddKeyword(lexPtr, "connect" as usize, 7, 152);
  dslAddKeyword(lexPtr, "or" as usize, 2, 153);
  dslAddKeyword(lexPtr, "and" as usize, 3, 154);
  dslAddKeyword(lexPtr, "not" as usize, 3, 155);
  dslAddKeyword(lexPtr, "false" as usize, 5, 156);
  dslAddKeyword(lexPtr, "true" as usize, 4, 157);
  dslAddKeyword(lexPtr, "time" as usize, 4, 158);
  dslAddKeyword(lexPtr, "annotation" as usize, 10, 159);
  if (cachedTblPtr == 0) {
    let tblPtr: usize = alloc(sizeof(GlrTable));
    let tbl: GlrTable = (tblPtr as GlrTable);
    tbl.numStates = 801;
    tbl.numTerms = 94;
    tbl.numNonTerms = 333;
    tbl.actionPtr = alloc(301192);
    tbl.gotoPtr = alloc(1066948);
    tbl.ruleLhsPtr = alloc(2396);
    tbl.ruleLenPtr = alloc(2396);
    tbl.ruleKindPtr = alloc(2396);
    tbl.conflictPtr = alloc(68);
    let termMapPtr: usize = alloc(384);

  decodeSparseVlq("AJCBJCCJCUJCBJCBJCBJCBJCBJCBJCBJCBJCBJCBJCBJCBJCBJC6BBD+CHBBRBCTBUPCBPCBPCBPCBPCBPCBPCBPCBPCBPCBPCBPCBPCBPC6BLC+CHCBHCCHCUHCBHCBHCBHCBHCBHCBHCBHCBHCBHCBHCBHCBHCBHC6BDCBDCCDCUDCBDCBDCBDCBDCBDCBDCBDCBDCBDCBDCBDCBDCBDC6BFCBFCCFCUFCBFCBFCBFCBFCBFCBFCBFCBFCBFCBFCBFCBFCBFCxCZBB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCxCNCBNCBNCBNCBNCBNCBNCBNCBNCBNCBNCBNCBNCBNC8BVCChBBRjBBBnBBqCpBB0DlECBlECBlECBlECBlECBlECBlECBlECBlECBlECBlECBlECBvBByC7CCB7CCB7CCB7CCB7CCB7CCB7CCB7CCB7CCB7CCB7CCB7CCB7CC8BxBB+CTCUzBBpC/BCB/BCC/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCC/BCB/BCB/BCC/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCC/BCB/BCC/BCB/BCB/BCB/BCB/BCB/BCB/BCB/BCC/BCB/BCB/BCB/BCC/BCB/BCB/BCB/BCB/BCG/BCB/BCH/BCB/BCB/BCG3BBB5BBB7BBB9BBB/BBBhCBBjCBBlCBBnCBBpCBBrCBBtCBBvCBBxCBBzCBB1CBB3CBqC9BCB9BCC9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCC9BCB9BCB9BCC9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCC9BCB9BCC9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCC9BCB9BCB9BCB9BCC9BCB9BCB9BCB9BCB9BCG9BCB9BCH9BCB9BCB9BCDhCCKhCCKhCCRhCCChCCChCCChCCEhCCsBhCCFhBBRjBBpCRCBRCCRCURCBRCBRCBRCBRCBRCBRCBRCBRCBRCBRCBRCBRCBRC+BhBBRjBBQlDBxCrDBBtDBBvDBBxDBBzDBB1DBB3DBB5DBB7DBB/DBBhEBBjEBzCjECBjECBjECBjECBjECBjECBjECBjECBjECBjECBjECBjEC7BXCBXCCXCUXCBXCBXCBXCBXCBXCBXCBXCBXCBXCBXCBXCBXCBXC+BhBBRjBBtCnEB+CZC+CbC+CdC+CfC+ChBC+CjBC+ClBC+CnBC+CpBC+CrBC+CtBC+CvBC+CxBC+CzBC+C1BC+C3BC+C5BC8CjCCKjCCKjCCRjCCCjCCCjCCCjCCEjCCsBjCCC/ECD/ECR/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECBpEBC/ECF/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECB/ECF/ECB/ECB/ECB/ECB/ECB/ECB/ECD/ECB/ECB/ECX/ECD/CCjB/CCG/CCC/CCM/CCnBpECjBpECGpECCpECMpECnBrECjBrECGrECCrECMrECnBtECjBtECGtECCtECMtECpBhBBRjBBqCjFCDjFCRjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCDzEBFjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCBjFCFjFC" as usize, 1958, tbl.actionPtr, 0);
  decodeSparseVlq("BjFCBjFCBjFCBjFCBjFCBjFCDjFCBjFCBjFCXjFCFnECRnECQnEC9BhDCRhDCQhDC9BjDCRjDCQjDC9BlDCRlDCQlDC9BnDCRnDCQnDC9BpDCRpDCQpDC9BrDCRrDCQrDC9BtDCRtDCQtDC9BvDCRvDCQvDC3C1EB/C3EB+CzDC+C1DCjC/DCR/DCI5EBC7EBG/DC7BlCCKlCCKlCCRlCCClCCClCCClCCElCCsBlCCC7BCB7BCC7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCC7BCB7BCB7BCC7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCC7BCB7BCC7BCB7BCB7BCB7BCB7BCB7BCB7BCB7BCC7BCB7BCB7BCB7BCC7BCB7BCB7BCB7BCB7BCG7BCB7BCH7BCB7BCB7BCFhBBRjBBBjFBSxFBEzFBP3FBB5FBB9FBB/FBBhGBBlGBBnGBevECDvECRvECBvECBvECBvECBvECBvECBvECBvECBvECBvECBvECBvECBvECBvECBvECBvECBvECBvECDvECFvECBvECBvECBvECBvECBvECBvECBvECBvECFvECBvECBvECBvECBvECBvECBvECDvECBvECBvECXvECCzECDzECRzECBzECBzECBzECBzECBzECBzECBzECBzECBzECBzECBzECBzECBzECBzECBzECBzECBzECDzEBFzECBzECBzECBzECBzECBzECBzECBzECBzECFzECBzECBzECBzECBzECBzECBzECDzECBzECBzECXzECChFCDhFCRhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCIhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCBhFCFhFCBhFCBhFCBhFCBhFCBhFCBhFCDhFCBhFCBhFCXhFCCnFCDnFCRnFCBnFCBnFCBnFCBnFCBnFCBnFCBnFCBnFCBnFCBnFCBnFCBnFCBnFCBnFCBnFCBnFCBnFCInFCBnFCBnFCBxGBBnFCBnFCBnFCBnFCBnFCFnFCBnFCBnFCBnFCBnFCBnFCBnFCDnFCBnFCBnFCXnFCCnQCDnQCRnQCBnQCV1PCHzGBDnQCOhHBfxDCRxDCQxDC9B3DCR3DCQ3DC9B5DCR5DCQ5DC9B7DCR7DCQ7DC9BhECRhECQhEC9B9DCR9DCQ9DC7B5CCT5CCBjHBP5CCE5CCC5CCC5CCE5CCI5CCiB5CCC5CCFhBBRjBBrC9FCjB9FCE9FCC9FCC9FCE9FCI9FCiBvHBC9FCDzGCjBzGCGzGCCzGCMzGCnB5FCjB5FCG5FCC5FCM5FCpBhBBRjBBBjFBqClGCjBlGCGlGCClGCMlGCnBxGCjBxGCGxGCCxGCMxGCuCzHB+C1HB5B3NCR3NCB3NCnB9FBB/FBBhGBB3NCB3NChBnNCRnNCBnNCnBnNCBnNCBnNCBnNCBnNChBpNCRpNCBpNCnBpNCBpNCBpNCBpNCBpNChBhOCRhOCBhOCqBlGBBnGBhBrNCRrNCBrNCqBrNCBrNChBtNCRtNCBtNCqBtNCBtNChBvNCRvNCBvNCqBvNCBvNChBlOCRlOCBlOCsCxNCRxNCBxNCsCzNCRzNCBzNCpC3ECD3ECR3ECB3ECB3ECB3ECB3ECB3ECB3ECB3ECB3ECB3ECB3ECB3ECB3ECB3ECB3ECB3ECB3ECB3ECI3ECB3ECB3ECBxGBB3ECB3ECB3ECB3ECB3ECF3ECB3ECB3ECB3ECB3ECB3ECB3ECD3ECB3ECB3ECX3ECCxECDxECRxECBxECBxECBxECBxECBxECBxECBxECBxECBxECBxECBxECBxECBxECBxECBxECBxECBxECIxECBxECBxECBxECBxECBxECBxECBxECBxECFxECBxECBxECBxECBxECBxECBxECDxECBxECBxECXxECClFCDlFC" as usize, 2101, tbl.actionPtr, 4853);
  decodeSparseVlq("RlFCBlFCBlFCBlFCBlFCBlFCBlFCBlFCBlFCBlFCBlFCBlFCBlFCBlFCBlFCBlFCBlFCBlFCIlFCBlFCBlFCClFCBlFCBlFCBlFCBlFCFlFCBlFCBlFCBlFCBlFCBlFCBlFCDlFCBlFCBlFCXlFCClJCDlJCRlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCIlJCBlJCBlJCClJCBlJCBlJCBlJCBlJCFlJCBlJCBlJCBlJCBlJCBlJCBlJCDlJCBlJCBlJCXlJCCllBCBllBCCllBCBllBCQllBCBllBCBllBCBllBCBllBCBllBCBllBCBllBCBllBCBllBCBllBCBllBCBllBCBllBCBllBCBllBCBllBCBllBCFllBCCllBCBllBCBllBCBllBCCllBCBllBCBllBCBllBCBllBCDllBCCllBCBllBCBllBCBllBCBllBCBllBCBllBCDllBCBllBCBllBCXllBCC/QCD/QCR/QCB/QCB/QCB/QCB/QCB/QCB/QCB/QCB/QCB/QCB/QCB/QCB/QCB/QCB/QCB/QCR/QCG/QCB/QCB/QCB/QCB/QCB/QCB/QCCrIBmC9PCC9PC8CxIB+CzPC+ChQCChQC8CjQCCjQCyBzIBDrQCRrQCBrQCfrQCqBlQCDlQCRlQCBlQCflQCtBhBBRjBBrC3CCT3CCBjHBP3CCE3CCC3CCC3CCE3CCI3CCiB3CCC3CCD1CCT1CCB1CCP1CCE1CCC1CCC1CCE1CCI1CCiB1CCC1CCDvCCTvCCB7IBPvCCEvCCCvCCCvCCEvCCIvCCiBvCCCvCCD7FCjB7FCE7FCC7FCC7FCE7FCI7FCkB7FCDhGCjBhGCEzEBChGCChGCEhGCIhGCkBhGCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBB3JBC5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBFxFCjBxFCExFCCxFCCxFCExFCIxFCiBvHBCxFCW9LBVlMBBpGC3BhBBRjBBBjFBsC1NCR1NCB1NCqB1NCB1NChB7NCR7NCB7NCqBlGBBnGBhB/NCR/NCB/NCsCjOCRjOCBjOCpClJCDlJCRlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCBlJCIlJCBlJCBlJCClJCBlJCBlJCBlJCBlJCFlJCBlJCBlJCBlJCBlJCBlJCBlJCDlJCBlJCBlJCXlJCC1ECD1ECR1ECB1ECB1ECB1ECB1ECB1ECB1ECB1ECB1ECB1ECB1ECB1ECB1ECB1ECB1ECB1ECB1ECB1ECI1ECB1ECB1ECC1ECB1ECB1ECB1ECB1ECF1ECB1ECB1ECB1ECB1ECB1ECB1ECD1ECB1ECB1ECX1ECnBzMB+CrHCIrHCBrHCBrHCUrHCBrHCBrHCZ3JCD3JCR3JCB3JCB3JCB3JCB3JCB3JCB3JCB3JCB3JCB3JCB3JCB3JCB3JCB3JCB3JCB3JCB3MBBnJCInJCBnJCBnJCC3JCB3JCB3JCB3JCBnNBF3JCB3JCB3JCB3JCB3JCB3JCB3JCDnJCBnJCBnJCXpNBCnlBCBnlBCCnlBCBrNBQnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCFnlBCCnlBCBnlBCBnlBCBnlBCCnlBCBnlBCBnlBCBnlBCBnlBCDnlBCCnlBCBnlBCBnlBCBnlBCBnlBCBnlBCBnlBCDnlBCBnlBCBnlBCXnlBCC9QCD9QCR9QCB9QCB9QCB9QCB9QCB9QCB9QCB9QCB9QCB9QCB9QCB9QCB9QCB9QCB9QCB9QCR9QCG9QCB9QCB9QCB9QCB9QCB9QCB9QCevNBDjRCRjRCBjRCBjRCBjRCBjRCBjRCBjRCBjRCBjRCBjRCBjRCBjRCBjRCBjRCBjRCBjRCRjRCGjRCBjRCBjRCBjRCBjRCBjRCBjRCoC/PCCzNByB3PCB3PCC3PCR3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PC" as usize, 2165, tbl.actionPtr, 9592);
  decodeSparseVlq("B3PCB3PCB3PCE3PCC3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCD3PCC3PCB3PCB3PCB3PCB3PCB3PCB3PCB3PCC3PCB3PCB3PCX3PCFpQCRpQCBpQCfpQCtBhBBRjBBBnBBf5NBrBxCCTxCCBxCCPxCCExCCCxCCCxCCExCCIxCCiBxCCCxCCDzCCTzCCBzCCPzCCEzCCCzCCCzCCEzCCIzCCiBzCCCzCCFhBBRjBBrCtCCTtCCB7IBPtCCEtCCCtCCCtCCEtCCItCCiBtCCCtCCDrCCTrCCBrCCPrCCErCCCrCCCrCCErCCIrCCiBrCCCrCCD/FCjB/FCG/FCC/FCE/FCI/FCkB/FCD5kBCjB5kBCG5kBCC5kBCExGBI5kBCkB5kBCF1aCR1aCB1aCL1aCF1aCD1aCD1aCF1aCG1aCN1aCS1aCB1aCB1aCB1aCB1aCB1aCH3aCR3aCB3aCL3aCF3aCD3aCD3aCF3aCG3aCN3aCS3aCB3aCB3aCB3aCB3aCB3aCH5aCR5aCB5aCL5aCF5aCD5aCD5aCF5aCG5aCN5aCS5aCB5aCB5aCB5aCB5aCB5aCH7aCR7aCB7aCL7aCF7aCD7aCD7aCF7aCG7aCN7aCS7aCB7aCB7aCB7aCB7aCB7aCFjgBCCjgBCBjgBCBjgBCBjgBCBjgBCBjgBCBjgBCBjgBCBjgBCBjgBCBjgBCBjgBCBjgBCBjgBCBjgBCBjgBCBjgBCCjgBCPjgBCCjgBCCjgBCBjgBCBjgBCCjgBCEjgBCHjgBCBjgBCJjgBCFjgBCCjgBCBjgBCBjgBCBjgBCBjgBCGjgBCBjgBCHvHBBjgBCBjgBCFhBBRjBByDvOB3BxeCCxeCBxeCBxeCBxeCBxeCBxeCBxeCBxeCBxeCBxeCBxeCBxeCBxeCBxeCBxeCBxeCBxeCRxeCCxeCDxeCBxeCCxeCExeCHxeCBxeCJxeCHxeCBxeCBxeCBxeCBxeCGxeCBxeCIxeCBxeCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBC3jBCB5JBB3jBCE7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBwBzkBCvBzkBCrB5OB3BpeCCpeCBpeCBpeCBpeCBpeCBpeCBpeCBpeCBpeCBpeCBpeCBpeCBpeCBpeCBpeCBpeCBpeCRpeCCpeCDpeCBpeCCpeCEpeCHpeCBpeCJpeCHpeCBpeCBpeCBpeCBpeCGpeCBpeCIpeCBpeCD/eCC/eCB/eCB/eCB/eCB/eCB/eCB/eCB/eCB/eCB/eCB/eCB/eCB/eCB/eCB/eCB/eCB/eCR/eCC/eCC7OBB/eCB/eCC/eCE/eCH/eCB/eCJ/eCH/eCB/eCB/eCB/eCB/eCG/eCB/eCI/eCB/eCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBB1fCKhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBHhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBwB1kBCvB1kBCrBnPB3BpbCjBpbCCpbCEpbCCpbCEpbCHpbCBpbCJpbCHpbCBpbCBpbCBpbCBpbCPpbCBpbCFhBBRjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBNlKBSlLBBrLBBtLBBvLBBxLBBzLBFrbCjBrbCCrbCErbCCrbCErbCHrbCBrbCJrbCHrbCBrbCBrbCBrbCBrbCPrbCBrbCDxbCjBxbCCxbCDrPBBxbCCxbCExbCHxbCBxbCJxbCHxbCBxbCBxbCBxbCBxbCPxbCBxbCD7bCjB7bCC7bCD7bCB7bCC7bCE7bCH7bCB7bCJ7bCH7bCB7bCB7bCB7bCB7bCGxPBJ7bCB7bCDlcCjBlcCClcCDlcCBlcCClcCElcCHlcCBlcCJlcCHlcCBlcCBlcCBlcCBlcCGlcCB3PBIlcCBlcCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBNlKBSlLBBrLBBtLBBvLBBxLBBzLBFpcCjBpcCCpcCDpcC" as usize, 2126, tbl.actionPtr, 12820);
  decodeSparseVlq("BpcCCpcCEpcCHpcCBpcCJpcCHpcCBpcCBpcCBpcCBpcCGpcCBpcCIpcCBpcCDtcCN7PBB9PBB/PBBhQBBjQBBlQBRtcCCtcCDtcCBtcCCtcCEtcCHtcCBtcCJtcCHtcCBtcCBtcCBtcCBtcCGtcCBtcCItcCBtcCDhdCDlJBBnJBEpJBBrJBEhdCBhdCBhdCBhdCBhdCBhdCRhdCChdCDhdCBhdCChdCEhdCHhdCBhdCJhdCHhdCBhdCBhdCBhdCBhdCGhdCBhdCIhdCBhdCDrdCDrdCBrdCBvQBBxQBCrdCBrdCBzQBB1QBCrdCBrdCBrdCBrdCBrdCBrdCRrdCCrdCDrdCBrdCCrdCErdCHrdCBrdCJrdCHrdCBrdCBrdCBrdCBrdCGrdCBrdCIrdCBrdCDvdCDvdCBvdCBvdCBvdCB9QBBvdCBvdCBvdCBvdCB/QBBvdCBvdCBvdCBvdCBvdCBvdCRvdCCvdCDvdCBvdCCvdCEvdCHvdCBvdCJvdCHvdCBvdCBvdCBvdCBvdCGvdCBvdCIvdCBvdCDzdCCjRBBzdCBzdCBzdCBzdCBzdCBzdCBzdCBzdCBzdCBzdCBzdCBzdCBzdCBzdCBzdCBzdCRzdCCzdCDzdCBzdCCzdCEzdCHzdCBzdCJzdCHzdCBzdCBzdCBzdCBzdCGzdCBzdCIzdCBzdCDneCCneCBneCBneCBneCBneCBneCBneCBneCBneCBneCBneCBneCBneCBneCBneCBneCBneCRneCCneCDneCBneCCneCEneCHneCBneCJneCHneCBneCBneCBneCBneCGneCBneCIneCBneCD3dCC3dCB3dCB3dCB3dCB3dCB3dCB3dCB3dCB3dCB3dCB3dCB3dCB3dCB3dCB3dCB3dCB3dCR3dCC3dCD3dCB3dCC3dCE3dCH3dCB3dCJ3dCH3dCB3dCB3dCB3dCB3dCG3dCB3dCI3dCB3dCDjeCCjeCBjeCBjeCBjeCBjeCBjeCBjeCBjeCBjeCBjeCBjeCBjeCBjeCBjeCBjeCBjeCBjeCClRBPjeCCjeCDjeCBjeCCjeCEjeCHjeCBjeCJjeCHjeCBjeCBjeCBjeCBjeCGjeCBjeCIjeCBjeCD7dCC7dCB7dCB7dCB7dCB7dCB7dCB7dCB7dCB7dCB7dCB7dCB7dCB7dCB7dCB7dCB7dCB7dCR7dCC7dCD7dCB7dCC7dCE7dCH7dCB7dCJ7dCH7dCB7dCB7dCB7dCB7dCG7dCB7dCI7dCB7dCD/dCC/dCB/dCB/dCB/dCB/dCB/dCB/dCB/dCB/dCB/dCB/dCB/dCB/dCB/dCB/dCB/dCB/dCR/dCC/dCD/dCB/dCC/dCE/dCH/dCB/dCJ/dCH/dCB/dCB/dCB/dCB/dCG/dCB/dCI/dCB/dCDleCCleCBleCBleCBleCBleCBleCBleCBleCBleCBleCBleCBleCBleCBleCBleCBleCBleCRleCCleCDleCBleCCleCEleCHleCBleCJleCHleCBleCBleCBleCBleCGleCBleCIleCBleCDreCCreCBreCBreCBreCBreCBreCBreCBreCBreCBreCBreCBreCBreCBreCBreCBreCBreCRreCCreCDreCBreCCreCEreCHreCBreCJreCHreCBreCBreCBreCBreCGreCBreCIreCBreCDteCCteCBteCBteCBteCBteCBteCBteCBteCBteCBteCBteCBteCBteCBteCBteCBteCBteCRteCCteCDteCBteCCteCEteCHteCBteCJteCHteCBteCBteCBteCBteCGteCBteCIteCBteCDveCCveCBveCBveCBveCBveCBveCBveCBveCBveCBveCBveCBveCBveCBveCBveCBveCBveCRveCCveCDveCBveCCveCEveCHveCBveCJveCHveCBveCBveCBveCBveCGveCBveCIveCBveCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKB" as usize, 2048, tbl.actionPtr, 16022);
  decodeSparseVlq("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" as usize, 2284, tbl.actionPtr, 17456);
  decodeSparseVlq("RzKBBlLBBrLBBtLBBvLBBxLBBzLBF9eCC9eCB9eCB9eCB9eCB9eCB9eCB9eCB9eCB9eCB9eCB9eCB9eCB9eCB9eCB9eCB9eCB9eCR9eCC9eCD9eCB9eCC9eCE9eCH9eCB9eCJ9eCH9eCB9eCB9eCB9eCB9eCG9eCB9eCI9eCB9eCuBlWBL7iBCUnWBqCzWB+CzfCwD1WB/B3WB1B3cCDlJBBnJBEpJBBrJBE3cCB3cCB3cCB3cCB3cCB3cCR3cCC3cCD3cCB3cCC3cCE3cCH3cCB3cCJ3cCH3cCB3cCB3cCB3cCB3cCG3cCB3cCI3cCB3cCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBNlKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBF5bCjB5bCC5bCD5bCB5bCC5bCE5bCH5bCB5bCJ5bCH5bCB5bCB5bCB5bCB5bCGxPBJ5bCB5bCD3bCjB3bCC3bCD3bCB3bCC3bCE3bCH3bCB3bCJ3bCH3bCB3bCB3bCB3bCB3bCG3bCJ3bCB3bCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBNlKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBFjcCjBjcCCjcCDjcCBjcCCjcCEjcCHjcCBjcCJjcCHjcCBjcCBjcCBjcCBjcCGjcCB3PBIjcCBjcCDhcCjBhcCChcCDhcCBhcCChcCEhcCHhcCBhcCJhcCHhcCBhcCBhcCBhcCBhcCGhcCBhcCIhcCBhcCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBNlKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBFncCjBncCCncCDncCBncCCncCEncCHncCBncCJncCHncCBncCBncCBncCBncCGncCBncCIncCBncCFxaCBxaCBxaCExaCBxaCKxaCBxaCLxaCFxaCDxaCDxaCFxaCGxaCNxaCSxaCBxaCBxaCBxaCBxaCBxaCHzaCBzaCBzaCEzaCBzaCKzaCBzaCLzaCFzaCDzaCDzaCFzaCGzaCNzaCSzaCBzaCBzaCBzaCBzaCBzaCHpaCBpaCBpaCEpaCBpaCKpaCBpaCLpaCFpaCDpaCDpaCFpaCGpaCNpaCSpaCBpaCBpaCBpaCBpaCBpaCHraCBraCBraCEraCBraCKraCBraCLraCFraCDraCDraCFraCGraCNraCSraCBraCBraCBraCBraCBraCHtaCBtaCBtaCEtaCBtaCKtaCBtaCLtaCFtaCDtaCDtaCFtaCGtaCNtaCStaCBtaCBtaCBtaCBtaCBtaCHvaCBvaCBvaCEvaCBvaCKvaCBvaCLvaCFvaCDvaCDvaCFvaCGvaCNvaCSvaCBvaCBvaCBvaCBvaCBvaCHhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBNlKBSlLBBrLBBtLBBvLBBxLBBzLBHhBBRjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBNlKBSlLBBrLBBtLBBvLBBxLBBzLBF/cCDlJBBnJBEpJBBrJBE/cCB/cCB/cCB/cCB/cCB/cCR/cCC/cCD/cCB/cCC/cCE/cCH/cCB/cCJ/cCH/cCB/cCB/cCB/cCB/cCG/cCB/cCI/cCB/cCD9cCD9cCB9cCE9cCB9cCE9cCB9cCB9cCB9cCB9cCB9cCR9cCC9cCD9cCB9cCC9cCE9cCH9cCB9cCJ9cCH9cCB9cCB9cCB9cCB9cCG9cCB9cCI9cCB9cCF9aCR9aCB9aCL9aCF9aCD9aCD9aCF9aCG9aCN9aCS9aCB9aCB9aCB9aCB9aCB9aCH/aCR/aCB/aCL/aCF/aCD/aCD/aCF/aCG/aCN/aCS/aCB/aCB/aCB/aCB/aCB/aCHhbCRhbCBhbCLhbCFhbCDhbCDhbCFhbCGhbCNhbCShbCBhbCBhbCBhbCBhbCBhbCHjbCRjbCBjbCLjbCFjbCDjbCDjbCFjbCGjbCNjbCSjbCBjbCBjbCBjbCBjbC" as usize, 2060, tbl.actionPtr, 22346);
  decodeSparseVlq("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" as usize, 2178, tbl.actionPtr, 25094);
  decodeSparseVlq("BrJCBrJCBrJCGrJCBrJCBrJCBrJCBrJCBrJCBrJCe1JCD1JCR1JCB1JCB1JCB1JCB1JCB1JCB1JCB1JCB1JCB1JCB1JCB1JCB1JCB1JCB1JCB1JCO1JCB1JCB1JCB1JCG1JCB1JCB1JCB1JCB1JCB1JCB1JCepJCDpJCRpJCBpJCBpJCBpJCBpJCBpJCBpJCBpJCBpJCBpJCBpJCBpJCBpJCBpJCBpJCBpJCOpJCBpJCBpJCBpJCGpJCBpJCBpJCBpJCBpJCBpJCBpJCetJCDtJCRtJCBtJCBtJCBtJCBtJCBtJCBtJCBtJCBtJCBtJCBtJCBtJCBtJCBtJCBtJCBtJCOtJCBtJCBtJCBtJCGtJCBtJCBtJCBtJCBtJCBtJCBtJCevJCDvJCRvJCBvJCBvJCBvJCBvJCBvJCBvJCBvJCBvJCBvJCBvJCBvJCBvJCBvJCBvJCBvJCOvJCBvJCBvJCBvJCGvJCBvJCBvJCBvJCBvJCBvJCBvJChBhBBRjBBBjFBBZBB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCB9CCX3FBB5FBB9FBB/FBBhGBBlGBBnGBhB5JCR5JCB5JCB5JCB5JCB5JCB5JCB5JCB5JCB5JCB5JCB5JCB5JCB5JCB5JCB5JCB5JCX5JCB5JCB5JCB5JCB5JCB5JCB5JCfvKCK1ZBK3ZBbvKCsBvKCC9BCB9BCC9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9ZBC9BCB9BCB9BCC9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCC9BCB9BCC9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCC9BCB9BCB9BCB9BCC9BCB9BCB9BCB9BCB9BCG9BCB9BCH9BCB9BCB9BCD5kBCjB5kBCG5kBCC5kBCExGBI5kBCkB5kBCDrKCvBrKCsBrKCDzKCvBzKCsBzKCDplBCjBplBCGplBCCplBCMplBCmBhlBCBhlBCChlBCBhlBCQhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCFhlBCChlBCBhlBCBhlBCBhlBCChlBCBhlBCBhlBCBhlBCBhlBCDhlBCChlBCBhlBCBhlBCBhlBCBhlBCBhlBCBhlBCDhlBCBhlBCBhlBCXhlBCsBlRCClRCmC7RCtChBBRjBBBjFBzDpRCCpRC8CrRCCrRC8CnRCCnRCmClaB0D5PCC5PCzBpPCjBpPCCraBEpPCCpPCEpPCIpPCJpPCbpPCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBDxaBIhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBuBzQCCzQCEzQC4C5QCC5QCExGByCtRCGtRCCtRCMtRCqCvRCGvRCCvRCMvRCqC7aBGzRCCzRCMhbBnB7kBCjB7kBCG7kBCC7kBCM7kBCnB/kBCjB/kBCG/kBCC/kBCM/kBCpBhBBRjBBrCrgBCCrgBCBrgBCBrgBCBrgBCBrgBCBrgBCBrgBCBrgBCBrgBCBrgBCBrgBCBrgBCBrgBCBrgBCBrgBCBrgBCBrgBCClVBPrgBCCrgBCCrgBCBrgBCBrgBCCrgBCErgBCHrgBCBrgBCJrgBCFrgBCCrgBCBrgBCBrgBCBrgBCBrgBCGrgBCBrgBCIrgBCBrgBCDpgBCCpgBCBpgBCBpgBCBpgBCBpgBCBpgBCBpgBCBpgBCBpgBCBpgBCBpgBCBpgBCBpgBCBpgBCBpgBCBpgBCBpgBCCpgBCPpgBCCpgBCCpgBCBpgBCBpgBCCpgBCEpgBCHpgBCBpgBCJpgBCFpgBCCpgBCBpgBCBpgBCBpgBCBpgBCGpgBCBpgBCIpgBCBpgBCC9BCB9BCC9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCBpbBC9BCB9BCB9BC" as usize, 2221, tbl.actionPtr, 28908);
  decodeSparseVlq("C9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCC9BCB9BCC9BCB9BCB9BCB9BCB9BCB9BCB9BCB9BCC9BCB9BCB9BCB9BCC9BCB9BCB9BCB9BCB9BCG9BCB9BCH9BCB9BCB9BCFhBBRjBBBjFBzDniBCCtbBfvbB9B/bB+C3eC+CjhBCCjhBC8CriBC+CjjBCCjjBCzBpfCCpfCBpfCBpfCBpfCBpfCBpfCBpfCBpfCBpfCBpfCBpfCBpfCBpfCBpfCBpfCBpfCBpfCClcBPpfCCpfCDpfCBpfCCpfCEpfCHpfCBpfCJpfCHpfCBpfCBpfCBpfCBpfCGpfCBpfCHvHBBpfCBpfCsBhkBCCvcB8CzcB+C5gBC+C1cB3BhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBY5cBhE9iBC+C5iBC+CviBCzClWBL3iBCzC1iBCL1iBCoB3fCC3fCB3fCB3fCB3fCB3fCB3fCB3fCB3fCB3fCB3fCB3fCB3fCB3fCB3fCB3fCB3fCB3fCR3fCC3fCD3fCB3fCC3fCE3fCH3fCB3fCJ3fCH3fCB3fCB3fCB3fCB3fCG3fCB3fCI3fCB3fCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBF1eCC1eCB1eCB1eCB1eCB1eCB1eCB1eCB1eCB1eCB1eCB1eCB1eCB1eCB1eCB1eCB1eCB1eCR1eCC1eCD1eCB1eCC1eCE1eCH1eCB1eCJ1eCH1eCB1eCB1eCB1eCB1eCG1eCB1eCI1eCB1eCFhBBRjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBNlKBSlLBBrLBBtLBBvLBBxLBBzLBF1cCDlJBBnJBEpJBBrJBE1cCB1cCB1cCB1cCB1cCB1cCR1cCC1cCD1cCB1cCC1cCE1cCH1cCB1cCJ1cCH1cCB1cCB1cCB1cCB1cCG1cCB1cCI1cCB1cCDzcCDzcCBzcCEzcCBzcCEzcCBzcCBzcCBzcCBzcCBzcCRzcCCzcCDzcCBzcCCzcCEzcCHzcCBzcCJzcCHzcCBzcCBzcCBzcCBzcCGzcCBzcCIzcCBzcCDvbCjBvbCCvbCDpdBBvbCCvbCEvbCHvbCBvbCJvbCHvbCBvbCBvbCBvbCBvbCPvbCBvbCD1bCjB1bCC1bCD1bCB1bCC1bCE1bCH1bCB1bCJ1bCH1bCB1bCB1bCB1bCB1bCG1bCJ1bCB1bCDzbCjBzbCCzbCDzbCBzbCCzbCEzbCHzbCBzbCJzbCHzbCBzbCBzbCBzbCBzbCGzbCJzbCBzbCD/bCjB/bCC/bCD/bCB/bCC/bCE/bCH/bCB/bCJ/bCH/bCB/bCB/bCB/bCB/bCG/bCB/bCI/bCB/bCD9bCjB9bCC9bCD9bCB9bCC9bCE9bCH9bCB9bCJ9bCH9bCB9bCB9bCB9bCB9bCG9bCB9bCI9bCB9bCDrcCjBrcCCrcCDrcCBrcCCrcCErcCHrcCBrcCJrcCHrcCBrcCBrcCBrcCBrcCGrcCBrcCIrcCBrcCD5cCD5cCB5cCE5cCB5cCE5cCB5cCB5cCB5cCB5cCB5cCR5cCC5cCD5cCB5cCC5cCE5cCH5cCB5cCJ5cCH5cCB5cCB5cCB5cCB5cCG5cCB5cCI5cCB5cCD7cCD7cCB7cCE7cCB7cCE7cCB7cCB7cCB7cCB7cCB7cCR7cCC7cCD7cCB7cCC7cCE7cCH7cCB7cCJ7cCH7cCB7cCB7cCB7cCB7cCG7cCB7cCI7cCB7cCDjdCDjdCBjdCBjdCBjdCCjdCBjdCBjdCBjdCCjdCBjdCBjdCBjdCBjdCBjdCRjdCCjdCDjdCBjdCCjdCEjdCHjdCBjdCJjdCHjdCBjdCBjdCBjdCBjdCGjdCBjdCIjdCBjdCDldCDldCBldCBldCBldCCldCBldCBldCBldCCldCBldCBldCBldCBldCBldCRldCCldCDldCBldCCldCEldCHldCBldC" as usize, 2086, tbl.actionPtr, 32097);
  decodeSparseVlq("JldCHldCBldCBldCBldCBldCGldCBldCIldCBldCDtdCDtdCBtdCBtdCBtdCCtdCBtdCBtdCBtdCCtdCBtdCBtdCBtdCBtdCBtdCRtdCCtdCDtdCBtdCCtdCEtdCHtdCBtdCJtdCHtdCBtdCBtdCBtdCBtdCGtdCBtdCItdCBtdCD9dCC9dCBDEBJEB9dCB9dCB9dCB9dCB9dCB9dCB9dCB9dCB9dCB9dCB9dCB9dCB9dCB9dCR9dCC9dCD9dCB9dCC9dCE9dCH9dCB9dCJ9dCH9dCB9dCB9dCB9dCB9dCG9dCB9dCI9dCB9dCDvdB6C/fCEpkBCpBpkBCCzdBvBpkBCExfCCxfCBxfCBxfCBxfCBxfCBxfCBxfCBxfCBxfCBxfCBxfCBxfCBxfCBxfCBxfCBxfCBxfCRxfCCxfCDxfCBxfCCxfCExfCHxfCBxfCJxfCHxfCBxfCBxfCBxfCBxfCGxfCBxfCIxfCBxfCDvgBCCvgBCBvgBCBvgBCBvgBCBvgBCBvgBCBvgBCBvgBCBvgBCBvgBCBvgBCBvgBCBvgBCBvgBCBvgBCBvgBCBvgBCCvgBCPvgBCCvgBCCvgBCBvgBCBvgBCCvgBCEvgBCHvgBCBvgBCJvgBCFvgBCCvgBCBvgBCBvgBCBvgBCBvgBCGvgBCBvgBCIvgBCBvgBCDxgBCCxgBCBxgBCBxgBCBxgBCBxgBCBxgBCBxgBCBxgBCBxgBCBxgBCBxgBCBxgBCBxgBCBxgBCBxgBCBxgBCBxgBCCxgBCPxgBCCxgBCCxgBCBxgBCBxgBCCxgBCExgBCHxgBCBxgBCJxgBCFxgBCCxgBCBxgBCBxgBCBxgBCBxgBCGxgBCBxgBCIxgBCBxgBCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBB3JBC5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBFxkBCCxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCBxkBCPxkBCCxkBCCxkBCBxkBCBxkBCCxkBCExkBCHxkBCBxkBCJxkBCFxkBCCxkBCBxkBCBxkBCBxkBCBxkBCGxkBCBxkBCIxkBCBxkBCuBtkBCvBtkBCE3FCjB3FCG3FCC3FCM3FCnBvGCjBvGCGvGCCvGCMvGC6B9LB0D/GCC/GC8C5GCC5GCzB5ECjB5ECG5ECC5ECM5ECnB9ECjB9ECG9ECC9ECM9ECrCzHCIzHCBzHCBzHCUzHCBzHCBzHC+B1HCI1HCB1HCB1HCU1HCB1HCB1HC+B/HC3BpNBDpICChBBRjeBBvJBnCpICDjICCjICRjICBjICnCjICFrSCBrSCBrSCErSCBrSCKrSCBrSCLrSCFrSCDrSCDrSCCrSCBrSCBrSCBrSCGrSCLrSCCrSCBrSCBrSCGrSCFrSCBrSCDrSCBrSCBrSCBrSCBrSCBrSCBrSCCrSCF7SCR7SCB7SCQ7SCD7SCD7SCC7SCB7SCB7SCK7SCI7SCC7SCB7SCB7SCC7SCE7SCD7SCC7SCM7SCCnQCDnQCRnQCBnQCVhMCHzGBDnQCF5eBJhHBdxLC7CpNBDrLC7CrLCD9JCjB9JCU9JC6B/MCmC/MCHhBBRjBBBjFBqClKCjB7aBUhbBnB/JCjB/JCU/JC6BjNCmCvHBF3KCvB3KCsB3KCFhBBDtfBOjBBiBzfBpBxKCvBxKCsBxKCDtKCvBtKCsBtKCFhBBRjBBBnBBqC1KCxD3RC+ClaBrC5OCjB5OCC5OCC5OCC5OCC5OCE5OCI5OCJ5OCZ5OCC5OCD5kBCjB5kBCG5kBCC5kBCExGBI5kBCkB5kBCD9OCjB9OCC9OCC9OCC9OCC9OCE9OCI9OCJ9OCZvHBC9OCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBDxaBIhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBFrPCjBrPCGrPCCrPCErPCIrPCJrPCbrPCDnPCjBnPCGnPCCnPCEnPCInPCJnPCbnPCDxPCjBxPCGxPCCxPCExPCIxPCJxPCbxPCDvPCjBvPCGvPCCvPCEvPCIvPCJvPCbvPCDtPCjBtPCGtPCCtPCEtPCItPCJtPCbtPCsB3QCC3QC8C7QCC7QC1B3LCR3LCB3LC" as usize, 2231, tbl.actionPtr, 35401);
  decodeSparseVlq("zDxRCCxRC1BhBBRjBBBjFBsC1LCR1LCB1LCzD1RCC1RCzBlgBCClgBCBlgBCBlgBCBlgBCBlgBCBlgBCBlgBCBlgBCBlgBCBlgBCBlgBCBlgBCBlgBCBlgBCBlgBCBlgBCBlgBCClgBCPlgBCClgBCClgBCBlgBCBlgBCClgBCElgBCHlgBCBlgBCJlgBCFlgBCClgBCBlgBCBlgBCBlgBCBlgBCGlgBCBlgBCIlgBCBlgBCDngBCCngBCBngBCBngBCBngBCBngBCBngBCBngBCBngBCBngBCBngBCBngBCBngBCBngBCBngBCBngBCBngBCBngBCCngBCPngBCCngBCCngBCBngBCBngBCCngBCEngBCHngBCBngBCJngBCFngBCCngBCBngBCBngBCBngBCBngBCGngBCBngBCIngBCBngBCFhBBBlJBBnJBEpJBBrJBKjBBBvJBJtVBCxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBsBrgBB5BhBBBlJBBnJBEpJBBrJBKrVBBvJBJtVBCxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBY5cB0DpiBC+CliBC+CvhBC+C/hBC+C7hBCCzgBB8C1hBCC1hBC8CjiBC1B7eCC7eCB7eCB7eCB7eCB7eCB7eCB7eCB7eCB7eCB7eCB7eCB7eCB7eCB7eCB7eCB7eCB7eCR7eCC7eCD7eCB7eCC7eCE7eCH7eCB7eCJ7eCH7eCB7eCB7eCB7eCB7eCG7eCB7eCI7eCB7eCsBphBCC7gBB8CljBCCjhBBmCnhBBrChfCChfCBhfCBhfCBhfCBhfCBhfCBhfCBhfCBhfCBhfCBhfCBhfCBhfCBhfCBhfCBhfCBhfCRhfCChfCDhfCBhfCChfCEhfCHhfCBhfCJhfCHhfCBhfCBhfCBhfCBhfCGhfCBhfCIhfCBhfCDrfCCrfCBrfCBrfCBrfCBrfCBrfCBrfCBrfCBrfCBrfCBrfCBrfCBrfCBrfCBrfCBrfCBrfCRrfCCrfCDrfCBrfCCrfCErfCHrfCBrfCJrfCHrfCBrfCBrfCBrfCBrfCGrfCBrfCIrfCBrfCDnfCCnfCBnfCBnfCBnfCBnfCBnfCBnfCBnfCBnfCBnfCBnfCBnfCBnfCBnfCBnfCBnfCBnfCRnfCCnfCDnfCBnfCCnfCEnfCHnfCBnfCJnfCHnfCBnfCBnfCBnfCBnfCGnfCBnfCInfCBnfCDlfCClfCBlfCBlfCBlfCBlfCBlfCBlfCBlfCBlfCBlfCBlfCBlfCBlfCBlfCBlfCBlfCBlfCRlfCClfCDlfCBlfCClfCElfCHlfCBlfCJlfCHlfCBlfCBlfCBlfCBlfCGlfCBlfCIlfCBlfCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBC3jBCB5JBB3jBCE7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBuB9jBCC9jBCzBzeCCzeCBzeCBzeCBzeCBzeCBzeCBzeCBzeCBzeCBzeCBzeCBzeCBzeCBzeCBzeCBzeCBzeCRzeCCzeCDzeCBzeCCzeCEzeCHzeCBzeCJzeCHzeCBzeCBzeCBzeCBzeCGzeCBzeCIzeCBzeCD9gBCC9gBCB9gBCB9gBCB9gBCB9gBCB9gBCB9gBCB9gBCB9gBCB9gBCB9gBCB9gBCB9gBCB9gBCB9gBCB9gBCB9gBCR9gBCC9gBCD9gBCB9gBCC9gBCE9gBCH9gBCB9gBCJ9gBCH9gBCB9gBCB9gBCB9gBCB9gBCG9gBCB9gBCI9gBCB9gBCuBxiBCLxiBCxC9XCC9XCL9XCV9XCB9XCoCtiBCxC5XCC5XCL5XCV5XC8BjYCCjYCLjYCVjYCBxhBB9BziBCLziBCvDlaCClaCVvcCDvcCBvcCEvcCBvcCEvcCBvcCBvcCBvcCBvcCBvcCRvcCCvcCDvcCBvcCCvcCEvcCHvcCBvcCJvcCHvcCBvcCBvcCBvcCBvcCGvcCBvcCIvcCBvcCDxcCDxcCBxcCExcCBxcCExcCBxcCBxcCBxcCBxcCBxcCRxcCCxcCDxcCBxcCCxcCExcCHxcCBxcCJxcCHxcCBxcCBxcCBxcCBxcCGxcCBxcCIxcCBxcCFhBBBlJBBnJBEpJBBrJB" as usize, 2215, tbl.actionPtr, 40348);
  decodeSparseVlq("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" as usize, 2192, tbl.actionPtr, 44003);
  decodeSparseVlq("C5dCE5dCH5dCB5dCJ5dCH5dCB5dCB5dCB5dCB5dCG5dCB5dCI5dCB5dCD5fC6C5fCEjkBCpBjkBCCjkBCvBjkBCE5kBCjB5kBCG5kBCC5kBCExGBI5kBCkB5kBCW3mBB0D3GCC3GC3C7HC8BhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBC5ICB5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBFrIC+CvICxD9mBBrClSC+CtTCvBtTCsBtTCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBFjTClBhnBBKjTCsBjTCFpSCBpSCBpSCEpSCBpSCKpSCBpSCLpSCFpSCDpSCDpSCCpSCBpSCBpSCBpSCGpSCLpSCCpSCBpSCBpSCGpSCFpSCBpSCDpSCBpSCBpSCBpSCBpSCBpSCBpSCCpSCDnnBB+CjSC+C5kBCjB5kBCG5kBCC5kBCExGBI5kBCkB5kBCDnTCvBnTCsBnTCDpTCvBpTCsBpTCDrTCvBrTCsBrTCDvTCvBvTCsBvTCW5cBtChBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBsBvnBB5BhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBC3jBCB5JBB3jBCE7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBsBznBB3B1SClE7OBe5nBBZlUCvBlUCsBlUCFhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBH5SCR5SCB5SCQ5SCD5SCD5SCC5SCB5SCB5SCK5SCI5SCC5SCB5SCB5SCC5SCE5SCD5SCC5SCM5SCD/nBB+CzSC+C5kBCjB5kBCG5kBCC5kBCExGBI5kBCkB5kBCD7TCvB7TCsB7TCD/TCvB/TCsB/TCDjUCvBjUCsBjUCDnUCvBnUCsBnUCDpUCvBpUCsBpUCDrUCvBrUCsBrUCDtUCvBtUCsBtUCDvUCvBvUCsBvUCW5cBtChBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBHhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBFjMC7CjMCsBrMCCpoBB8CzMCCzMC8C1MCC1MC8CxMCCxMCmC5MC+ClaBrChKC+ClNCjBlNCUlNCnBrOCjBrOCIrOCMrOCnBxOCjBxOCIxOCExOCIxOCJ1oBBbxOCuBlLCLlLC+C5oBBrC5RCG5RCC5RCM5RCnBjPCjBjPCGjPCCjPCEjPCIjPCJjPCbjPCD/OCjB/OCG/OCC/OCE/OCI/OCJ/OCb/OCD5LCpB5LCC5LCE5LCsB5LCD9LCpB9LCC9LCE9LCsB9LCoBpbBiDvjBC+C7oBB+C3hBC+C/gBCC/gBC8ClhBC+C/iBCC/iBCmC5cB0D3XCC3XCL3XCV3XC8B/XCC/XCL/XCV/XCVhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBHhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBsCjaCCjaCV7GCjB7GCG7GCC7GCM7GCwC1GCC1GC8C3IC+CjpBB8ClpBB/DnpBBYhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBFlTCvBlTCsBlTCDhTCvBhTCsBhTCFnSCBnSCBnSCEnSCBnSCKnSCBnSCLnSCFnSCDnSCDnSCCnSCBnSCBnSCBnSCGnSCLnSCCnSCBnSCBnSCGnSCFnSCBnSCDnSCBnSCBnSCBnSCBnSCBnSCBnSCCnSCDxTCpFrpBB7CtpBBYhBBRjBB" as usize, 2200, tbl.actionPtr, 50803);
  decodeSparseVlq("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" as usize, 2161, tbl.actionPtr, 59335);
  decodeSparseVlq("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" as usize, 2157, tbl.actionPtr, 65302);
  decodeSparseVlq("IzZCGzZCEzZCDzZCBzZCBzZC+ChwBBRhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBFzJBD1JBD5JBF7JBG/JBLhKBClKBRzKBBlLBBrLBBtLBBvLBBxLBBzLBpB5ZCqB5ZC4ClwBB2CnwBBepwBBiE5VC8BhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBF1VCD1JBD5JBF7JBG/JBLziBBClKBInjBBFpjBBBrjBBDzKBBlLBBrLBBtLBBvLBBxLBBzLBHzVCBzVCBzVCEzVCBzVCKzVCBzVCLzVCFzVCDzVCDzVCFzVCGzVCLzVCCzVCIzVCFzVCBzVCDzVCBzVCBzVCBzVCBzVCBzVCBzVCFpZCvBpZCsBpZCrCtwBB+CvwBBYhBBRjBBBvJBQ5WCDtjBBDvjBBO1jBBI3jBBGnkBBExkBBDzkBBC1kBBvC1wBBe9ZCvB9ZCsB9ZCrC3wBBYhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBF9UCD1JBD5JBF7JBG/JBLziBBClKBF9UCC9UCBnjBBFpjBBBrjBBDzKBBlLBBrLBBtLBBvLBBxLBBzLBF/VCvB/VCsB/VCFvVCBvVCBvVCEvVCBvVCKvVCBvVCLvVCFvVCDvVCDvVCFvVCGvVCLvVCCvVCIvVCFvVCBvVCDvVCBvVCBvVCBvVCBvVCBvVCBvVCHxVCBxVCBxVCExVCBxVCKxVCBxVCLxVCFxVCDxVCDxVCFxVCGxVCLxVCCxVCIxVCFxVCBxVCDxVCBxVCBxVCBxVCBxVCBxVCBxVCHhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBF3YCD1JBD5JBF7JBG/JBLziBBClKBInjBBE3YCBpjBBBrjBBDzKBBlLBBrLBBtLBBvLBBxLBBzLBHlWCRlWCBlWCQlWCDlWCDlWCOlWCIlWCGlWCBlWCClWCBlWCDlWCClWCPrxBBgD1WCR1WCB1WCQ1WCD1WCD1WCO1WCI1WCG1WCE1WCD1WCC1WCP/WCvB/WCsB/WCFvZCRvZCBvZCQvZCDvZCDvZCOvZCIvZCGvZCEvZCDvZCBvZCBvZCPvxBBiE/UCjB/UCC/UCXhBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBF7UCD1JBD5JBF7JBG/JBLziBBClKBF7UCC7UCBnjBBFpjBBBrjBBDzKBBlLBBrLBBtLBBvLBBxLBBzLBH5UCB5UCB5UCE5UCB5UCK5UCB5UCL5UCF5UCD5UCD5UCF5UCG5UCL5UCC5UCF5UCC5UCB5UCF5UCB5UCD5UCB5UCB5UCB5UCB5UCB5UCB5UCFzxBBiE5YCqB5YCShBBBlJBBnJBEpJBBrJBKjBBBvJBLxJBF1YCD1JBD5JBF7JBG/JBLziBBClKBInjBBE1YCBpjBBBrjBBDzKBBlLBBrLBBtLBBvLBBxLBBzLBHzYCBzYCBzYCEzYCBzYCKzYCBzYCLzYCFzYCDzYCDzYCFzYCGzYCLzYCCzYCIzYCEzYCBzYCBzYCDzYCBzYCBzYCBzYCBzYCBzYCBzYCHhBBRjBBBvJBQnWCDtjBBDvjBBO1jBBI3jBBGnkBBBnWCCnWCBxkBBDzkBBC1kBBRzWCRzWCBzWCQzWCDzWCDzWCOzWCIzWCGzWCEzWCDzWCCzWCRhBBRjBBBvJBQxZCDtjBBDvjBBO1jBBI3jBBGnkBBExkBBDzkBBBxZCB1kBBR1UCB1UCB1UCE1UCB1UCK1UCB1UCL1UCF1UCD1UCD1UCF1UCG1UCL1UCC1UCF1UCC1UCB1UCF1UCB1UCD1UCB1UCB1UCB1UCB1UCB1UCB1UCH3UCB3UCB3UCE3UCB3UCK3UCB3UCL3UCF3UCD3UCD3UCF3UCG3UCL3UCC3UCF3UCC3UCB3UCF3UCB3UCD3UCB3UCB3UCB3UCB3UCB3UCB3UCHvYCBvYCBvYCEvYCBvYCKvYCBvYCLvYCFvYCDvYCDvYCFvYCGvYCLvYCCvYCIvYCEvYCBvYCBvYCDvYCBvYCBvYCBvYCBvYCBvYCBvYCHxYCBxYCBxYCExYCBxYCKxYCBxYCLxYCFxYCDxYCDxYCFxYCGxYCLxYCCxYCIxYCExYCBxYCBxYCDxYCBxYCBxYCBxYCBxYC" as usize, 2127, tbl.actionPtr, 70840);
  decodeSparseVlq("BxYCBxYCF/xBBgDjWCRjWCBjWCQjWCDjWCDjWCOjWCIjWCGjWCBjWCCjWCBjWCDjWCCjWCPhyBBgDtZCRtZCBtZCQtZCDtZCDtZCOtZCItZCGtZCEtZCDtZCBtZCBtZCRhWCRhWCBhWCQhWCDhWCDhWCOhWCIhWCGhWCBhWCChWCBhWCDhWCChWCRrZCRrZCBrZCQrZCDrZCDrZCOrZCIrZCGrZCErZCDrZCBrZCBrZC" as usize, 236, tbl.actionPtr, 74725);
  decodeSparseVlq("BCBE7UIBKBMBOi0BULWwUaBcBeCkBhVqBGsBzzB0BmfeC4C4UeC6CI8CG+CBgDBiDImD+JoDB8D7eeCkEjkIeCqERsEvKuEGwEoxE8EB+E5eeCgFBkFbmFBoFBqFFsFDuFpC0FB6FBiG7RoGBqG8UsGFuG5M0Ge2GB4GD6GB8GB+G1kCkHBmHmKeCoHtLqHEsHheeCgFBwHw3B2HC4Hmf6HD8H7lC+HBgIofiIakITmIpSoI/EsIiKuIm0B0ItQeC2IyK4I3U8IB+IqVgJSiJmJeCsJ/B8J8BiKwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LmB2LyB4LB6L0K+LBgMBiMDmMDoM8IeCgFBqMqYsMCuMqcwMakITmI1e0M2K4MK6MB8MB+MCgNBiNBkNjSsNsPwNiK0N9a2NBeCkBsE6NB8NB+N3aeCgOwKiO5fkONmO7IoOkrBqOrJeCsJ0IsOxWeCsJ/B8J8BwO2ByO6BmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LgB0OB2OtlB8O9EeCsJ/B8J8B+OwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLIgPBiPD0L3BeCsJ/B8J8BkPwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L+gBeCsJ/B8J8FoPF6KD8KB+KBgLBiLBmLBoLM0LnesPBuPvKyPB0PzCeCsJ/B8JvFoKL4PB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LzTmQuKoQQqQBsQ9J2QS4QB6Q7JgR9qDeCsJ/B8JCmR6BoRwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLGqRBsRF0LwKwRByRwL0RlB2RO4RnpC8R1JkON+R7IoOiqBeCkSbmSkLoSBqSBsSBySB0SB2SiD6SF+StFeCgFBgT6CiTnoCoTEwT/H0TBeCkBxC4TB6TB8TtI+T8oBiUDeCgFBkUFWYmUxC0FB6FBiGdoUFqUBsUEuU7IwUiB6GB8GB+GjRyUtD2UP4U5F6UDeCgFBkUFWYmUxC0FB6FBiGjB8UB+UDuUqwCgVkIiVxTmVBoV1BeCsJ/B8J8BuVwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLBwVByVK0LG0VG2VP4Vuf8ViLeCsJ/B8JC+V6BoRwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L3BeCsJ/B8J8BuVwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLCgWK0LFiWB0VG2VP4V1UoWBqWBsWBuWBwWhyB4WO6WB8WuCeCsJ/B8JvFoKE+WBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LuJgXjNeCsJ/B8JvFoKFiXDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LxJkXgNeCsJ/B8JvFoKImXD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LyqCeCsJ/B8JvFoKMoXB4KF6KD8KB+KBgLBiLBmLBoLM0L3BeCsJ/B8J8FqXF6KD8KB+KBgLBiLBmLBoLM0L" as usize, 1657, tbl.gotoPtr, 0);
  decodeSparseVlq("nJoQRsXt2BeCsJ/B8JhGuXD8KB+KBgLBiLBmLBoLM0LoJ2QTwXwhBeCsJ/B8JhGyXD8KB+KBgLBiLBmLBoLM0Llf2XzL4XtVeCsJ0I8XxK+X+VkYzLkONmY7IoOlBkONoY7IoO+BsY3deCwYXyYn/B0YTmI6J2YTmIspB6Yi1BkZBmZ5lCoZDeCgFBqZFWYsZuBuZBwZgByZC0FB6FBiG9T4ZB6Z6SkON+Z7IoO8+BeCgFBga2Eia1oBmaFoa+UsaBuapGeCsJ/B8J8ByaI0aoDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L7M2a7D4and8aP+a3BibvaeCsJ0IkbvKmbvWeCgFBqbtTwbBybB0bB2bB4bB6bD8b5egcvVic9BmcrHocBqcBsc3Lwc7feCsJ/B8J8B2cwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LnI6cG8cD+crsBgd3VeCsJ/B8J8BidwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LkMeCsJ/B8J8FkdF6KD8KB+KBgLBiLBmLBoLM0LnJ4WPmdsyEwdzL0d5feCsJ/B8J8BiKwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LmB2dzrB4dDoM1U6dv0B8dB+dBgexIeCsJ8BkeBmeCoe1G0LgRqeyKsevIueBweByeD0eB2ehB6GB8GB+G9H6ekB8e0mBeCgFB+epDgfxJifBkfBmfP+a7SofuCqfqReCkE2CufBwftc0fBeCkB/iB2fFoayRkON4f7IoOwB6f+C8ftGeCsJ/B8J8ByaI+foDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0Ls/CeCgFBggB+zBeCsJ/B8J8BigBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LGkgBDmgBVogBmLeCsJ/B8J8BigBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LGkgBDsgBDugBP4VsHwgBG8cD+cw2B0gBB2gBB4gBopB8gBC+gBBghB/KkhB70BeCsJ/B8J8BwOwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LgBohBB2O7lCqhBwKshBBuhBtVyhB5XeCsJ/B8JvFoKE0hBBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LxWeCsJ/B8JC6hB6BoRwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LkMeCsJ/B8J8B8hBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LriBiiBw0BoiBEqiBndeCsJ6BuiBF8JqBwiBS0iBgB2iBB4iBB6iBG8iBB+iBDgjBBijBBkjBiCmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L3BeCsJ6BwjBFyjBhD4jBB6jBB8jBI+jBBgkBEikBBkkBDokBBqkBBskBBukB+C0L3Z4kBrf8kBB+kBrnBglBrCilBxckONklB7IoOpOmlBJolBDqlBFoavoBulB3SkONwlB7IoO9VyUsDylBB0lBtR2lBtC4lBh6B8lBP4VE+lB/feCsJ/B8J8BigBwDmKDoKDqKBsKBuKDwKD0K" as usize, 1766, tbl.gotoPtr, 86868);
  decodeSparseVlq("B2KB4KF6KD8KB+KBgLBiLBmLBoLM0LGkgBDsgBDgmBP4VjgBeCsJ/B8J8BigBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LGkgBDimBDkmBP4V0pBmmB7mBqmBvYeCsJ/B8J8BsmBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LjJymB53BkON0mB7IoO1feCsJ/B8JC4mBB6mB5BoRwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L41BeCsJ/B8J8B+mBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L+GinBBknBjlBkONonB7IoOywBqnBG8cD+c0DeCsJ/B8J8BsnBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LkMeCsJ/B8J8BwO2BwnB6BmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LgB0OB2O+a0nBB2nBB6nBqPeCsJ/B8J8B8nBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L1hBkONgoB7IoOm6CioBG8cD+c0DeCsJ/B8J8BkoBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L3BeCsJ/B8J8BmoBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LrPqoBo0BsoBJolBDqlBFoagfuoBwKwoBByoBsJ2oBx1E8oBD+cuYeCsJ/B8J8B+oBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L3BeCsJ/B8J8BgpBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LyqCeCsJ/B8J8BopBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LlgCeCsJ/BupB1G0LkMeCsJ/BypB1G0LxWeCsJ/B8J8B0pBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L3tC+pBD0eB2ehB6GB8GB+G0eiqBrHkONkqB7IoO7KeCsJ/B8J8BmqBBoqBvDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LzEsqB/lCeCsJ/B8JBwqBByqB6BoRwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L3BeCsJ/B8JqBwiBS0qBiB2qBG8iBB+iBDgjBBijBBkjBS4qBB6qBB8qBuBmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LkMeCsJ/B8JqBwiBS0iBiB+qBG8iBB+iBDgjBBijBBkjBmBgrBBirBBkrBamKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L3BeCsJ/B8JqBwiBS0iBiBmrBG8iBB+iBDgjBBijBBkjB3BorBBqrBBsrBJmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L0xB0rB4K2rB1K4rB6K6rBoR8rBDqlBFoa8kCeCsJ/B8J8BgsBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiL" as usize, 1741, tbl.gotoPtr, 173754);
  decodeSparseVlq("BmLBoLM0L4binBBknBmCyhBsTmsBtEeCsJ/B8JqBwiBS0iBiB2qBG8iBB+iBDgjBBijBBkjBUosBuBmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L+gBeCsJ/B8JqBwiBS0iBiB+qBG8iBB+iBDgjBBijBBkjBoBusBamKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L2dysBoDeCsJ/B8JqBwiBS0iBiBmrBG8iBB+iBDgjBBijBBkjB5B0sBJmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LkMeCsJ/B2sB1G0L3BeCsJ/B4sBzD6sBiD0LkMeCsJ/ByjBjD+sBI+jBBgkBEikBBkkBDokBBqkBBskBBukBSgtBBitBrC0L3BeCsJ/ByjBjDmtBI+jBBgkBEikBBkkBDokBBqkBBskBBukBdotBhC0L3BeCsJ/ByjBjDstBI+jBBgkBEikBBkkBDokBBqkBBskBBukBlButB5B0L3BeCsJ/ByjBjDwtBI+jBBgkBEikBBkkBDokBBqkBBskBBukByBytBB0tBrB0Lx7B2tBI6tBB8tBq/BkuB5dquBqPeCsJ/B8J8BsuBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L3c0uBG2uBB4uBu+CovB0NeCsJ/B8J8BqvBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LxWeCsJ/B8JqBwiBS0iBiBuvBG8iBB+iBDgjBBijBBkjBYwvBByvBB0vBoBmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L+gBeCsJ/B8J8B4vBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LrrBeCsJ/B8J8B6vBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LlI8vB0hDeCsJ/B8J8BiwBwDmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L41BeCsJ/B8JqBwiBS0iBiBuvBG8iBB+iBDgjBBijBBkjBaqwBoBmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LrrBeCsJ/ByjBjDwwBI+jBBgkBEikBBkkBDokBBqkBBskBBukBXywBnC0L+gBeCsJ/B8JqBwiBS0iBiB4wBG8iBB+iBDgjBBijBBkjBP6wBB8wBB+wBxBmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L+gBeCsJ/B8JqBwiBS0iBiBgxBG8iBB+iBDgjBBijBBkjB0BixBBkxBBmxBMmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L+HoxB0qBsxBgYeCsJ/B8JqBwiBS0iBiB4wBG8iBB+iBDgjBBijBBkjBRwxBxBmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0L+gBeCsJ/B8JqBwiBS0iBiBgxBG8iBB+iBDgjBBijBBkjB2B0xBMmKDoKDqKBsKBuKDwKD0KB2KB4KF6KD8KB+KBgLBiLBmLBoLM0LkMeCsJ/ByjBjD2xBI+jBBgkBEikBBkkBDokBBqkBBskBBukBQ4xBuC0LkMeCsJ/ByjBjD6xBI+jBBgkBEikBBkkBDokBBqkBBskBBukBwB8xBuB0L" as usize, 1799, tbl.gotoPtr, 226381);
  decodeSparseVlq("BGBGBEBEBCBMBMBKBQBQBIBWBWBWBWBWBWBWBWBWBWBWBWBWBWBWBWBWBUBYBYBSBSBSBeBcBcBaBaBiBBgBBgBBaBaBkBBkBBOBqBBqBBqBBqBBqBBqBBqBBqBBqBBsBBsBBqBBwBBwBBuBBuBBqBByBByBBmBBoBBoBBoBB6BB8BB8BBgCBgCBmCBmCB0BBoCBqCBqCBsCBsCBuCBuCB0BB2CB2CB6CB6CByCBwCBgDBgDBiDBiDB+CBwCBoDBoDBmDBmDBkDBwCB2BBuDBsDBsDB4BB0DByDByDBqDB2DBwDB6DB6DB+DB+DBkCB8DB8DB8DB8DBqEBoEBoEBgEBuEBuEBwEBwEB0EB0EBmEB4EB4EByEB8EB8EByEBiFBiFBgFB+EB+EB4DBmFBmFBmFBmFBkFBkFBsFBsFBuFBuFBwFBwFB2FB0FB0FBkFB8FB6FBgGBgGB+FB6FBoFBiGBkGBmGBkGBiGBsGBqGBqGBoGBuGBwGBwGB0GB0GBqFB2GB2GB4GB4GB4FB6GB6GByGBiHBgHBgHB8GB+GB+GBoHBoHBmHBsHBuHBuHByFByHB0HB0HByFB2HB2HB4HB4HB4HB6HB6HB8HB8HB+HB+HB0CBgIBgIB0CB0CBmIBkIBkIBwHBqIBqIBiIBwIBsIByIB0IB0IB2IB2IBoIB8IB6IB6IB4IB4IB+IB+IBgJBgJB+BBmJBkJBkJBiJBkHBkHBsJBsJBuJBuJBwJBwJBoJB2JB2JB4JB4JByJB6JB6JB8JB8JB+JB+JB+JBqJBiKBiKBkKBkKB0JBmKBgKBoKBgKBqKBqKBwKBwKBuKBsKBsKBiEB0KB0KB6KB6KB4KB2KB2KBkEBkLBiLBiLBgLB+KB+KB+KB+KB+KByKByLBwLBwLBuLBsLB2LBsLB4LBsLBsLBsLBsLBsLBsLBsLB8KB8LBsMBqMBqMBoMBoMBmMByMBwMBwMBuMBuMB0MB0MB+MB8MB8MB6MB6MB4MB2MB2MBmLBkNBiNBiNBgNBoNBmNBmNBqNBqNByNBwNBwNBuNBsNBsNB+LB6NB4NB4NB2NB2NBoLB+NB8NB8NBgMBkOBiOBiOB0NBmOBqOBoOBoOBgOBuOBsOBsOBiMB2OB0OB0OByOByOBwOB8OB6OB6OB4OB4OB+OB+OBqLBkPBiPBiPBgPBoPBmPBmPBqPBqPBkMBqHBsPBwPBwPBuPByPByPByPByPByPByPB0PB0PB0PB0PB2PB2PB2PB2PB4PB4PBuIBuIB6PB6PB6PBiQBgQBgQB8PB8PBoQBmQBmQB+PB+PBkQBkQBqQBqQByQBwQBwQBsQBsQB2QB0QB0QBsQBsQB8QB6QB6QBuQBuQB4QB4QB+QB+QBkRBiRBmRBiRBoRBiRBiRBgRBgRBgRBgRBgRBgRBgRBgRBgRBgRBqRBqRBgRBgRBgRBwRByRBwRBuRBuRBgRB0RB0RBgRB4RB4RBgRB+RB8RB8RB2RBgS" as usize, 1494, tbl.ruleLhsPtr, 0);
  decodeSparseVlq("BgSBkSBiSBiSB2EB2EBoSBmSBmSB2EB2EBqSBqSB0LBwSBuSBuSB2SB0SB0SBsRB+SB8SBkTBiTBiTBoTBmTBmTBgTB8SBqTB8SB6SB6SBsRBsRBwTBuTB0TByTByTBuTBsTBsTB6RB6TB4TB4TB4SB8TB2TBySBySB+TB+TBsSBiUBiUBgUBmUBkUBkUB6LBqUBoUBoUB6EBwUBuUBuUB4CBsUBsUByUByUB0UB0UB8CB4UB2UB2UBiCBsE" as usize, 252, tbl.ruleLhsPtr, 512);
  decodeSparseVlq("ACBCBCBECEBCCGBCCGBCBCBCBCBCBCBCBCBCBCBCBCBCBCBCBCBCBGBCBCBCBEBGBEBEBCBGBEBEBEBCBEBCBCCGBCBCBCBCBCBCBCBCBEBCBCBEBCBCBCCEBCCEBCBCBCBCBCCCCCCOBCBCCCCCCMBCCCCKBCBCCCCIBCBCCCBCBKBCBGBEBECUBEBECEBCBEBECCCGBEBEBCBCBEBCCGBCCCCCCIBCCMBCCIBCBCBEBECCBCBCBCBCBCBCBECCCCBCBEBCCIBGBCBCCEBCBGBCBCBGBCBEBEBECEBCBCCCCIBCBCBCCGBCCGBEBECEBCBCBCBCBEBCBCCIBCBCCGBCBCBCBCBCBCBCBCCCCGBCCEBCBEBECEBCCGBCBEBCBCCCCGBEBCCEBEBCBCBCCGBEBECEBCBCBCCCCCBCBGBCCCCGBCCCCCBCBCBIBCBCBCCGBCBIBCBGBCCCBCBEBECGBCCCBCBEBECGBEBCCEBCBCBCBCBCBEBEBCBCBEBCBMBCBKBCBCBCBCBCBCBCBEBEBEBEBCBCCIBEBEBCBCCECEBEBCBCCEBCCQBEBECIBEBECECEBECEBCCQBEBEBCBCCMBEBECMBEBECEBCBEBCCEBEBECMBEBEBCBCCIBEBEBCBCCECOBEBECIBEBECECOBMBIBECOBCBCBCBCBCBCBCBCBCBCBCBCBCBCBCBCBCBCBKBGBCBEBEBCBEBCBEBEBCBEBCBEBCBGBCBEBEBCBGBEBEBEBCBEBCBEBEBCBEBCBGBCBEBCBKBCBKBCBGBCBEBCBCBCBCBCBCBCBCBIBGBCCIBEBCBCBEBCBCCIBCCGBCCGBEBECEBEBCBEBEBCBGBEBEBEBCBEBCBCCGBEBECEBCCGBEBCBEBEBCBEBCCEBCBEBCBCCEBCBEBCBEBEBCBCBCCEBEBECEBCBGBCBCBCCKBCCCBEBECEBEBECEBEBECIBCBCBCCCCEBEBECEBE" as usize, 986, tbl.ruleLenPtr, 0);
  decodeSparseVlq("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" as usize, 2232, tbl.ruleKindPtr, 0);
  decodeSparseVlq("BieBieBnegCBlegCBlegCBiOBiOBregCBpegCBpegCBiOBiOBtegCBtegCBsWBzegCBxegCBxegCB5egCB3egCB3egCBqdBhfgCB/egCBnfgCBlfgCBlfgCBrfgCBpfgCBpfgCBjfgCB/egCBtfgCB/egCB9egCB9egCBqdBqdBzfgCBxfgCB3fgCB1fgCB1fgCBxfgCBvfgCBvfgCB8dB9fgCB7fgCB7fgCB6eB//gQgCB4fB0eB0eBhgBgCBhgBgCBueBlgBgCBlgBgCBigBBpgBgCBngBgCBngBgCByWBtgBgCBrgBgCBrgBgCBmOBzgBgCBxgBgCBxgBgCBwLBugBBugBB1gBgCB1gBgCB3gBgCB3gBgCB0LB7gBgCB5gBgCB5gBgCB2KB0N" as usize, 400, tbl.ruleKindPtr, 511);
  decodeSparseVlq("BEB9dCBrdBBEB9dCBtdBBEB9BCBniBBBEBtSCBlKB" as usize, 41, tbl.conflictPtr, 0);
  decodeSparseVlq("BoGBmiCBqGB+gCBmhCBqhCBkhCBuhCBskCBofBqfBsfBufBwfByfB0fBoiCB2fBsiCB4fBCBshCBsGBuGBwGByGB0GB2GB4GB6GB8GB+GBgHBiHBkHBmHBoHBqHBqiCBsHBghCBkiCBihCBuHBohCBwHByHB0HBGB2HB4HB6HB8HB+HBmmCBqmCBgIBiIBkIBmIBoIBqIBsIBuIBwIByIB0IB2IB4IB6IB6fB8IB+IBgJBiJBkJBmJBoJBqJBsJBuJBwJByJB0JB2JBEBKB4JB6JB8JBmkCBqkCB+J" as usize, 294, termMapPtr, 0);
    let precTblPtr: usize = glrPrecTableNew(38);
    glrPrecSet(precTblPtr, 134, 1, 0, 0);
    glrPrecSet(precTblPtr, 249, 2, 0, 0);
    glrPrecSet(precTblPtr, 213, 2, 0, 0);
    glrPrecSet(precTblPtr, 371, 2, 0, 0);
    glrPrecSet(precTblPtr, 371, 2, 0, 0);
    glrPrecSet(precTblPtr, 368, 2, 0, 0);
    glrPrecSet(precTblPtr, 374, 2, 0, 0);
    glrPrecSet(precTblPtr, 374, 2, 0, 0);
    glrPrecSet(precTblPtr, 377, 2, 0, 0);
    glrPrecSet(precTblPtr, 377, 2, 0, 0);
    glrPrecSet(precTblPtr, 381, 2, 0, 0);
    glrPrecSet(precTblPtr, 381, 2, 0, 0);
    glrPrecSet(precTblPtr, 378, 2, 0, 0);
    glrPrecSet(precTblPtr, 378, 2, 0, 0);
    glrPrecSet(precTblPtr, 397, 2, 0, 0);
    glrPrecSet(precTblPtr, 397, 2, 0, 0);
    glrPrecSet(precTblPtr, 414, 2, 0, 0);
    glrPrecSet(precTblPtr, 414, 2, 0, 0);
    glrPrecSet(precTblPtr, 412, 2, 0, 0);
    glrPrecSet(precTblPtr, 418, 2, 0, 0);
    glrPrecSet(precTblPtr, 418, 2, 0, 0);
    glrPrecSet(precTblPtr, 421, 2, 0, 0);
    glrPrecSet(precTblPtr, 421, 2, 0, 0);
    glrPrecSet(precTblPtr, 430, 1, 0, 0);
    glrPrecSet(precTblPtr, 460, 3, 2, 0);
    glrPrecSet(precTblPtr, 462, 3, 2, 0);
    glrPrecSet(precTblPtr, 463, 2, 2, 0);
    glrPrecSet(precTblPtr, 459, 1, 0, 0);
    glrPrecSet(precTblPtr, 458, 1, 0, 0);
    glrPrecSet(precTblPtr, 508, 2, 0, 0);
    cachedPrecTblPtr = precTblPtr;
    cachedTblPtr = tblPtr;
    cachedTermMapPtr = termMapPtr;
  }
  glrSetActivePrecTable(cachedPrecTblPtr);
  dslTokenize(lexPtr);
  let initCap: i32 = (srcLen >> 2) if srcLen > 4096 else 1024;
  lastArenaPtr = cstNewArena(srcPtr, srcLen, initCap);
  lastRootId = glrParse(cachedTblPtr, lexPtr, lastArenaPtr, cachedTermMapPtr, 94);
  return lastRootId;
}

@unsafe
export function aotGlrCountCstErrors(arenaPtr: usize): i32 {
  if (arenaPtr == 0) return 0;
  let a: CstArena = (arenaPtr as CstArena);
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < a.nodeCount; i += 1) {
    if (((cstNodePtr(arenaPtr, i)) as CstNode).kind == CST_ERROR) cnt += 1;
  }
  return cnt;
}

@unsafe
export function aotGlrNodeTextEq(arenaPtr: usize, nodeId: i32, litPtr: usize, litLen: i32): bool {
  if (arenaPtr == 0 || nodeId < 0) return false;
  let a: CstArena = (arenaPtr as CstArena);
  let n: CstNode = ((cstNodePtr(arenaPtr, nodeId)) as CstNode);
  if (n.end - n.start != litLen) return false;
  for (let i: i32 = 0; i < litLen; i += 1) {
    if (load<u8>(a.srcPtr + ((n.start + i) as usize)) != load<u8>(litPtr + (i as usize))) return false;
  }
  return true;
}

@unsafe
export function aotGlrParseArena(srcPtr: usize, srcLen: i32): usize {
  let root: i32 = parseWithAotGlr(srcPtr, srcLen);
  if (root < 0 && lastArenaPtr != 0) {
    lastRootId = cstNewNode(lastArenaPtr, CST_ERROR, 0, srcLen);
  }
  return lastArenaPtr;
}

@unsafe
export function aotGlrParse(srcPtr: usize, srcLen: i32): ptr<AotParseResult> {
  let arena: usize = aotGlrParseArena(srcPtr, srcLen);
  let rp: ptr<AotParseResult> = alloc(sizeof(AotParseResult)) as ptr<AotParseResult>;
  rp.arena = arena;
  rp.root = lastRootId;
  rp.errorCount = aotGlrCountCstErrors(arena);
  return rp;
}

export function parseWithAotGlrFormat(fmtPtr: usize, fmtLen: i32, srcPtr: usize, srcLen: i32): i32 {
  arenaInit(32);
  if (fmtLen <= 0 || fmtLen > 64) return parseWithAotGlr(srcPtr, srcLen);
  let totalLen: i32 = 6 + fmtLen + 3 + srcLen;
  let tmp: usize = alloc(totalLen + 1);
  store<u8>(tmp, 95); store<u8>(tmp + 1, 95); store<u8>(tmp + 2, 70); store<u8>(tmp + 3, 77); store<u8>(tmp + 4, 84); store<u8>(tmp + 5, 95);
  for (let i: i32 = 0; i < fmtLen; i += 1) store<u8>(tmp + ((6 + i) as usize), load<u8>(fmtPtr + (i as usize)));
  store<u8>(tmp + ((6 + fmtLen) as usize), 95); store<u8>(tmp + ((7 + fmtLen) as usize), 95); store<u8>(tmp + ((8 + fmtLen) as usize), 32);
  let off: i32 = 9 + fmtLen;
  for (let i: i32 = 0; i < srcLen; i += 1) store<u8>(tmp + ((off + i) as usize), load<u8>(srcPtr + (i as usize)));
  store<u8>(tmp + (totalLen as usize), 0);
  return parseWithAotGlr(tmp, totalLen);
}
