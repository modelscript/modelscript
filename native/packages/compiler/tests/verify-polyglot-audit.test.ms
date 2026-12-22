// SPDX-License-Identifier: AGPL-3.0-or-later
// Worker 5D Comprehensive Test Suite:
//   - Cross-language assume/guarantee contract refinement, composition & circularity
//   - Trace-region witness validation (discrete & continuous intervals, jumps, dwell, gaps)
//   - C-ABI struct layout, alignment, padding, nullability & calling-convention witnesses
//   - Polyglot binding suite (ModelScript <-> C23 / Modelica / SysML v2 / HDL)
//   - Unified semantic audit report counts & digest
//   - Ontology subclass closure, cycle, disjointness, domain/range, SI unit dim & SHACL cardinality
//   - DI graph Tarjan cycle, scope inversion & missing/duplicate binding verification
//   - HDL combinational loop, CDC 2-FF synchronizer, latch inference & bit-width truncation
import { String } from "@modelscript/std/text/string";
import {
  DI_ERR_CYCLE,
  DI_ERR_DUPLICATE_BINDING,
  DI_ERR_MISSING_BINDING,
  DI_ERR_SCOPE_INVERSION,
  DI_SCOPE_REQUEST,
  DI_SCOPE_SCOPED,
  DI_SCOPE_SINGLETON,
  DI_SCOPE_TRANSIENT,
  DI_WARN_SINGLETON_TRANSIENT,
  DiGraphVerifier,
} from "../src/passes/verify-di";
import {
  HDL_ERR_CDC_UNSYNC,
  HDL_ERR_COMB_LOOP,
  HDL_ERR_INVALID_WIDTH,
  HDL_ERR_WIDTH_TRUNC,
  HDL_SIG_INPUT,
  HDL_SIG_OUTPUT,
  HDL_SIG_REG,
  HDL_SIG_WIRE,
  HDL_WARN_LATCH_INFERRED,
  HdlVerifier,
} from "../src/passes/verify-hdl";
import {
  ONTO_ERR_DISJOINT_VIOLATION,
  ONTO_ERR_DOMAIN_VIOLATION,
  ONTO_ERR_MAX_CARD_VIOLATION,
  ONTO_ERR_MIN_CARD_VIOLATION,
  ONTO_ERR_RANGE_VIOLATION,
  ONTO_ERR_SUBCLASS_CYCLE,
  ONTO_ERR_UNIT_DIM_MISMATCH,
  OntologyChecker,
} from "../src/passes/verify-ontology";
import {
  checkContractRefinement,
  CHK_ERR_ASSUME_STRONGER,
  CHK_ERR_CIRCULAR_AG,
  CHK_ERR_COMPOSE_DISCHARGE,
  CHK_ERR_GUARANTEE_WEAKER,
  CHK_ERR_PORT_DIM,
  CHK_ERR_PORT_NULLABILITY,
  CHK_ERR_REL_PRED_VIOLATION,
  CHK_WARN_INDEX_BASE,
  composeSequentialContracts,
  ContractSystem,
} from "../src/verify/audit/contracts-checker";
import {
  AG_LANG_C23,
  AG_LANG_HDL,
  AG_LANG_MODELICA,
  AG_LANG_MODELSCRIPT,
  AG_LANG_SYSMLV2,
  AG_PORT_IN,
  AG_PORT_OUT,
  AG_PRED_REL_DIFF_LE,
  AG_TY_F64,
  AG_TY_PTR,
  AgContract,
  dimTagDimensionless,
  dimTagDiv,
  dimTagMul,
  dimTagNone,
  dimTagSi,
} from "../src/verify/audit/contracts-core";
import {
  TR_ERR_DWELL_TIME,
  TR_ERR_GAP_UNCOVERED,
  TR_ERR_JUMP_TOO_LARGE,
  TR_ERR_MODE_TRANSITION,
  TR_ERR_OUT_OF_REGION,
  TR_ERR_TIME_NON_MONO,
  RegionEnvelope,
  TraceRegionVerifier,
  TraceWitness,
} from "../src/verify/audit/contracts-traces-regions";
import {
  ABI_CC_SYSV64,
  ABI_CC_WIN64,
  ABI_CHAR,
  ABI_ERR_ARITY,
  ABI_ERR_CALLCONV,
  ABI_ERR_FIELD_OFFSET,
  ABI_ERR_INDIRECTION,
  ABI_ERR_NULLABILITY,
  ABI_ERR_PADDING_MISMATCH,
  ABI_ERR_STRUCT_ALIGN,
  ABI_ERR_STRUCT_SIZE,
  ABI_F64,
  ABI_I32,
  ABI_NULL_NONNULL,
  ABI_NULL_NULLABLE,
  ABI_PTR,
  ABI_U8,
  ABI_VOID,
  ABI_WARN_CHAR_NUL,
  ABI_WARN_TAIL_PAD,
  AbiFnSpec,
  AbiStructSpec,
  verifyAbiCallWitness,
  verifyAbiStructWitness,
} from "../src/verify/audit/contracts-witness-abi";
import {
  PolyglotContractSuite,
  verifyPolyglotBinding,
} from "../src/verify/audit/polyglot-contracts";
import {
  AUDIT_CAT_ABI,
  AUDIT_CAT_CONTRACT,
  AUDIT_CAT_DI,
  AUDIT_CAT_HDL,
  AUDIT_CAT_ONTOLOGY,
  AUDIT_CAT_TRACE,
  SemanticAuditReport,
} from "../src/verify/audit/semantic-audit";

