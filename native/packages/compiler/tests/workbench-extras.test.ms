// SPDX-License-Identifier: AGPL-3.0-or-later
// Comprehensive tests for the 4 ported DSL workbench extras:
//   - closed-loop.ms (Closed-Loop LSP quickfix synthesis & structural validation)
//   - typesys-mixins.ms (HM type system, transform mixins, writeback & tabular schemas)
//   - i18n-extractors.ms (i18n message key & semantic/lifecycle hook extractors over 20 B CstArena)
//   - fuzzer.ms (deterministic grammar fuzzer & mutator over SymbolicNode rules)
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { abs, cos, exp, sin, sqrt, tanh } from "@modelscript/std/core/math";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { CST_ERROR, CstArena, cstNodeSetFieldId } from "../src/parse/cst";
import { SymbolicBlockHeader, SymbolicNode } from "../src/grammar/sym";
import { NodeKind } from "../src/ir/ast";
import {
  ClosedLoopDiagKind,
  closedLoopSuggestFixes,
  closedLoopValidatePatch,
} from "../src/workbench/closed-loop";
import {
  DualPair,
  IntervalPair,
  McCormickBounds,
  TabularColumnType,
  TabularSchema,
  TabularSheetKind,
  TransformMixin,
  TransformMixinKind,
  TransformOpKind,
  TypeKind,
  TypeSysSchema,
  WritebackMode,
  WritebackSpec,
} from "../src/workbench/typesys-mixins";
import {
  HookExtractor,
  HookKind,
  I18nContextMode,
  I18nExtractor,
} from "../src/workbench/i18n-extractors";
import { fuzzLanguage, fuzzMutate } from "../src/workbench/fuzzer";

function strContains(hay: String, needle: String): bool {
  if (needle.len <= 0) return true;
  if (hay.len < needle.len) return false;
  let limit = hay.len - needle.len;
  for (let i: isize = 0; i <= limit; i += 1) {
    if (bytesSliceEqual((hay.data as usize) + (i as usize), needle.len as usize, needle.data as usize, needle.len as usize)) {
      return true;
    }
  }
  return false;
}

function strEq(a: String, b: String): bool {
  return bytesSliceEqual(a.data as usize, a.len as usize, b.data as usize, b.len as usize);
}

function approxEq(a: f64, b: f64, tol: f64): bool {
  return abs(a - b) <= tol;
}

function makeSymNode(
  kind: NodeKind,
  name: String,
  left: usize,
  right: usize,
  nextPtr: usize
): usize {
  let ptr: usize = alloc(sizeof(SymbolicNode) as usize);
  unsafe {
    let n = ptr as SymbolicNode;
    n.kind = kind;
    n.op = 0;
    n.resolvedType = 0;
    n.intVal = 0;
    n.floatVal = 0.0;
    n.namePtr = name.data as usize;
    n.nameLen = name.len as i32;
    n.leftPtr = left;
    n.rightPtr = right;
    n.next = (nextPtr as SymbolicNode) if nextPtr != 0 else null;
  }
  return ptr;
}

