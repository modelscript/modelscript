// SPDX-License-Identifier: AGPL-3.0-or-later
// Smoke test verifying namespace barrel exports across `@modelscript/std/*`.
import { Error, ErrorKind, hashSlice } from "@modelscript/std/core";
import {
  Arena,
  arenaInit,
  bytesEqual,
  compareBytes,
  cStringLength,
  fillBytes,
  findByte,
  swapBytes,
  zeroBytes,
} from "@modelscript/std/mem";
import { ASCII_SLASH, ByteBuffer, String, isAsciiDigit, isAsciiSpace } from "@modelscript/std/text";
import { Deque, Vector, binarySearchSlice, sort } from "@modelscript/std/coll";
import { Path } from "@modelscript/std/fs";
import { SocketAddress } from "@modelscript/std/net";
import { Mutex, MutexGuard, Once, OnceState } from "@modelscript/std/sync";
import { DAE_KIND_DYNAMIC, daeNew, daeShapeFlatIndex2D, daeShapeNew2D } from "@modelscript/std/dae";
import { DTYPE_F32, LAYOUT_DENSE, tensorScalar, tensorScalarVal } from "@modelscript/std/tensor";
import { EG_DEFAULT_MAX_NODES, egraphHashNode } from "@modelscript/std/graph";
import { LANG_MODELICA, LANG_UNKNOWN, langIsBuiltinSupported } from "@modelscript/std/interop";
import { BfoCategory, bfoIsSubCategory } from "@modelscript/std/knowledge";
import { vocabNew } from "@modelscript/std/ml";
import { cosineAnnealingLr, sigmoidF64 } from "@modelscript/std/nn";
import { SdfOp, bvhNew, gcsNew } from "@modelscript/std/cad";
import { DiagNodeKind, diagNew } from "@modelscript/std/diagram";
import { FmiStepMode, fmiMasterNew } from "@modelscript/std/exchange";
import { ProblemKind, RigorLevel, SolverAlgo, defaultAlgoForProblem, isRigorFormal } from "@modelscript/std/solve";
import { pbClamp } from "@modelscript/std/domain";
import { BusType } from "@modelscript/std/domain/power";
import { GRAVITY_MPS2, fluidsAsciiLower, ppaToKgPerM3 } from "@modelscript/std/domain/fluids";
import { DcMotorPlant, dcMotorEncoderTicks } from "@modelscript/std/domain/robotics";
import { TwinStatus, normalCdfF64 } from "@modelscript/std/domain/twin";
import { HumanitiesModelKind } from "@modelscript/std/domain/humanities";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