function lit(ptr: usize, n: i32): String {
  return String.new(ptr, n as isize);
}

// ─── 1. Assume/Guarantee Contract Core & Refinement ──────────────────────────

export function test_contracts_refinement_valid(): i32 {
  let dVolt = dimTagSi(2, 1, -3, -1, 0, 0, 0);
  let dAmp = dimTagSi(0, 0, 0, 1, 0, 0, 0);
  let dWatt = dimTagMul(dVolt, dAmp);
  if (!dimTagDiv(dWatt, dAmp).equals(dVolt)) return 1;

  // Spec: in v in [0, 10] V, out p in [0, 100] W, and rel p - v <= 95
  let spec = new AgContract(1, lit("spec" as usize, 4), AG_LANG_MODELSCRIPT);
  let sv = spec.addPort(lit("v" as usize, 1), AG_PORT_IN, AG_TY_F64, dVolt, false, -1);
  let sp = spec.addPort(lit("p" as usize, 1), AG_PORT_OUT, AG_TY_F64, dWatt, false, -1);
  spec.addAssumeRange(sv, 0.0, 10.0);
  spec.addGuaranteeRange(sp, 0.0, 100.0);
  spec.addGuaranteeRelDiff(sp, sv, AG_PRED_REL_DIFF_LE, 95.0);

  // Impl: weaker assume [-5, 15] V (contravariant OK), stronger guarantee [10, 90] W (covariant OK), rel p - v <= 80
  let impl = new AgContract(2, lit("impl" as usize, 4), AG_LANG_C23);
  let iv = impl.addPort(lit("v" as usize, 1), AG_PORT_IN, AG_TY_F64, dVolt, true, -1);
  let ip = impl.addPort(lit("p" as usize, 1), AG_PORT_OUT, AG_TY_F64, dWatt, false, -1);
  impl.addAssumeRange(iv, -5.0, 15.0);
  impl.addGuaranteeRange(ip, 10.0, 90.0);
  impl.addGuaranteeRelDiff(ip, iv, AG_PRED_REL_DIFF_LE, 80.0);

  let rep = checkContractRefinement(impl, spec, 1.0e-9);
  if (!rep.verified) return 2;
  if (rep.errCount != 0) return 3;
  if (impl.computeDigest() == (0 as u64)) return 4;
  return 0;
}

export function test_contracts_refinement_violations(): i32 {
  let dMeter = dimTagSi(1, 0, 0, 0, 0, 0, 0);
  let dSec = dimTagSi(0, 0, 1, 0, 0, 0, 0);

  let spec = new AgContract(10, lit("spec" as usize, 4), AG_LANG_MODELSCRIPT);
  let sIn = spec.addPort(lit("x" as usize, 1), AG_PORT_IN, AG_TY_F64, dMeter, true, -1);
  let sOut = spec.addPort(lit("y" as usize, 1), AG_PORT_OUT, AG_TY_F64, dMeter, false, -1);
  spec.addAssumeRange(sIn, 0.0, 10.0);
  spec.addGuaranteeRange(sOut, 0.0, 5.0);
  spec.addGuaranteeRelDiff(sOut, sIn, AG_PRED_REL_DIFF_LE, 2.0);
  spec.setIndexBase(0);

  // Impl violates: tighter assume [2, 8], weaker guarantee [0, 8], wrong dim on y, non-null input, missing rel diff, index base 1
  let impl = new AgContract(11, lit("impl" as usize, 4), AG_LANG_MODELICA);
  let iIn = impl.addPort(lit("x" as usize, 1), AG_PORT_IN, AG_TY_F64, dMeter, false, -1);
  let iOut = impl.addPort(lit("y" as usize, 1), AG_PORT_OUT, AG_TY_F64, dSec, true, -1);
  impl.addAssumeRange(iIn, 2.0, 8.0);
  impl.addGuaranteeRange(iOut, 0.0, 8.0);
  impl.setIndexBase(1);

  let rep = checkContractRefinement(impl, spec, 1.0e-9);
  if (rep.verified) return 1;
  if (!rep.hasCode(CHK_ERR_ASSUME_STRONGER)) return 2;
  if (!rep.hasCode(CHK_ERR_GUARANTEE_WEAKER)) return 3;
  if (!rep.hasCode(CHK_ERR_PORT_DIM)) return 4;
  if (!rep.hasCode(CHK_ERR_PORT_NULLABILITY)) return 5;
  if (!rep.hasCode(CHK_ERR_REL_PRED_VIOLATION)) return 6;
  if (!rep.hasCode(CHK_WARN_INDEX_BASE)) return 7;
  return 0;
}