export function test_closed_loop_quickfixes(): i32 {
  // 1. Definition naming fix (1003): capitalize "vehicle" -> "Vehicle"
  let defSrc: String = "part def vehicle {}";
  let defTarget: String = "vehicle";
  let out1 = new ByteBuffer(256);
  let n1 = closedLoopSuggestFixes(
    defSrc.data as usize,
    defSrc.len as i32,
    ClosedLoopDiagKind.DefNaming as i32,
    0,
    defSrc.len as i32,
    defTarget.data as usize,
    defTarget.len as i32,
    out1
  );
  if (n1 != 1) return 1;
  let v1 = out1.toView();
  if (!strContains(v1, "\"newText\":\"Vehicle\"")) return 2;
  if (!strContains(v1, "Capitalize definition name to 'Vehicle'")) return 3;

  // 2. Usage naming fix (1004): lowercase "Engine" -> "engine"
  let useSrc: String = "part Engine : Vehicle;";
  let useTarget: String = "Engine";
  let out2 = new ByteBuffer(256);
  let n2 = closedLoopSuggestFixes(
    useSrc.data as usize,
    useSrc.len as i32,
    ClosedLoopDiagKind.UsageNaming as i32,
    0,
    useSrc.len as i32,
    useTarget.data as usize,
    useTarget.len as i32,
    out2
  );
  if (n2 != 1) return 4;
  if (!strContains(out2.toView(), "\"newText\":\"engine\"")) return 5;

  // 3. Package naming fix (1005): capitalize "aero" -> "Aero"
  let pkgSrc: String = "package aero {}";
  let pkgTarget: String = "aero";
  let out3 = new ByteBuffer(256);
  let n3 = closedLoopSuggestFixes(
    pkgSrc.data as usize,
    pkgSrc.len as i32,
    ClosedLoopDiagKind.PkgNaming as i32,
    0,
    pkgSrc.len as i32,
    pkgTarget.data as usize,
    pkgTarget.len as i32,
    out3
  );
  if (n3 != 1) return 6;
  if (!strContains(out3.toView(), "\"newText\":\"Aero\"")) return 7;

  // 4. Inverted multiplicity fix (3004): [5..2] -> [2..5] and [*..1] -> [1..*]
  let multSrc: String = "part wheel [5..2];";
  let out4 = new ByteBuffer(256);
  let n4 = closedLoopSuggestFixes(
    multSrc.data as usize,
    multSrc.len as i32,
    ClosedLoopDiagKind.InvertedMult as i32,
    0,
    multSrc.len as i32,
    0,
    0,
    out4
  );
  if (n4 != 1) return 8;
  if (!strContains(out4.toView(), "\"newText\":\"2..5\"")) return 9;

  let starSrc: String = "part item [*..1];";
  let out4b = new ByteBuffer(256);
  let n4b = closedLoopSuggestFixes(
    starSrc.data as usize,
    starSrc.len as i32,
    ClosedLoopDiagKind.InvertedMult as i32,
    0,
    starSrc.len as i32,
    0,
    0,
    out4b
  );
  if (n4b != 1 || !strContains(out4b.toView(), "\"newText\":\"1..*\"")) return 10;

  // 5. Missing delimiter fix (1001): missing ';' and missing '}'
  let delSrc: String = "package P {\n  part a";
  let out5 = new ByteBuffer(512);
  let n5 = closedLoopSuggestFixes(
    delSrc.data as usize,
    delSrc.len as i32,
    ClosedLoopDiagKind.MissingDelim as i32,
    delSrc.len as i32,
    delSrc.len as i32,
    0,
    0,
    out5
  );
  if (n5 < 2) return 11;
  let v5 = out5.toView();
  if (!strContains(v5, "\"newText\":\";\"")) return 12;
  if (!strContains(v5, "\"newText\":\"}\"")) return 13;

  // 6. Unresolved scalar fix (2002): insert ScalarValues::* import inside package
  let sclSrc: String = "package P {\n  attribute x : Real;\n}";
  let sclTarget: String = "Real";
  let out6 = new ByteBuffer(256);
  let n6 = closedLoopSuggestFixes(
    sclSrc.data as usize,
    sclSrc.len as i32,
    ClosedLoopDiagKind.UnresolvedScalar as i32,
    28,
    32,
    sclTarget.data as usize,
    sclTarget.len as i32,
    out6
  );
  if (n6 != 1) return 14;
  if (!strContains(out6.toView(), "import ScalarValues::*;")) return 15;

  // Already imported -> no duplicate suggestion
  let sclDone: String = "package P {\n  import ScalarValues::*;\n  attribute x : Real;\n}";
  let out6b = new ByteBuffer(128);
  let n6b = closedLoopSuggestFixes(
    sclDone.data as usize,
    sclDone.len as i32,
    ClosedLoopDiagKind.UnresolvedScalar as i32,
    54,
    58,
    sclTarget.data as usize,
    sclTarget.len as i32,
    out6b
  );
  if (n6b != 0) return 16;

  // 7. Validation negative cases
  let valSrc: String = "part a = \"hello\"; // comment\n";
  let badIdent: String = "9bad";
  let semi: String = ";";
  let rbrace: String = "}";
  // Edit inside string literal must be rejected
  if (closedLoopValidatePatch(valSrc.data as usize, valSrc.len as i32, 1004, 11, 12, semi.data as usize, 1) != 0) return 17;
  // Edit inside line comment must be rejected
  if (closedLoopValidatePatch(valSrc.data as usize, valSrc.len as i32, 1004, 22, 23, semi.data as usize, 1) != 0) return 18;
  // Invalid identifier start digit rejected
  if (closedLoopValidatePatch(defSrc.data as usize, defSrc.len as i32, 1003, 9, 16, badIdent.data as usize, 4) != 0) return 19;
  // Duplicate semicolon rejected
  if (closedLoopValidatePatch(valSrc.data as usize, valSrc.len as i32, 1001, 16, 16, semi.data as usize, 1) != 0) return 20;
  // Brace mismatch on non-1001 diagnostic rejected
  if (closedLoopValidatePatch(defSrc.data as usize, defSrc.len as i32, 1003, 0, 0, rbrace.data as usize, 1) != 0) return 21;
  // No-op edit rejected
  if (closedLoopValidatePatch(defSrc.data as usize, defSrc.len as i32, 1003, 9, 16, defTarget.data as usize, 7) != 0) return 22;

  // Empty source returns []
  let outEmpty = new ByteBuffer(16);
  if (closedLoopSuggestFixes(0, 0, 1001, 0, 0, 0, 0, outEmpty) != 0) return 23;
  if (!strEq(outEmpty.toView(), "[]")) return 24;

  return 0;
}

