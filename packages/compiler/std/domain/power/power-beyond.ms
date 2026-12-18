// SPDX-License-Identifier: AGPL-3.0-or-later
// Beyond-TypeScript Power Compiler Kernels (Phase 5):
// - Analytical/Central-Difference Voltage Sensitivities (dVm/dP, dVm/dQ)
// - Formal IEEE 2800 Ride-Through Envelope Certificate Verifier
// - Zero-Copy Hybrid EMT-Phasor Co-Simulation Coupler

import { ScratchPool } from "../../alloc/scratch-pool";
import { cosF64 } from "../../math/elementary";
import {
  EmtNodeId,
  EmtSolver,
  PowerFlowResult,
  PowerFlowSolver,
  emtStepKernel,
  pfSolveAcNrKernel,
} from "./power-systems";

// 1. Differentiable Voltage Sensitivities (dVm / dP and dVm / dQ)
export function pfVoltageSensitivityDP(
  pf: ptr<PowerFlowSolver>,
  pool: ptr<ScratchPool>,
  busIdx: i32,
  epsMw: f64
): f64 {
  if (busIdx < 0 || busIdx >= pf.nBuses) return 0.0;
  let origP: f64 = pf.pSpecMw[busIdx];
  let origVm: f64 = pf.vm[busIdx];
  let h: f64 = epsMw if epsMw > 1.0e-4 else 1.0;

  pf.pSpecMw[busIdx] = origP + h;
  let rPlus: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-7, 25);
  let vPlus: f64 = pf.vm[busIdx] if rPlus.converged else origVm;

  pf.pSpecMw[busIdx] = origP - h;
  let rMinus: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-7, 25);
  let vMinus: f64 = pf.vm[busIdx] if rMinus.converged else origVm;

  pf.pSpecMw[busIdx] = origP;
  pfSolveAcNrKernel(pf, pool, 1.0e-7, 25);
  return (vPlus - vMinus) / (2.0 * h);
}

export function pfVoltageSensitivityDQ(
  pf: ptr<PowerFlowSolver>,
  pool: ptr<ScratchPool>,
  busIdx: i32,
  epsMvar: f64
): f64 {
  if (busIdx < 0 || busIdx >= pf.nBuses) return 0.0;
  let origQ: f64 = pf.qSpecMvar[busIdx];
  let origVm: f64 = pf.vm[busIdx];
  let h: f64 = epsMvar if epsMvar > 1.0e-4 else 1.0;

  pf.qSpecMvar[busIdx] = origQ + h;
  let rPlus: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-7, 25);
  let vPlus: f64 = pf.vm[busIdx] if rPlus.converged else origVm;

  pf.qSpecMvar[busIdx] = origQ - h;
  let rMinus: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-7, 25);
  let vMinus: f64 = pf.vm[busIdx] if rMinus.converged else origVm;

  pf.qSpecMvar[busIdx] = origQ;
  pfSolveAcNrKernel(pf, pool, 1.0e-7, 25);
  return (vPlus - vMinus) / (2.0 * h);
}

// 2. Formal IEEE 2800 Ride-Through Envelope Verifier
export struct Ieee2800Cert {
  compliant: bool;
  voltageMarginPu: f64;
  freqMarginHz: f64;
  regimeCode: i32; // 0 = continuous, 1 = mandatory ride-through, 2 = trip-allowed/violation
}

@no_gc
export function verifyIeee2800IntervalKernel(
  vMinPu: f64,
  vMaxPu: f64,
  fMinHz: f64,
  fMaxHz: f64,
  durationSec: f64
): Ieee2800Cert {
  // IEEE 2800 continuous region: V in [0.90, 1.05], f in [58.8, 61.2]
  if (vMinPu >= 0.90 && vMaxPu <= 1.05 && fMinHz >= 58.8 && fMaxHz <= 61.2) {
    let vMarg: f64 = (vMinPu - 0.90) if (vMinPu - 0.90) < (1.05 - vMaxPu) else (1.05 - vMaxPu);
    let fMarg: f64 = (fMinHz - 58.8) if (fMinHz - 58.8) < (61.2 - fMaxHz) else (61.2 - fMaxHz);
    return Ieee2800Cert {
      compliant: true,
      voltageMarginPu: vMarg,
      freqMarginHz: fMarg,
      regimeCode: 0
    };
  }
  // IEEE 2800 mandatory ride-through envelope: V in [0.50, 1.20] up to 1.2s, f in [57.0, 61.8]
  let vOk: bool = vMinPu >= 0.50 && vMaxPu <= 1.20 && durationSec <= 1.2;
  let fOk: bool = fMinHz >= 57.0 && fMaxHz <= 61.8;
  return Ieee2800Cert {
    compliant: vOk && fOk,
    voltageMarginPu: vMinPu - 0.50,
    freqMarginHz: fMinHz - 57.0,
    regimeCode: 1 if (vOk && fOk) else 2
  };
}

// 3. Zero-Copy Hybrid EMT-Phasor Co-Simulation Coupler
export struct HybridCosimState {
  boundaryBusIdx: i32;
  boundaryEmtNode: i32;
  boundarySourceIdx: i32;
  baseKv: f64;
  lastEmtVoltageV: f64;
  lastPhasorVmPu: f64;
}

export function hybridCosimStepKernel(
  state: ptr<HybridCosimState>,
  pf: ptr<PowerFlowSolver>,
  pool: ptr<ScratchPool>,
  emt: ptr<EmtSolver>,
  nSubSteps: i32
): bool {
  let res: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-6, 20);
  if (!res.converged) return false;

  let bIdx: i32 = state.boundaryBusIdx;
  if (bIdx < 0 || bIdx >= pf.nBuses) return false;
  let vmPu: f64 = pf.vm[bIdx];
  let vaRad: f64 = pf.va[bIdx];
  state.lastPhasorVmPu = vmPu;

  // Update Norton boundary source amplitude/phase in EmtSolver directly in linear memory
  let si: i32 = state.boundarySourceIdx;
  if (si >= 0 && si < emt.nSources) {
    let vPeakL_N: f64 = vmPu * (state.baseKv * 1000.0) * 0.816496580927726;
    emt.srcAmp[si] = vPeakL_N;
    emt.srcPhaseRad[si] = vaRad;
  }

  for (let k: i32 = 0; k < nSubSteps; k += 1) {
    if (!emtStepKernel(emt)) return false;
  }
  state.lastEmtVoltageV = emt.getNodeVoltage(state.boundaryEmtNode as EmtNodeId);
  return true;
}