export function test_contracts_composition_and_circularity(): i32 {
  let d = dimTagDimensionless();

  // Valid pipeline: A (in [0,10] -> out [0,5]) -> B (in [-1,6] -> out [1,3])
  let a = new AgContract(1, lit("A" as usize, 1), AG_LANG_MODELSCRIPT);
  let aIn = a.addPort(lit("u" as usize, 1), AG_PORT_IN, AG_TY_F64, d, false, -1);
  let aOut = a.addPort(lit("m" as usize, 1), AG_PORT_OUT, AG_TY_F64, d, false, -1);
  a.addAssumeRange(aIn, 0.0, 10.0);
  a.addGuaranteeRange(aOut, 0.0, 5.0);

  let b = new AgContract(2, lit("B" as usize, 1), AG_LANG_C23);
  let bIn = b.addPort(lit("m" as usize, 1), AG_PORT_IN, AG_TY_F64, d, false, -1);
  let bOut = b.addPort(lit("y" as usize, 1), AG_PORT_OUT, AG_TY_F64, d, false, -1);
  b.addAssumeRange(bIn, -1.0, 6.0);
  b.addGuaranteeRange(bOut, 1.0, 3.0);

  let sysOk = new ContractSystem();
  let ca = sysOk.addComponent(a);
  let cb = sysOk.addComponent(b);
  sysOk.connect(ca, aOut, cb, bIn);
  let rOk = sysOk.composeAndVerify(1.0e-9);
  if (!rOk.verified) return 1;

  let seq = composeSequentialContracts(99, lit("AB" as usize, 2), a, b);
  if (seq.portCount != 2) return 2;

  // Invalid discharge + cycle: C -> D -> C (non-delayed)
  let c = new AgContract(3, lit("C" as usize, 1), AG_LANG_MODELSCRIPT);
  let cIn = c.addPort(lit("ci" as usize, 2), AG_PORT_IN, AG_TY_F64, d, false, -1);
  let cOut = c.addPort(lit("co" as usize, 2), AG_PORT_OUT, AG_TY_F64, d, false, -1);
  c.addAssumeRange(cIn, 0.0, 2.0);
  c.addGuaranteeRange(cOut, 0.0, 10.0); // exceeds D's assume [0, 5]

  let e = new AgContract(4, lit("D" as usize, 1), AG_LANG_HDL);
  let eIn = e.addPort(lit("di" as usize, 2), AG_PORT_IN, AG_TY_F64, d, false, -1);
  let eOut = e.addPort(lit("do" as usize, 2), AG_PORT_OUT, AG_TY_F64, d, false, -1);
  e.addAssumeRange(eIn, 0.0, 5.0);
  e.addGuaranteeRange(eOut, 0.0, 1.0);

  let sysBad = new ContractSystem();
  let cc = sysBad.addComponent(c);
  let ce = sysBad.addComponent(e);
  sysBad.connect(cc, cOut, ce, eIn);
  sysBad.connect(ce, eOut, cc, cIn);
  let rBad = sysBad.composeAndVerify(1.0e-9);
  if (rBad.verified) return 3;
  if (!rBad.hasCode(CHK_ERR_CIRCULAR_AG)) return 4;
  if (!rBad.hasCode(CHK_ERR_COMPOSE_DISCHARGE)) return 5;

  // Delayed feedback breaks circularity
  let sysDelayed = new ContractSystem();
  let cc2 = sysDelayed.addComponent(c);
  let ce2 = sysDelayed.addComponent(e);
  sysDelayed.connect(ce2, eOut, cc2, cIn);
  sysDelayed.connectDelayed(cc2, cOut, ce2, eIn);
  if (sysDelayed.hasCircularDependency()) return 6;
  return 0;
}