export function test_typesys_and_transform_mixins(): i32 {
  let ts = TypeSysSchema.create(16);
  let tInt = ts.allocType(TypeKind.Primitive as i32, 4, 0, 0, 0, 0);
  let tFloat = ts.allocType(TypeKind.Primitive as i32, 8, 0, 0, 0, 0);
  let tVarA = ts.allocTypeVar();
  let tVarB = ts.allocTypeVar();
  let tPtrInt = ts.allocPointer(tInt);
  let tPtrVarA = ts.allocPointer(tVarA);
  let tFn1 = ts.allocFunction(tVarA, tVarB);
  let tFn2 = ts.allocFunction(tInt, tFloat);

  // Unify function types recursively: (a -> b) ~ (i32 -> f64)
  if (!ts.unify(tFn1, tFn2)) return 1;
  if (ts.find(tVarA) != tInt) return 2;
  if (ts.find(tVarB) != tFloat) return 3;
  if (!ts.unify(tPtrInt, tPtrVarA)) return 4;

  // Incompatible primitive unification increments error count
  if (ts.unify(tInt, tFloat)) return 5;
  if (ts.unifyErrorCount != 1) return 6;

  // Occurs check: v ~ Ptr<v> must fail
  let tRecVar = ts.allocTypeVar();
  let tPtrRec = ts.allocPointer(tRecVar);
  if (ts.unify(tRecVar, tPtrRec)) return 7;
  if (ts.unifyErrorCount != 2) return 8;

  // Subtyping & covariant pointers
  let tSub = ts.allocType(TypeKind.Struct as i32, 16, 1, 0, 0, 0);
  let tSup = ts.allocType(TypeKind.Struct as i32, 16, 2, 0, 0, 0);
  if (ts.isAssignableTo(tSup, tSub)) return 9;
  ts.addSubtype(tSub, tSup);
  if (!ts.isAssignableTo(tSup, tSub)) return 10;
  let tPtrSub = ts.allocPointer(tSub);
  let tPtrSup = ts.allocPointer(tSup);
  if (!ts.isAssignableTo(tPtrSup, tPtrSub)) return 11;

  // Force type & subtype arena growth beyond initial capacities
  for (let i: i32 = 0; i < 40; i += 1) {
    let tv = ts.allocTypeVar();
    ts.addSubtype(tv, tSup);
  }
  if (ts.count <= 40 || ts.subtypeCount <= 40) return 12;

  // TransformMixin: Interval arithmetic
  let mx = TransformMixin.create(TransformMixinKind.Interval as i32);
  if (mx.nextNoiseSymbol() != 1 || mx.nextNoiseSymbol() != 2) return 13;

  let ia = IntervalPair { lo: -2.0, hi: 3.0 };
  let ib = IntervalPair { lo: 1.0, hi: 4.0 };
  let iAdd = mx.evalIntervalBinary(TransformOpKind.Add as i32, ia, ib);
  if (!approxEq(iAdd.lo, -1.0, 1e-12) || !approxEq(iAdd.hi, 7.0, 1e-12)) return 14;
  let iSub = mx.evalIntervalBinary(TransformOpKind.Sub as i32, ia, ib);
  if (!approxEq(iSub.lo, -6.0, 1e-12) || !approxEq(iSub.hi, 2.0, 1e-12)) return 15;
  let iMul = mx.evalIntervalBinary(TransformOpKind.Mul as i32, ia, ib);
  if (!approxEq(iMul.lo, -8.0, 1e-12) || !approxEq(iMul.hi, 12.0, 1e-12)) return 16;
  let iDiv = mx.evalIntervalBinary(TransformOpKind.Div as i32, ia, ib);
  if (!approxEq(iDiv.lo, -2.0, 1e-12) || !approxEq(iDiv.hi, 3.0, 1e-12)) return 17;
  let iZero = IntervalPair { lo: -1.0, hi: 1.0 };
  let iDivZ = mx.evalIntervalBinary(TransformOpKind.Div as i32, ia, iZero);
  if (iDivZ.lo > -1.0e300 || iDivZ.hi < 1.0e300) return 18;

  let iExp = mx.evalIntervalUnary(TransformOpKind.Exp as i32, IntervalPair { lo: 0.0, hi: 1.0 });
  if (!approxEq(iExp.lo, 1.0, 1e-9) || !approxEq(iExp.hi, exp(1.0), 1e-9)) return 19;
  let iRelu = mx.evalIntervalUnary(TransformOpKind.Relu as i32, ia);
  if (!approxEq(iRelu.lo, 0.0, 1e-12) || !approxEq(iRelu.hi, 3.0, 1e-12)) return 20;
  let iSqrt = mx.evalIntervalUnary(TransformOpKind.Sqrt as i32, IntervalPair { lo: 4.0, hi: 9.0 });
  if (!approxEq(iSqrt.lo, 2.0, 1e-12) || !approxEq(iSqrt.hi, 3.0, 1e-12)) return 21;

  // McCormick envelope must enclose x*y
  let mc: McCormickBounds = mx.evalMcCormickMul(1.5, 2.5, 1.0, 2.0, 2.0, 3.0);
  if (mc.convexLo > 3.75 + 1e-12 || mc.concaveHi < 3.75 - 1e-12) return 22;

  // Forward-mode tangent (dual numbers)
  let da = DualPair { val: 2.0, deriv: 1.0 };
  let db = DualPair { val: 3.0, deriv: 0.0 };
  let dMul = mx.evalTangentBinary(TransformOpKind.Mul as i32, da, db);
  if (!approxEq(dMul.val, 6.0, 1e-12) || !approxEq(dMul.deriv, 3.0, 1e-12)) return 23;
  let dSin = mx.evalTangentUnary(TransformOpKind.Sin as i32, DualPair { val: 0.5, deriv: 1.0 });
  if (!approxEq(dSin.val, sin(0.5), 1e-12) || !approxEq(dSin.deriv, cos(0.5), 1e-12)) return 24;
  let dSqrt = mx.evalTangentUnary(TransformOpKind.Sqrt as i32, DualPair { val: 4.0, deriv: 1.0 });
  if (!approxEq(dSqrt.val, 2.0, 1e-12) || !approxEq(dSqrt.deriv, 0.25, 1e-12)) return 25;
  let dTanh = mx.evalTangentUnary(TransformOpKind.Tanh as i32, DualPair { val: 0.5, deriv: 1.0 });
  let th = tanh(0.5);
  if (!approxEq(dTanh.val, th, 1e-12) || !approxEq(dTanh.deriv, 1.0 - th * th, 1e-12)) return 26;
  let dSig = mx.evalTangentUnary(TransformOpKind.Sigmoid as i32, DualPair { val: 0.0, deriv: 1.0 });
  if (!approxEq(dSig.val, 0.5, 1e-12) || !approxEq(dSig.deriv, 0.25, 1e-12)) return 27;

  // Adjoint & sparsity helpers
  let adj = mx.evalAdjointMul(2.0, 3.0, 5.0);
  if (!approxEq(adj.val, 15.0, 1e-12) || !approxEq(adj.deriv, 10.0, 1e-12)) return 28;
  if (mx.evalSparsityOr(0, 0) != 0 || mx.evalSparsityOr(0, 1) != 1) return 29;

  return 0;
}