export function test_namespace_barrels(): i32 {
  arenaInit(16);

  let o: i32? = 42;
  if (assertEqual(o ?? 0, 42) != 0) return 1;
  let n: i32? = null;
  if (assertEqual(n ?? 7, 7) != 0) return 2;
  let err = Error.new(ErrorKind.NotFound, 44);
  if (assertEqual(err.kind, ErrorKind.NotFound as i32) != 0) return 21;
  if (assertTrue(hashSlice(b"abc") != hashSlice(b"xyz")) != 0) return 22;

  if (assertTrue(isAsciiDigit(53u8)) != 0) return 3;
  if (assertFalse(isAsciiDigit(ASCII_SLASH)) != 0) return 4;
  if (assertTrue(isAsciiSpace(32u8)) != 0) return 5;

  let b = new<Arena> ByteBuffer(16);
  b.writeString("hi" as u8*);
  if (assertTrue(b.toView().equals(String.fromCString("hi" as usize))) != 0) return 6;

  let v = new Vector<i32>(4);
  v.push(3);
  v.push(1);
  v.push(2);
  sort<i32>(v.asSlice());
  if (assertEqual(binarySearchSlice<i32>(v.asSlice(), 2), 1 as isize) != 0) return 7;
  let dq = new Deque<i32>(4);
  dq.pushBack(10);
  dq.pushBack(20);
  let dqSum = 0;
  for (let x in dq) dqSum += x;
  if (assertEqual(dqSum, 30) != 0) return 23;

  let joined = Path.join(String.fromCString("/tmp" as usize), String.fromCString("a.ms" as usize));
  if (assertTrue(Path.extension(joined).equals(String.fromCString("ms" as usize))) != 0) return 8;

  let addr = SocketAddress.loopback(8080);
  if (assertEqual(addr.octet(0), 127) != 0) return 9;
  if (assertEqual(addr.port, 8080) != 0) return 13;

  let m = new Mutex();
  {
    let _g = new MutexGuard(m);
    if (assertTrue(m.isLocked()) != 0) return 10;
  }
  if (assertFalse(m.isLocked()) != 0) return 20;

  let once = new Once();
  if (assertTrue(OnceState.Uninit != OnceState.Done) != 0) return 24;
  if (assertTrue(once.begin()) != 0) return 11;
  if (assertFalse(once.begin()) != 0) return 12;

  let bufA = "abcd" as usize;
  if (assertEqual(cStringLength(bufA), 4 as usize) != 0) return 14;
  if (assertEqual(findByte(bufA, 4, 99u8), 2 as isize) != 0) return 15;
  if (assertTrue(bytesEqual(bufA, bufA, 4)) != 0) return 16;
  if (assertEqual(compareBytes(bufA, 4, bufA, 4), 0) != 0) return 17;
  let tmp1 = Arena.allocate(4);
  let tmp2 = Arena.allocate(4);
  fillBytes(tmp1, 7u8, 4);
  zeroBytes(tmp2, 4);
  swapBytes(tmp1, tmp2, 4);
  unsafe {
    if (assertEqual((tmp2 as u8*)[0], 7u8) != 0) return 18;
    if (assertEqual((tmp1 as u8*)[0], 0u8) != 0) return 19;
  }

  let dm = daeNew(String.fromCString("smoke" as usize), DAE_KIND_DYNAMIC);
  let sh = daeShapeNew2D(dm, 2, 3);
  if (assertEqual(daeShapeFlatIndex2D(dm, sh, 1, 2), 5) != 0) return 25;

  let ts = tensorScalar(3.5);
  if (assertEqual(LAYOUT_DENSE, 0) != 0) return 26;
  if (assertEqual(DTYPE_F32, 0) != 0) return 27;
  if (assertTrue(tensorScalarVal(ts) == 3.5) != 0) return 28;

  if (assertTrue(EG_DEFAULT_MAX_NODES > 0) != 0) return 29;
  if (assertTrue(egraphHashNode(1, 2, 3, 4, 0, 0) != egraphHashNode(2, 2, 3, 4, 0, 0)) != 0) return 30;

  if (assertTrue(langIsBuiltinSupported(LANG_MODELICA)) != 0) return 31;
  if (assertFalse(langIsBuiltinSupported(LANG_UNKNOWN)) != 0) return 32;

  if (assertTrue(bfoIsSubCategory(BfoCategory.MaterialEntity, BfoCategory.Entity)) != 0) return 33;

  let voc = vocabNew(16, 128);
  if (assertTrue((voc as usize) != 0) != 0) return 34;

  if (assertTrue(sigmoidF64(0.0) == 0.5) != 0) return 35;
  if (assertTrue(cosineAnnealingLr(0, 10, 1.0f32, 0.0f32) == 1.0f32) != 0) return 36;

  let bvh = bvhNew(4);
  let gcs = gcsNew(4, 4);
  if (assertTrue((bvh as usize) != 0 && (gcs as usize) != 0) != 0) return 37;
  if (assertTrue(SdfOp.Box != SdfOp.Sphere) != 0) return 38;

  let scene = diagNew(4, 4, 0);
  if (assertTrue((scene as usize) != 0 && DiagNodeKind.Block != DiagNodeKind.Port) != 0) return 39;

  let fm = fmiMasterNew(2);
  if (assertTrue((fm as usize) != 0 && FmiStepMode.Jacobi != FmiStepMode.GaussSeidel) != 0) return 40;

  if (assertTrue(isRigorFormal(RigorLevel.ExactRational)) != 0) return 41;
  if (assertFalse(isRigorFormal(RigorLevel.Heuristic)) != 0) return 42;
  if (assertTrue(defaultAlgoForProblem(ProblemKind.ODE) == SolverAlgo.RK45) != 0) return 43;

  if (assertTrue(pbClamp(2.5, 0.0, 1.0) == 1.0) != 0) return 44;
  if (assertTrue(BusType.Slack != BusType.Pq) != 0) return 45;

  if (assertTrue(GRAVITY_MPS2 > 9.0 && ppaToKgPerM3(1.0) > 100.0) != 0) return 46;
  if (assertEqual(fluidsAsciiLower(65), 97) != 0) return 47;

  let motor = DcMotorPlant.create(1.0f32, 0.01f32, 0.1f32, 0.1f32, 0.01f32, 0.001f32, 12.0f32, 1440);
  if (assertEqual(motor.ticksPerRev, 1440) != 0) return 48;
  if (assertEqual(dcMotorEncoderTicks(0), 0) != 0) return 49;

  if (assertTrue(TwinStatus.Ok != TwinStatus.LuFailed) != 0) return 50;
  if (assertTrue(normalCdfF64(0.0) > 0.49 && normalCdfF64(0.0) < 0.51) != 0) return 51;

  if (assertTrue(HumanitiesModelKind.Cliodynamics != HumanitiesModelKind.HistoricalEpidemic) != 0) return 52;

  return 0;
}