// ─── 2. Trace-Region Witness Validation ──────────────────────────────────────

export function test_trace_region_valid_and_violations(): i32 {
  let ver = new TraceRegionVerifier();
  ver.setHorizon(0.0, 2.0, 0.05);

  let r0 = new RegionEnvelope(1, 0, false, 0.0, 1.0, 2);
  r0.setVarBox(0, 0.0, 10.0);
  r0.setVarMaxSlope(0, 5.0);
  r0.setMinDwell(0.5);

  let r1 = new RegionEnvelope(2, 1, false, 1.0, 2.0, 2);
  r1.setVarBox(0, 0.0, 20.0);
  r1.setVarMaxSlope(0, 10.0);

  ver.addRegion(r0);
  ver.addRegion(r1);
  ver.addAllowedTransition(0, 1);

  // Valid continuous witness covering [0.0, 2.0]
  let wOk = new TraceWitness(2, 8);
  let s0 = wOk.addSegment(0.0, 0.5, 0, 1);
  wOk.setVarBox(s0, 0, 1.0, 2.0);
  let s1 = wOk.addSegment(0.5, 1.0, 0, 1);
  wOk.setVarBox(s1, 0, 2.0, 3.0);
  let s2 = wOk.addSegment(1.0, 2.0, 1, 2);
  wOk.setVarBox(s2, 0, 3.0, 12.0);
  let repOk = ver.verifyWitness(wOk, 1.0e-9);
  if (!repOk.verified) return 1;

  // Violating witness: out-of-region value, jump too large, dwell too short, non-mono time, bad transition, gap
  let wBad = new TraceWitness(2, 8);
  let b0 = wBad.addSegment(0.0, 0.1, 0, 1);
  wBad.setVarBox(b0, 0, 1.0, 1.0);
  let b1 = wBad.addSegment(0.2, 0.3, 0, 1);
  wBad.setVarBox(b1, 0, 12.0, 15.0); // out of [0, 10] AND jump > 5 * 0.1
  let b2 = wBad.addSegment(0.15, 0.35, 1, 2); // non-mono (0.15 < 0.2) AND dwell 0.15 < 0.5
  wBad.setVarBox(b2, 0, 5.0, 5.0);
  let b3 = wBad.addSegment(1.2, 1.3, 0, 2); // disallowed transition 1 -> 0 AND gap > 0.05
  wBad.setVarBox(b3, 0, 5.0, 5.0);

  let repBad = ver.verifyWitness(wBad, 1.0e-9);
  if (repBad.verified) return 2;
  if (!repBad.hasCode(TR_ERR_OUT_OF_REGION)) return 3;
  if (!repBad.hasCode(TR_ERR_JUMP_TOO_LARGE)) return 4;
  if (!repBad.hasCode(TR_ERR_DWELL_TIME)) return 5;
  if (!repBad.hasCode(TR_ERR_TIME_NON_MONO)) return 6;
  if (!repBad.hasCode(TR_ERR_MODE_TRANSITION)) return 7;
  if (!repBad.hasCode(TR_ERR_GAP_UNCOVERED)) return 8;
  return 0;
}

// ─── 3. C-ABI Struct & Calling-Convention Witness Verification ───────────────