export function test_writeback_and_tabular_schema(): i32 {
  // Out-of-order WritebackSpec edits applied in single sorted pass
  let src: String = "mass = 10; drag = 20;";
  let fieldName: String = "value";
  let wb = WritebackSpec.create(WritebackMode.DirectSpan as i32, fieldName.data as usize, fieldName.len as i32);
  let r2: String = "99.5";
  let r1: String = "42";
  // Insert second edit before first to verify sorting
  wb.addEdit(18, 20, r2.data as usize, r2.len as i32);
  wb.addEdit(7, 9, r1.data as usize, r1.len as i32);
  // Overlapping edit inside [7, 9) must be skipped
  let badOverlap: String = "XXX";
  wb.addEdit(8, 9, badOverlap.data as usize, badOverlap.len as i32);

  let outWb = new ByteBuffer(64);
  wb.applyEdits(src.data as usize, src.len as i32, outWb);
  if (!strEq(outWb.toView(), "mass = 42; drag = 99.5;")) return 1;

  // TabularSchema with validation, writeback, CSV/TSV export
  let sheetId: String = "params";
  let tab = TabularSchema.create(sheetId.data as usize, sheetId.len as i32, TabularSheetKind.Flat as i32);
  let c0Name: String = "name";
  let c0Hdr: String = "Name";
  let c1Name: String = "val";
  let c1Hdr: String = "Value";
  let c0 = tab.addColumn(c0Name.data as usize, c0Name.len as i32, c0Hdr.data as usize, c0Hdr.len as i32, TabularColumnType.String as i32, false, WritebackMode.DirectSpan as i32);
  let c1 = tab.addColumn(c1Name.data as usize, c1Name.len as i32, c1Hdr.data as usize, c1Hdr.len as i32, TabularColumnType.Number as i32, true, WritebackMode.DirectSpan as i32);
  let row0 = tab.addRow();
  let vName: String = "mass, kg";
  let vNum: String = "10";
  let vBad: String = "abc";
  if (!tab.setCell(row0, c0, vName.data as usize, vName.len as i32, 0, 4)) return 2;
  if (!tab.setCell(row0, c1, vNum.data as usize, vNum.len as i32, 7, 9)) return 3;

  // Readonly column rejects writeback
  let wb2 = WritebackSpec.create(WritebackMode.DirectSpan as i32, fieldName.data as usize, fieldName.len as i32);
  if (tab.updateCellWriteback(row0, c0, vBad.data as usize, vBad.len as i32, wb2)) return 4;

  // Invalid numeric writeback fails validation but records edit
  if (tab.updateCellWriteback(row0, c1, vBad.data as usize, vBad.len as i32, wb2)) return 5;
  // Valid numeric update passes validation
  let vNew: String = "-12.5";
  if (!tab.updateCellWriteback(row0, c1, vNew.data as usize, vNew.len as i32, wb2)) return 6;

  let csvBuf = new ByteBuffer(128);
  tab.exportCsv(csvBuf);
  if (!strEq(csvBuf.toView(), "Name,Value\n\"mass, kg\",-12.5\n")) return 7;

  let tsvBuf = new ByteBuffer(128);
  tab.exportTsv(tsvBuf);
  if (!strEq(tsvBuf.toView(), "Name\tValue\nmass, kg\t-12.5\n")) return 8;

  return 0;
}

