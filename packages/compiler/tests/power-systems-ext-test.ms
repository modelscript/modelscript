import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import {
  EmtNodeId,
  EmtSolver,
  Esst1aState,
  GenrouState,
  GensalState,
  PllState,
  PowerFlowSolver,
  Pss2aState,
  Reeca1State,
  Regca1State,
  Tgov1State,
  BusType,
  BusId,
  abcToDq0Kernel,
  dq0ToAbcKernel,
  emtAddBergeronLineKernel,
  emtAddCoupledRl3PhKernel,
  emtAddSourceKernel,
  emtAddSwitchKernel,
  emtFactorSystemDirectCsrKernel,
  emtFactorSystemSparseKernel,
  emtSetSwitchStateKernel,
  emtSolverNew,
  emtStepKernel,
  EmtSourceKind,
  esst1aStepKernel,
  genrouInitFromPowerFlow,
  genrouStepKernel,
  gensalStepKernel,
  pfAdjustTapsAndShuntsKernel,
  pllStepKernel,
  powerFlowSolverNew,
  pss2aStepKernel,
  reeca1StepKernel,
  regca1StepKernel,
  rmsMultiMachineStepKernel,
  tgov1StepKernel,
  UlmPoleFilter,
  ulmPoleStepKernel,
} from "../std/domain/power/power-systems";