export function test_abi_struct_and_call_witnesses(): i32 {
  // Natural 64-bit struct: { u8 tag; /*3 pad*/ i32 id; f64 val; void* next; } -> size 24, align 8
  let exp = new AbiStructSpec(lit("Packet" as usize, 6), 8, false);
  exp.addField(lit("tag" as usize, 3), ABI_U8, ABI_NULL_NONNULL);
  exp.addField(lit("id" as usize, 2), ABI_I32, ABI_NULL_NONNULL);
  exp.addField(lit("val" as usize, 3), ABI_F64, ABI_NULL_NONNULL);
  exp.addField(lit("next" as usize, 4), ABI_PTR, ABI_NULL_NONNULL);
  exp.computeNaturalLayout();
  if (exp.totalSize != 24 || exp.structAlign != 8 || exp.internalPadBytes != 3) return 1;

  // Matching actual
  let actOk = new AbiStructSpec(lit("Packet" as usize, 6), 8, false);
  actOk.addField(lit("tag" as usize, 3), ABI_U8, ABI_NULL_NONNULL);
  actOk.addField(lit("id" as usize, 2), ABI_I32, ABI_NULL_NONNULL);
  actOk.addField(lit("val" as usize, 3), ABI_F64, ABI_NULL_NONNULL);
  actOk.addField(lit("next" as usize, 4), ABI_PTR, ABI_NULL_NONNULL);
  actOk.computeNaturalLayout();
  let sOk = verifyAbiStructWitness(exp, actOk);
  if (!sOk.verified) return 2;

  // Mismatched packed layout + nullable pointer
  let actBad = new AbiStructSpec(lit("Packet" as usize, 6), 8, true);
  actBad.addField(lit("tag" as usize, 3), ABI_U8, ABI_NULL_NONNULL);
  actBad.addField(lit("id" as usize, 2), ABI_I32, ABI_NULL_NONNULL);
  actBad.addField(lit("val" as usize, 3), ABI_F64, ABI_NULL_NONNULL);
  actBad.addField(lit("next" as usize, 4), ABI_PTR, ABI_NULL_NULLABLE);
  actBad.computeNaturalLayout();
  let sBad = verifyAbiStructWitness(exp, actBad);
  if (sBad.verified) return 3;
  if (!sBad.hasCode(ABI_ERR_FIELD_OFFSET)) return 4;
  if (!sBad.hasCode(ABI_ERR_STRUCT_SIZE)) return 5;
  if (!sBad.hasCode(ABI_ERR_STRUCT_ALIGN)) return 6;
  if (!sBad.hasCode(ABI_ERR_PADDING_MISMATCH)) return 7;
  if (!sBad.hasCode(ABI_ERR_NULLABILITY)) return 8;

  // Tail padding warning test: { i32 a; u8 b; } -> 8 bytes with 3 bytes tail pad
  let tail1 = new AbiStructSpec(lit("Tail" as usize, 4), 8, false);
  tail1.addField(lit("a" as usize, 1), ABI_I32, ABI_NULL_NONNULL);
  tail1.addField(lit("b" as usize, 1), ABI_U8, ABI_NULL_NONNULL);
  tail1.computeNaturalLayout();
  let tail2 = new AbiStructSpec(lit("Tail" as usize, 4), 8, false);
  tail2.addField(lit("a" as usize, 1), ABI_I32, ABI_NULL_NONNULL);
  tail2.addField(lit("b" as usize, 1), ABI_U8, ABI_NULL_NONNULL);
  tail2.computeNaturalLayout();
  let sTail = verifyAbiStructWitness(tail1, tail2);
  if (!sTail.verified || !sTail.hasCode(ABI_WARN_TAIL_PAD)) return 9;

  // Calling-convention witnesses
  let callerOk = new AbiFnSpec(lit("step" as usize, 4), ABI_CC_SYSV64, ABI_I32, ABI_NULL_NONNULL);
  callerOk.addParam(ABI_F64, false, true, 0, ABI_NULL_NONNULL, false);
  callerOk.addParam(ABI_PTR, true, false, 0, ABI_NULL_NONNULL, false);

  let calleeOk = new AbiFnSpec(lit("step" as usize, 4), ABI_CC_SYSV64, ABI_I32, ABI_NULL_NONNULL);
  calleeOk.addParam(ABI_F64, false, true, 0, ABI_NULL_NONNULL, false);
  calleeOk.addParam(ABI_PTR, true, false, 0, ABI_NULL_NONNULL, false);

  if (!verifyAbiCallWitness(callerOk, calleeOk).verified) return 10;

  let callerBad = new AbiFnSpec(lit("step" as usize, 4), ABI_CC_WIN64, ABI_I32, ABI_NULL_NONNULL);
  callerBad.addParam(ABI_F64, true, false, 0, ABI_NULL_NULLABLE, false);
  callerBad.addParam(ABI_CHAR, true, false, 0, ABI_NULL_NONNULL, false);
  let cBad = verifyAbiCallWitness(callerBad, calleeOk);
  if (cBad.verified) return 11;
  if (!cBad.hasCode(ABI_ERR_CALLCONV)) return 12;
  if (!cBad.hasCode(ABI_ERR_INDIRECTION)) return 13;
  if (!cBad.hasCode(ABI_ERR_NULLABILITY)) return 14;
  if (!cBad.hasCode(ABI_WARN_CHAR_NUL)) return 15;

  let calleeArity = new AbiFnSpec(lit("step" as usize, 4), ABI_CC_SYSV64, ABI_VOID, ABI_NULL_NONNULL);
  if (!verifyAbiCallWitness(callerOk, calleeArity).hasCode(ABI_ERR_ARITY)) return 16;

  return 0;
}

// ─── 4. Polyglot Contracts Suite & Unified Semantic Audit ────────────────────