export function test_i18n_and_hook_extractors(): i32 {
  // Hand-built 20 B relative-span CstArena:
  // "scope Alpha {\n  msg \"Hello\"\n  msg \"Hello\"\n}\nscope Beta {\n  msg \"Hello\"\n}"
  let src: String = "scope Alpha {\n  msg \"Hello\"\n  msg \"Hello\"\n}\nscope Beta {\n  msg \"Hello\"\n}";
  let arena = new CstArena(src.data as usize, src.len as i32, 64);

  let K_ROOT: i32 = 1;
  let K_SCOPE: i32 = 10;
  let K_NAME: i32 = 11;
  let K_MSG: i32 = 12;
  let K_STR: i32 = 13;

  let root = arena.newNode(K_ROOT, 0, src.len as i32);

  // Alpha scope (offset 0..43)
  let sAlpha = arena.newNode(K_SCOPE, 0, 43);
  let nAlpha = arena.newNode(K_NAME, 6, 11); // "Alpha"
  cstNodeSetFieldId(arena.nodePtr(nAlpha), 1);

  let m1 = arena.newNode(K_MSG, 16, 27); // line 2
  let t1 = arena.newNode(K_STR, 20, 27); // "\"Hello\""
  cstNodeSetFieldId(arena.nodePtr(t1), 2);
  arena.addChild(m1, t1);

  let m2 = arena.newNode(K_MSG, 30, 41); // line 3 (duplicate msgid in same scope)
  let t2 = arena.newNode(K_STR, 34, 41); // "\"Hello\""
  cstNodeSetFieldId(arena.nodePtr(t2), 2);
  arena.addChild(m2, t2);

  // Error node under Alpha must be ignored
  let errN = arena.newNode(CST_ERROR, 41, 42);

  arena.addChild(sAlpha, nAlpha);
  arena.addChild(sAlpha, m1);
  arena.addChild(sAlpha, m2);
  arena.addChild(sAlpha, errN);

  // Beta scope (offset 44..74)
  let sBeta = arena.newNode(K_SCOPE, 44, 74);
  let nBeta = arena.newNode(K_NAME, 50, 54); // "Beta"
  cstNodeSetFieldId(arena.nodePtr(nBeta), 1);

  let m3 = arena.newNode(K_MSG, 59, 70); // line 6
  let t3 = arena.newNode(K_STR, 63, 70); // "\"Hello\""
  cstNodeSetFieldId(arena.nodePtr(t3), 2);
  arena.addChild(m3, t3);

  arena.addChild(sBeta, nBeta);
  arena.addChild(sBeta, m3);

  arena.addChild(root, sAlpha);
  arena.addChild(root, sBeta);

  // i18n extraction: 2 distinct entries (Alpha\x04Hello, Beta\x04Hello)
  let i18n = I18nExtractor.create(16);
  i18n.addRule(K_SCOPE, -2, I18nContextMode.Scope as i32, true, 1, false);
  i18n.addRule(K_MSG, 2, I18nContextMode.Scope as i32, false, -1, true);

  let srcFile: String = "ui.ms";
  let added = i18n.extractFromCst(arena, root, srcFile.data as usize, srcFile.len as i32);
  if (added != 3) return 1;
  if (i18n.count() != 2) return 2;

  let msg0 = String.new(i18n.msgIdPtr(0), i18n.msgIdLen(0) as isize);
  let ctxt0 = String.new(i18n.msgCtxtPtr(0), i18n.msgCtxtLen(0) as isize);
  let ctxt1 = String.new(i18n.msgCtxtPtr(1), i18n.msgCtxtLen(1) as isize);
  if (!strEq(msg0, "Hello")) return 3;
  if (!strEq(ctxt0, "Alpha")) return 4;
  if (!strEq(ctxt1, "Beta")) return 5;
  if (i18n.entryAt(0).locCount != 2) return 6;

  let potBuf = new ByteBuffer(512);
  i18n.generatePot(potBuf);
  let potView = potBuf.toView();
  if (!strContains(potView, "#: ui.ms:2\n")) return 7;
  if (!strContains(potView, "#: ui.ms:3\n")) return 8;
  if (!strContains(potView, "msgctxt \"Alpha\"\n")) return 9;
  if (!strContains(potView, "msgctxt \"Beta\"\n")) return 10;
  if (!strContains(potView, "msgid \"Hello\"\n")) return 11;

  // Hook extraction over same CstArena
  let hx = HookExtractor.create(16);
  let hIdx: String = "indexScope";
  let hTk: String = "Scope";
  let hLint: String = "checkMsg";
  hx.addRule(K_SCOPE, 1, HookKind.Indexer as i32, hIdx.data as usize, hIdx.len as i32, hTk.data as usize, hTk.len as i32, true);
  hx.addRule(K_MSG, 2, HookKind.Lint as i32, hLint.data as usize, hLint.len as i32, 0, 0, false);

  let hExtracted = hx.extractFromCst(arena, root);
  if (hExtracted != 5 || hx.count() != 5) return 12;
  if (hx.countByKind(HookKind.Indexer as i32) != 2) return 13;
  if (hx.countByKind(HookKind.Lint as i32) != 3) return 14;
  // First extracted hook in pre-order DFS should be Alpha scope (0..43)
  let h0 = hx.entryAt(0);
  if (h0.startOff != 0 || h0.endOff != 43) return 15;

  let jsonBuf = new ByteBuffer(512);
  hx.emitJson(jsonBuf);
  let jsonView = jsonBuf.toView();
  if (!strContains(jsonView, "\"count\":5")) return 16;
  if (!strContains(jsonView, "\"kind\":\"indexer\"")) return 17;
  if (!strContains(jsonView, "\"rule\":\"Alpha\"")) return 18;
  if (!strContains(jsonView, "\"hook\":\"checkMsg\"")) return 19;

  return 0;
}