export function main(): i32 {
  let pool: ptr<ScratchPool> = scratchPoolNew(1024 * 1024);

  // 1. Test EmtSolver with Switch + BergeronLine
  let emt: ptr<EmtSolver> = emtSolverNew(pool, 3, 8, 2, 5.0e-5);
  emtAddSourceKernel(emt, EmtSourceKind.Dc, 0 as EmtNodeId, 100.0, 0.0, 0.0, 1.0);
  let sw = emtAddSwitchKernel(emt, 0 as EmtNodeId, 1 as EmtNodeId, 1.0e-3, 1.0e8, true);
  emtAddBergeronLineKernel(emt, pool, 1 as EmtNodeId, 2 as EmtNodeId, 400.0, 2.0e-4, 2.0);
  if (!emtStepKernel(emt)) return 1;
  emtSetSwitchStateKernel(emt, sw, false);
  if (!emtStepKernel(emt)) return 2;

  if (!emtFactorSystemSparseKernel(emt)) return 3;
  if (!emtStepKernel(emt)) return 4;
  if (!emtFactorSystemDirectCsrKernel(emt, pool)) return 5;
  if (!emtStepKernel(emt)) return 6;
  emtAddCoupledRl3PhKernel(emt, 0 as EmtNodeId, 1 as EmtNodeId, 2 as EmtNodeId, 1 as EmtNodeId, 2 as EmtNodeId, 0 as EmtNodeId, 0.5, 0.01, 0.002);
  let ulm: ptr<UlmPoleFilter> = pool.allocBytes(sizeof(UlmPoleFilter) as i32) as ptr<UlmPoleFilter>;
  ulm.alpha = 0.9; ulm.beta = 0.1; ulm.state = 0.0;
  ulmPoleStepKernel(ulm, 1.0);

  // 2. Test PowerFlowSolver Q-limits
  let pf: ptr<PowerFlowSolver> = powerFlowSolverNew(pool, 2, 1, 100.0);
  pf.setBus(0 as BusId, BusType.Slack, 1.0, 0.0, 0.0, 0.0);
  pf.setBus(1 as BusId, BusType.Pv, 1.0, 0.0, -50.0, 0.0);
  pf.setBusQLimits(1 as BusId, -20.0, 40.0);
  pfAdjustTapsAndShuntsKernel(pf, 0.95, 1.05, 0.05);

  // 3. Test RMS dynamic kernels (GENROU, ESST1A, TGOV1)
  let gen: ptr<GenrouState> = pool.allocBytes(sizeof(GenrouState) as i32) as ptr<GenrouState>;
  gen.hSec = 3.5; gen.dPu = 1.0; gen.xd = 1.8; gen.xq = 1.7;
  gen.xdp = 0.3; gen.xqp = 0.5; gen.xdpp = 0.2; gen.td0p = 5.0; gen.tq0p = 0.5;
  gen.delta = 0.2; gen.omegaPu = 1.0; gen.eqp = 1.05; gen.edp = 0.0;
  let efd0: f64 = genrouInitFromPowerFlow(gen, 1.02, 0.1, 0.8, 0.2);
  genrouStepKernel(gen, 0.01, 376.991, 0.8, efd0, 0.4, 0.6, 1.0, 0.0);

  let pss: ptr<Pss2aState> = pool.allocBytes(sizeof(Pss2aState) as i32) as ptr<Pss2aState>;
  pss.ks1 = 10.0; pss.tw1 = 5.0; pss.t1 = 0.2; pss.t2 = 0.05; pss.vsMax = 0.1; pss.vsMin = -0.1;
  pss2aStepKernel(pss, 0.01, 1.002);

  let reg: ptr<Regca1State> = pool.allocBytes(sizeof(Regca1State) as i32) as ptr<Regca1State>;
  reg.tg = 0.02; reg.iqrmax = 10.0; reg.iqrmin = -10.0; reg.ipCmd = 0.8; reg.iqCmd = 0.1;
  regca1StepKernel(reg, 0.01, 0.85);

  let gsal: ptr<GensalState> = pool.allocBytes(sizeof(GensalState) as i32) as ptr<GensalState>;
  gsal.hSec = 3.0; gsal.dPu = 1.0; gsal.xd = 1.2; gsal.xq = 0.8; gsal.xdp = 0.3; gsal.td0p = 4.0;
  gsal.delta = 0.1; gsal.omegaPu = 1.0; gsal.eqp = 1.0;
  gensalStepKernel(gsal, 0.01, 376.991, 0.7, 1.05, 0.3, 0.5, 1.0, 0.0);

  let reec: ptr<Reeca1State> = pool.allocBytes(sizeof(Reeca1State) as i32) as ptr<Reeca1State>;
  reec.kpq = 0.5; reec.kiq = 5.0; reec.pRef = 0.8; reec.qRef = 0.1;
  reeca1StepKernel(reec, 0.01, 1.0, 0.05);

  let vtMags: ptr<f64> = pool.allocF64(1);
  let vtAngs: ptr<f64> = pool.allocF64(1);
  vtMags[0] = 1.02; vtAngs[0] = 0.1;

  // 4. Test CSMF PLL & abc <-> dq0 transforms
  let pll: ptr<PllState> = pool.allocBytes(sizeof(PllState) as i32) as ptr<PllState>;
  pll.kp = 50.0; pll.ki = 500.0; pll.omegaNom = 376.991; pll.theta = 0.0;
  pllStepKernel(pll, 5.0e-5, 1.0, -0.5, -0.5);
  let dq0: ptr<f64> = pool.allocF64(3);
  let abc: ptr<f64> = pool.allocF64(3);
  abcToDq0Kernel(1.0, -0.5, -0.5, 0.0, dq0);
  dq0ToAbcKernel(dq0[0], dq0[1], dq0[2], 0.0, abc);

  let exc: ptr<Esst1aState> = pool.allocBytes(sizeof(Esst1aState) as i32) as ptr<Esst1aState>;
  exc.ka = 200.0; exc.ta = 0.02; exc.vrMin = -5.0; exc.vrMax = 5.0; exc.vRef = 1.0; exc.efd = 1.1;
  esst1aStepKernel(exc, 0.01, 0.99);

  let gov: ptr<Tgov1State> = pool.allocBytes(sizeof(Tgov1State) as i32) as ptr<Tgov1State>;
  gov.rDroop = 0.05; gov.t1 = 0.5; gov.t2 = 1.0; gov.t3 = 2.0; gov.vMax = 1.2; gov.vMin = 0.0;
  gov.pRef = 0.8; gov.valve = 0.8; gov.pm = 0.8;
  tgov1StepKernel(gov, 0.01, 1.001);
  rmsMultiMachineStepKernel(1, gen, exc, gov, vtMags, vtAngs, 0.01, 376.991);

  return 0;
}