export function test_polyglot_suite_and_semantic_audit(): i32 {
  let d = dimTagSi(1, 0, -1, 0, 0, 0, 0);
  let implC = new AgContract(1, lit("ms_ctrl" as usize, 7), AG_LANG_MODELSCRIPT);
  let ip = implC.addPort(lit("v" as usize, 1), AG_PORT_OUT, AG_TY_F64, d, false, -1);
  implC.addGuaranteeRange(ip, 0.0, 5.0);

  let specC = new AgContract(2, lit("c23_plant" as usize, 9), AG_LANG_C23);
  let sp = specC.addPort(lit("v" as usize, 1), AG_PORT_OUT, AG_TY_F64, d, false, -1);
  specC.addGuaranteeRange(sp, 0.0, 10.0);

  let suite = new PolyglotContractSuite(lit("empty" as usize, 5));
  let bC = suite.bindModelScriptToC23(implC, specC);
  let st = new AbiStructSpec(lit("State" as usize, 5), 8, false);
  st.addField(lit("v" as usize, 1), ABI_F64, ABI_NULL_NONNULL);
  st.computeNaturalLayout();
  bC.attachStructWitness(st, st);

  let fnS = new AbiFnSpec(lit("tick" as usize, 4), ABI_CC_SYSV64, ABI_VOID, ABI_NULL_NONNULL);
  bC.attachCallWitness(fnS, fnS);

  let tv = new TraceRegionVerifier();
  let env = new RegionEnvelope(1, 0, true, 0.0, 1.0, 1);
  env.setVarBox(0, 0.0, 5.0);
  tv.addRegion(env);
  let tw = new TraceWitness(1, 4);
  let k0 = tw.addSample(0.0, 0, 1);
  tw.setVarVal(k0, 0, 2.5);
  bC.attachTraceWitness(tv, tw);

  let _bMo = suite.bindModelScriptToModelica(implC, specC);
  let _bSy = suite.bindModelScriptToSysmlV2(implC, specC);
  let _bHd = suite.bindModelScriptToHdl(implC, specC);

  let polySum = suite.verifyAll();
  if (!polySum.verified) return 1;
  if (polySum.bindingCount != 4) return 2;
  if (polySum.contractVerified != 4 || polySum.abiVerified != 2 || polySum.traceVerified != 1) return 3;

  // Check single-binding helper
  let one = verifyPolyglotBinding(bC);
  if (!one.verified) return 4;

  // Unified semantic audit report across all 6 categories
  let audit = new SemanticAuditReport();
  audit.recordPolyglotSummary(polySum);

  let ontoOk = new OntologyChecker();
  let cAct = ontoOk.defineClass(lit("Actuator" as usize, 8));
  let iAct = ontoOk.defineIndividual();
  ontoOk.addTypeAssertion(iAct, cAct);
  audit.recordOntologyReport(ontoOk.verify(), 1);

  let diOk = new DiGraphVerifier(false);
  let svc = diOk.registerBinding(lit("Svc" as usize, 3), DI_SCOPE_SINGLETON);
  let repo = diOk.registerBinding(lit("Repo" as usize, 4), DI_SCOPE_SINGLETON);
  diOk.addDependency(svc, repo);
  audit.recordDiReport(diOk.verify(), 1);

  let hdlOk = new HdlVerifier();
  let w0 = hdlOk.addSignal(lit("a" as usize, 1), HDL_SIG_INPUT, 8, -1);
  let w1 = hdlOk.addSignal(lit("b" as usize, 1), HDL_SIG_OUTPUT, 8, -1);
  hdlOk.addCombAssign(w1, w0, 8);
  audit.recordHdlReport(hdlOk.verify(), 1);

  if (!audit.allPassed() || !audit.isClean()) return 5;
  if (audit.verifiedFor(AUDIT_CAT_CONTRACT) != 4) return 6;
  if (audit.verifiedFor(AUDIT_CAT_ABI) != 2) return 7;
  if (audit.verifiedFor(AUDIT_CAT_TRACE) != 1) return 8;
  if (audit.verifiedFor(AUDIT_CAT_ONTOLOGY) != 1) return 9;
  if (audit.verifiedFor(AUDIT_CAT_DI) != 1) return 10;
  if (audit.verifiedFor(AUDIT_CAT_HDL) != 1) return 11;

  audit.markUnchecked(AUDIT_CAT_HDL, 99, 42);
  if (audit.isClean()) return 12;
  if (audit.uncheckedFor(AUDIT_CAT_HDL) != 1) return 13;
  if (audit.computeDigest() == (0 as u64)) return 14;
  return 0;
}

// ─── 5. Ontology Verification Pass ───────────────────────────────────────────