export function test_grammar_fuzzer(): i32 {
  // Build a minimal `meta language { rules { program = seq("let", field("name", ident), "=", expr, ";"); expr = choice(int_lit, float_lit, str_lit); } }`
  let nStrLet = makeSymNode(NodeKind.Str, "let", 0, 0, 0);
  let nIdent = makeSymNode(NodeKind.Ident, "ident", 0, 0, 0);
  let nFieldArg1 = makeSymNode(NodeKind.Str, "name", 0, 0, nIdent);
  let nField = makeSymNode(NodeKind.Call, "field", nFieldArg1, 0, 0);
  let nStrEq = makeSymNode(NodeKind.Str, "=", 0, 0, 0);
  let nExprRef = makeSymNode(NodeKind.Ident, "expr", 0, 0, 0);
  let nStrSemi = makeSymNode(NodeKind.Str, ";", 0, 0, 0);
  unsafe {
    (nStrLet as SymbolicNode).next = nField as SymbolicNode;
    (nField as SymbolicNode).next = nStrEq as SymbolicNode;
    (nStrEq as SymbolicNode).next = nExprRef as SymbolicNode;
    (nExprRef as SymbolicNode).next = nStrSemi as SymbolicNode;
  }
  let nProgBody = makeSymNode(NodeKind.Call, "seq", nStrLet, 0, 0);
  let nProgLhs = makeSymNode(NodeKind.Ident, "program", 0, 0, 0);

  let nInt = makeSymNode(NodeKind.Ident, "int_lit", 0, 0, 0);
  let nFlt = makeSymNode(NodeKind.Ident, "float_lit", 0, 0, 0);
  let nStrLit = makeSymNode(NodeKind.Ident, "str_lit", 0, 0, 0);
  unsafe {
    (nInt as SymbolicNode).next = nFlt as SymbolicNode;
    (nFlt as SymbolicNode).next = nStrLit as SymbolicNode;
  }
  let nExprBody = makeSymNode(NodeKind.Call, "choice", nInt, 0, 0);
  let nExprLhs = makeSymNode(NodeKind.Ident, "expr", 0, 0, 0);

  let stmtExpr = makeSymNode(NodeKind.Assign, "", nExprLhs, nExprBody, 0);
  let stmtProg = makeSymNode(NodeKind.Assign, "", nProgLhs, nProgBody, stmtExpr);

  let hdrPtr: usize = alloc(sizeof(SymbolicBlockHeader) as usize);
  let blkName: String = "rules";
  let entName: String = "DemoLang";
  unsafe {
    let hdr = hdrPtr as SymbolicBlockHeader;
    hdr.entPtr = entName.data as usize;
    hdr.entLen = entName.len as i32;
    hdr.blkPtr = blkName.data as usize;
    hdr.blkLen = blkName.len as i32;
    hdr.firstExpr = stmtProg;
    hdr.exprCount = 2;
  }

  // Determinism: same seed produces byte-identical output
  let fb1 = new ByteBuffer(128);
  let fb2 = new ByteBuffer(128);
  let len1 = fuzzLanguage(hdrPtr, 1, 42, 4, fb1, 0);
  let len2 = fuzzLanguage(hdrPtr, 1, 42, 4, fb2, 0);
  if (len1 <= 0 || len1 != len2) return 1;
  if (!strEq(fb1.toView(), fb2.toView())) return 2;
  if (!strContains(fb1.toView(), "let v")) return 3;
  if (!strContains(fb1.toView(), " = ")) return 4;
  if (!strContains(fb1.toView(), ";")) return 5;

  // Different seed produces valid output
  let fb3 = new ByteBuffer(128);
  let len3 = fuzzLanguage(hdrPtr, 1, 99999, 4, fb3, 0);
  if (len3 <= 0 || !strContains(fb3.toView(), "let v")) return 6;

  // Missing `rules` block returns -1
  let badHdrPtr: usize = alloc(sizeof(SymbolicBlockHeader) as usize);
  let otherBlk: String = "tokens";
  unsafe {
    let bh = badHdrPtr as SymbolicBlockHeader;
    bh.entPtr = entName.data as usize;
    bh.entLen = entName.len as i32;
    bh.blkPtr = otherBlk.data as usize;
    bh.blkLen = otherBlk.len as i32;
    bh.firstExpr = stmtProg;
    bh.exprCount = 2;
  }
  let fbBad = new ByteBuffer(32);
  if (fuzzLanguage(badHdrPtr, 1, 7, 3, fbBad, 0) != -1) return 7;

  // fuzzMutate inserts " ??? " deterministically
  let mutSrc: String = "abcdef";
  let mutOut = new ByteBuffer(32);
  let mLen = fuzzMutate(mutSrc.data as usize, mutSrc.len as i32, 2, mutOut);
  if (mLen != 11) return 8;
  if (!strEq(mutOut.toView(), "ab ??? cdef")) return 9;
  let mutEmpty = new ByteBuffer(16);
  if (fuzzMutate(0, 0, 1, mutEmpty) != 0) return 10;

  return 0;
}

export function main(): i32 {
  arenaInit(64);
  let r1 = test_closed_loop_quickfixes();
  if (r1 != 0) return 100 + r1;
  let r2 = test_typesys_and_transform_mixins();
  if (r2 != 0) return 200 + r2;
  let r3 = test_writeback_and_tabular_schema();
  if (r3 != 0) return 300 + r3;
  let r4 = test_i18n_and_hook_extractors();
  if (r4 != 0) return 400 + r4;
  let r5 = test_grammar_fuzzer();
  if (r5 != 0) return 500 + r5;
  return 0;
}