export function test_ontology_valid_and_violations(): i32 {
  // Valid ontology with transitive subclass, unit-checked mass property, and SHACL cardinality
  let ok = new OntologyChecker();
  let cAsset = ok.defineClass(lit("Asset" as usize, 5));
  let cMotor = ok.defineClass(lit("Motor" as usize, 5));
  let cSensor = ok.defineClass(lit("Sensor" as usize, 6));
  ok.addSubClass(cMotor, cAsset);
  ok.addSubClass(cSensor, cAsset);
  ok.addDisjoint(cMotor, cSensor);
  let pMass = ok.defineQuantityProperty(cAsset, 0, 1, 0, 0, 0, 0, 0); // kg
  let pMonitors = ok.defineProperty(cSensor, cMotor);
  ok.addCardinalityShape(cMotor, pMass, 1, 1);

  let m1 = ok.defineIndividual();
  let s1 = ok.defineIndividual();
  ok.addTypeAssertion(m1, cMotor);
  ok.addTypeAssertion(s1, cSensor);
  ok.addQuantityFact(m1, pMass, 12.5, 0, 1, 0, 0, 0, 0, 0);
  ok.addObjFact(s1, pMonitors, m1);

  if (!ok.verify().verified) return 1;

  // Invalid ontology triggering ALL error categories
  let bad = new OntologyChecker();
  let a = bad.defineClass(lit("A" as usize, 1));
  let b = bad.defineClass(lit("B" as usize, 1));
  let c = bad.defineClass(lit("C" as usize, 1));
  let d = bad.defineClass(lit("D" as usize, 1));
  bad.addSubClass(a, b);
  bad.addSubClass(b, a); // subclass cycle
  bad.addSubClass(c, a);
  bad.addDisjoint(a, d);
  let pForce = bad.defineQuantityProperty(d, 1, 1, -2, 0, 0, 0, 0); // N
  let pLink = bad.defineProperty(d, c);
  bad.addCardinalityShape(c, pForce, 1, 1);

  let ind1 = bad.defineIndividual();
  bad.addTypeAssertion(ind1, c); // transitively A via C -> A
  bad.addTypeAssertion(ind1, d); // disjoint with A!
  // Wrong unit (m instead of N) & two facts -> maxCardinality violation
  bad.addQuantityFact(ind1, pForce, 1.0, 1, 0, 0, 0, 0, 0, 0);
  bad.addQuantityFact(ind1, pForce, 2.0, 1, 1, -2, 0, 0, 0, 0);

  let ind2 = bad.defineIndividual();
  bad.addTypeAssertion(ind2, c); // missing pForce -> minCardinality violation
  bad.addObjFact(ind2, pLink, ind2); // ind2 is not D (domain), though is C (range)
  bad.addObjFact(ind1, pLink, ind2);
  let ind3 = bad.defineIndividual(); // untyped -> violates range C
  bad.addObjFact(ind1, pLink, ind3);

  let rep = bad.verify();
  if (rep.verified) return 2;
  if (!rep.hasCode(ONTO_ERR_SUBCLASS_CYCLE)) return 3;
  if (!rep.hasCode(ONTO_ERR_DISJOINT_VIOLATION)) return 4;
  if (!rep.hasCode(ONTO_ERR_UNIT_DIM_MISMATCH)) return 5;
  if (!rep.hasCode(ONTO_ERR_MIN_CARD_VIOLATION)) return 6;
  if (!rep.hasCode(ONTO_ERR_MAX_CARD_VIOLATION)) return 7;
  if (!rep.hasCode(ONTO_ERR_DOMAIN_VIOLATION)) return 8;
  if (!rep.hasCode(ONTO_ERR_RANGE_VIOLATION)) return 9;
  return 0;
}

// ─── 6. DI Graph Verification Pass ───────────────────────────────────────────

export function test_di_valid_and_violations(): i32 {
  let ok = new DiGraphVerifier(false);
  let cfg = ok.registerBinding(lit("Config" as usize, 6), DI_SCOPE_SINGLETON);
  let db = ok.registerBinding(lit("Db" as usize, 2), DI_SCOPE_SINGLETON);
  let req = ok.registerBinding(lit("Handler" as usize, 7), DI_SCOPE_REQUEST);
  ok.addDependency(db, cfg);
  ok.addDependency(req, db); // Request -> Singleton is valid
  let rOk = ok.verify();
  if (!rOk.verified || rOk.cycleCount != 0) return 1;

  // Violations: duplicate, missing binding, scope inversion (singleton->request, scoped->request), singleton->transient warn, cycle (X->Y->X)
  let bad = new DiGraphVerifier(false);
  let sA = bad.registerBinding(lit("SvcA" as usize, 4), DI_SCOPE_SINGLETON);
  let _sADup = bad.registerBinding(lit("SvcA" as usize, 4), DI_SCOPE_SINGLETON);
  let reqB = bad.registerBinding(lit("ReqB" as usize, 4), DI_SCOPE_REQUEST);
  let scC = bad.registerBinding(lit("ScpC" as usize, 4), DI_SCOPE_SCOPED);
  let trD = bad.registerBinding(lit("TrnD" as usize, 4), DI_SCOPE_TRANSIENT);
  bad.addDependency(sA, reqB); // singleton capturing request -> scope inversion
  bad.addDependency(scC, reqB); // scoped capturing request -> scope inversion
  bad.addDependency(sA, trD);  // singleton capturing transient -> warning
  bad.addDependency(reqB, sA); // cycle with sA -> reqB
  bad.requireByName(reqB, lit("MissingDep" as usize, 10));

  let rBad = bad.verify();
  if (rBad.verified) return 2;
  if (!rBad.hasCode(DI_ERR_DUPLICATE_BINDING)) return 3;
  if (!rBad.hasCode(DI_ERR_MISSING_BINDING)) return 4;
  if (!rBad.hasCode(DI_ERR_SCOPE_INVERSION)) return 5;
  if (!rBad.hasCode(DI_WARN_SINGLETON_TRANSIENT)) return 6;
  if (!rBad.hasCode(DI_ERR_CYCLE)) return 7;
  if (rBad.cycleCount < 1) return 8;
  return 0;
}

// ─── 7. HDL Verification Pass ────────────────────────────────────────────────

export function test_hdl_valid_2ff_cdc_and_violations(): i32 {
  // Valid design with proper 2-FF CDC synchronizer across ca -> cb
  let ok2 = new HdlVerifier();
  let ca = ok2.addClockDomain();
  let cb = ok2.addClockDomain();
  let dIn = ok2.addSignal(lit("in" as usize, 2), HDL_SIG_INPUT, 1, ca);
  let rA = ok2.addSignal(lit("rA" as usize, 2), HDL_SIG_REG, 1, ca);
  let s1 = ok2.addSignal(lit("s1" as usize, 2), HDL_SIG_REG, 1, cb);
  let s2 = ok2.addSignal(lit("s2" as usize, 2), HDL_SIG_REG, 1, cb);
  let out = ok2.addSignal(lit("out" as usize, 3), HDL_SIG_OUTPUT, 1, cb);
  ok2.addSeqAssign(rA, dIn, ca, 1);
  ok2.addSeqAssign(rA, rA, ca, 1); // registered self-feedback OK
  ok2.addSeqAssign(s1, rA, cb, 1);
  ok2.addSeqAssign(s2, s1, cb, 1);
  ok2.addCombAssign(out, s2, 1);
  ok2.addCombBranch(out, true, true);
  if (!ok2.verify().verified) return 1;

  // Invalid design triggering: comb loop, unsynchronized CDC (1-FF only), latch inference, width truncation, invalid width
  let bad = new HdlVerifier();
  let clk1 = bad.addClockDomain();
  let clk2 = bad.addClockDomain();
  let wA = bad.addSignal(lit("wA" as usize, 2), HDL_SIG_WIRE, 8, -1);
  let wB = bad.addSignal(lit("wB" as usize, 2), HDL_SIG_WIRE, 8, -1);
  let reg1 = bad.addSignal(lit("reg1" as usize, 4), HDL_SIG_REG, 16, clk1);
  let reg2 = bad.addSignal(lit("reg2" as usize, 4), HDL_SIG_REG, 8, clk2);
  let badW = bad.addSignal(lit("badW" as usize, 4), HDL_SIG_WIRE, 0, -1);
  bad.addCombAssign(wA, wB, 8);
  bad.addCombAssign(wB, wA, 8);       // combinational loop
  bad.addSeqAssign(reg2, reg1, clk2, 16); // unsync CDC + 16->8 truncation
  bad.addCombBranch(wA, false, true); // latch inferred
  let _unused = badW;

  let rBad = bad.verify();
  if (rBad.verified) return 2;
  if (!rBad.hasCode(HDL_ERR_COMB_LOOP)) return 3;
  if (!rBad.hasCode(HDL_ERR_CDC_UNSYNC)) return 4;
  if (!rBad.hasCode(HDL_WARN_LATCH_INFERRED)) return 5;
  if (!rBad.hasCode(HDL_ERR_WIDTH_TRUNC)) return 6;
  if (!rBad.hasCode(HDL_ERR_INVALID_WIDTH)) return 7;
  return 0;
}
