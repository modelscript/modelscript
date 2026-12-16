// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cmg — Direct Linear-Memory DAE Arena Lowering for CMG Reservoirs.
 *
 * Compiles CMG IMEX, GEM, and STARS dynamics into DAEBuilder:
 * - Base black-oil material balance: P_avg, S_w, Np, Wp, Gp, well IPRs
 * - STARS thermal energy balance: T_res ODE with steam & reaction heat
 * - GEM compositional molar balances: M_<component> ODEs
 * - Dual-porosity/dual-permeability transfer: P_matrix, P_fracture, q_mf
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { CmgDeck } from "../types.js";

export interface CmgDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

function sanitizeIdentifier(name: string): string {
  const out = name.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[0-9]/.test(out) ? `c_${out}` : out || "item";
}

export function lowerCmgToDae(deck: CmgDeck, options?: CmgDaeOptions): DAEBuilder {
  const modelName = sanitizeIdentifier(options?.modelName ?? (deck.title || "CmgReservoir"));
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const isField = deck.units === "FIELD";
  const bblPerFt3 = 1.0 / 5.614583;
  const { grid } = deck;

  const totalCells = Math.max(1, grid.ni) * Math.max(1, grid.nj) * Math.max(1, grid.nk);
  const vBulkTotal = Math.max(1e-3, grid.di * grid.dj * grid.dk * totalCells);
  const effPoro = Math.max(1e-4, grid.poro);
  const vPore = isField ? vBulkTotal * effPoro * bblPerFt3 : vBulkTotal * effPoro;

  const swc = Math.max(0.05, Math.min(0.85, deck.initialSwat));
  const boi = 1.2;
  const initP = deck.initialPressure;
  const ct = isField ? 1.5e-5 : 2.0e-6;
  const cDarcy = isField ? 0.00708 : 8.527e-5;
  const kAvg = Math.sqrt(Math.max(1e-4, grid.permI * grid.permJ));
  const ro = 0.28 * Math.sqrt(grid.di * grid.di + grid.dj * grid.dj) * 0.5;
  const rw = isField ? 0.25 : 0.1;
  const defaultWi = (cDarcy * kAvg * grid.dk) / Math.log(Math.max(1.1, ro / rw));

  // 1. Core Reservoir State Variables
  const pAvgVar = dae.addVariable("P_avg", VarType.Real, Variability.Continuous, Causality.Local, initP);
  const swVar = dae.addVariable("S_w", VarType.Real, Variability.Continuous, Causality.Local, swc);
  const npVar = dae.addVariable("Np", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  const wpVar = dae.addVariable("Wp", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  const gpVar = dae.addVariable("Gp", VarType.Real, Variability.Continuous, Causality.Local, 0.0);

  const qOilTotVar = dae.addVariable("Q_oil_total", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  const qWaterTotVar = dae.addVariable("Q_water_total", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  const qGasTotVar = dae.addVariable("Q_gas_total", VarType.Real, Variability.Continuous, Causality.Local, 0.0);

  // Reference pressure node for well inflow (fracture pressure in dual-porosity, P_avg otherwise)
  const isDual = grid.dualPorosity || grid.dualPermeability;
  const pMatrixVar = isDual
    ? dae.addVariable("P_matrix", VarType.Real, Variability.Continuous, Causality.Local, initP)
    : -1;
  const pFractureVar = isDual
    ? dae.addVariable("P_fracture", VarType.Real, Variability.Continuous, Causality.Local, initP)
    : -1;
  const qMfVar = isDual ? dae.addVariable("q_mf", VarType.Real, Variability.Continuous, Causality.Local, 0.0) : -1;

  const pWellRefVar = isDual ? pFractureVar : pAvgVar;

  // 2. Well Equations
  let sumOilRateExpr: number | null = null;
  let sumWaterRateExpr: number | null = null;
  let sumGasRateExpr: number | null = null;
  let steamHeatInput = 0.0;

  for (const well of deck.wells.values()) {
    const safeName = sanitizeIdentifier(well.name);
    const qOilW = dae.addVariable(`q_oil_${safeName}`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const qWaterW = dae.addVariable(`q_water_${safeName}`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const qGasW = dae.addVariable(`q_gas_${safeName}`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const bhpW = dae.addVariable(
      `bhp_${safeName}`,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      well.operateMode === "BHP" ? well.targetValue : isField ? 1500.0 : 10000.0,
    );

    const qOilRef = dae.addName(qOilW);
    sumOilRateExpr = sumOilRateExpr === null ? qOilRef : dae.addBinaryExpr(BinOp.Add, sumOilRateExpr, qOilRef);

    const qWaterRef = dae.addName(qWaterW);
    sumWaterRateExpr =
      sumWaterRateExpr === null ? qWaterRef : dae.addBinaryExpr(BinOp.Add, sumWaterRateExpr, qWaterRef);

    const qGasRef = dae.addName(qGasW);
    sumGasRateExpr = sumGasRateExpr === null ? qGasRef : dae.addBinaryExpr(BinOp.Add, sumGasRateExpr, qGasRef);

    const nLayers = Math.max(1, well.k2 - well.k1 + 1);
    const wi = defaultWi * nLayers;

    if (well.type === "PRODUCER") {
      const dPExpr = dae.addBinaryExpr(BinOp.Sub, dae.addName(pWellRefVar), dae.addName(bhpW));
      const iprRhs = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(wi), dPExpr);
      dae.addEquation(EqKind.Simple, dae.addName(qOilW), iprRhs);

      const mobRatio = dae.addCallExpr("max", [
        dae.addRealLiteral(0.0),
        dae.addBinaryExpr(BinOp.Sub, dae.addName(swVar), dae.addRealLiteral(swc)),
      ]);
      dae.addEquation(EqKind.Simple, dae.addName(qWaterW), dae.addBinaryExpr(BinOp.Mul, dae.addName(qOilW), mobRatio));
      const gor = isField ? 0.5 : 80.0;
      dae.addEquation(
        EqKind.Simple,
        dae.addName(qGasW),
        dae.addBinaryExpr(BinOp.Mul, dae.addName(qOilW), dae.addRealLiteral(gor)),
      );

      const bhpTarget = well.operateMode === "BHP" ? well.targetValue : isField ? 1500.0 : 10000.0;
      dae.addEquation(EqKind.Simple, dae.addName(bhpW), dae.addRealLiteral(bhpTarget));
    } else {
      const qInj =
        well.operateMode === "STW" ||
        well.operateMode === "STEAM" ||
        well.operateMode === "STO" ||
        well.operateMode === "STG"
          ? Math.max(0.0, well.targetValue)
          : 0.0;
      dae.addEquation(EqKind.Simple, dae.addName(qOilW), dae.addRealLiteral(0.0));
      dae.addEquation(EqKind.Simple, dae.addName(qWaterW), dae.addRealLiteral(-qInj));
      dae.addEquation(EqKind.Simple, dae.addName(qGasW), dae.addRealLiteral(0.0));
      dae.addEquation(
        EqKind.Simple,
        dae.addName(bhpW),
        dae.addRealLiteral(well.operateMode === "BHP" ? well.targetValue : initP * 1.15),
      );

      if (well.operateMode === "STEAM" || well.steamQuality !== undefined || well.injTemp !== undefined) {
        const qual = Math.max(0.0, Math.min(1.0, well.steamQuality ?? 0.7));
        const injT = well.injTemp ?? deck.initialTemp + 150.0;
        const dT = Math.max(0.0, injT - deck.initialTemp);
        steamHeatInput += qInj * (isField ? 350.0 * dT + qual * 3.5e5 : 4.184e6 * dT + qual * 2.257e9);
      }
    }
  }

  dae.addEquation(EqKind.Simple, dae.addName(qOilTotVar), sumOilRateExpr ?? dae.addRealLiteral(0.0));
  dae.addEquation(EqKind.Simple, dae.addName(qWaterTotVar), sumWaterRateExpr ?? dae.addRealLiteral(0.0));
  dae.addEquation(EqKind.Simple, dae.addName(qGasTotVar), sumGasRateExpr ?? dae.addRealLiteral(0.0));

  // 3. Cumulative Production & Saturation ODEs
  dae.addEquation(EqKind.Simple, dae.addDer(npVar), dae.addName(qOilTotVar));
  dae.addEquation(EqKind.Simple, dae.addDer(wpVar), dae.addName(qWaterTotVar));
  dae.addEquation(EqKind.Simple, dae.addDer(gpVar), dae.addName(qGasTotVar));

  const swScale = boi / Math.max(1e-6, vPore);
  const dSwdtExpr = dae.addBinaryExpr(
    BinOp.Mul,
    dae.addRealLiteral(swScale),
    dae.addBinaryExpr(BinOp.Sub, dae.addName(qOilTotVar), dae.addName(qWaterTotVar)),
  );
  dae.addEquation(EqKind.Simple, dae.addDer(swVar), dSwdtExpr);

  // 4. Pressure ODEs (Single-porosity vs Dual-porosity Matrix-Fracture Transfer)
  if (isDual) {
    const fs = grid.fractureSpacing ?? { dx: 10.0, dy: 10.0, dz: 10.0 };
    const sigma =
      4.0 *
      (1.0 / Math.max(1e-4, fs.dx * fs.dx) + 1.0 / Math.max(1e-4, fs.dy * fs.dy) + 1.0 / Math.max(1e-4, fs.dz * fs.dz));
    const matrixPoro = grid.matrixPoro ?? effPoro * 0.9;
    const fracPoro = grid.fracturePoro ?? Math.max(0.005, effPoro * 0.1);
    const vpMatrix = vPore * (matrixPoro / Math.max(1e-6, matrixPoro + fracPoro));
    const vpFracture = Math.max(1e-3, vPore - vpMatrix);
    const kMatrix = Math.max(1e-3, grid.permI * 0.05);
    const transferCoeff = (sigma * cDarcy * kMatrix * vBulkTotal) / 1.5;

    // q_mf = transferCoeff * (P_matrix - P_fracture)
    dae.addEquation(
      EqKind.Simple,
      dae.addName(qMfVar),
      dae.addBinaryExpr(
        BinOp.Mul,
        dae.addRealLiteral(transferCoeff),
        dae.addBinaryExpr(BinOp.Sub, dae.addName(pMatrixVar), dae.addName(pFractureVar)),
      ),
    );

    // der(P_matrix) = -q_mf / (Vp_matrix * ct)
    dae.addEquation(
      EqKind.Simple,
      dae.addDer(pMatrixVar),
      dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(-1.0 / Math.max(1e-6, vpMatrix * ct)), dae.addName(qMfVar)),
    );

    // der(P_fracture) = (q_mf - Bo * Q_oil_total) / (Vp_fracture * ct)
    const netFracFlux = dae.addBinaryExpr(
      BinOp.Sub,
      dae.addName(qMfVar),
      dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(boi), dae.addName(qOilTotVar)),
    );
    dae.addEquation(
      EqKind.Simple,
      dae.addDer(pFractureVar),
      dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(1.0 / Math.max(1e-6, vpFracture * ct)), netFracFlux),
    );

    // P_avg = w_m * P_matrix + w_f * P_fracture
    const wm = vpMatrix / Math.max(1e-6, vpMatrix + vpFracture);
    const wf = 1.0 - wm;
    dae.addEquation(
      EqKind.Simple,
      dae.addName(pAvgVar),
      dae.addBinaryExpr(
        BinOp.Add,
        dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(wm), dae.addName(pMatrixVar)),
        dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(wf), dae.addName(pFractureVar)),
      ),
    );
  } else {
    const denom = vPore * ct;
    const scale = -boi / Math.max(1e-6, denom);
    const dPdtExpr = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(scale), dae.addName(qOilTotVar));
    dae.addEquation(EqKind.Simple, dae.addDer(pAvgVar), dPdtExpr);
  }

  // 5. STARS Mode: Thermal Energy Balance ODE for T_res
  if (deck.mode === "STARS") {
    const tResVar = dae.addVariable("T_res", VarType.Real, Variability.Continuous, Causality.Local, deck.initialTemp);
    const qThermVar = dae.addVariable(
      "Q_thermal_total",
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      steamHeatInput,
    );

    const rockCp = deck.rockHeatCapacity ?? (isField ? 35.0 : 2.35e6);
    const cThermal = isField ? vBulkTotal * rockCp : vBulkTotal * ((1.0 - effPoro) * rockCp + effPoro * 4.184e6);
    const lossCoeff = cThermal * 1e-4;

    let rxnHeat = 0.0;
    for (const rxn of deck.reactions) {
      const ea = rxn.activationEnergy ?? 50000.0;
      const freq = rxn.frequencyFactor ?? 1.0e5;
      const dh = rxn.enthalpy ?? 2.0e5;
      const tInitK = deck.tempUnit === "K" ? deck.initialTemp : deck.initialTemp + 273.15;
      rxnHeat += Math.min(
        1.0e8,
        freq * Math.exp(-ea / Math.max(1.0, 8.314 * tInitK)) * Math.abs(dh) * vBulkTotal * 1e-3,
      );
    }

    const heatLossExpr = dae.addBinaryExpr(
      BinOp.Mul,
      dae.addRealLiteral(lossCoeff),
      dae.addBinaryExpr(BinOp.Sub, dae.addName(tResVar), dae.addRealLiteral(deck.initialTemp)),
    );
    dae.addEquation(
      EqKind.Simple,
      dae.addName(qThermVar),
      dae.addBinaryExpr(BinOp.Sub, dae.addRealLiteral(steamHeatInput + rxnHeat), heatLossExpr),
    );
    dae.addEquation(
      EqKind.Simple,
      dae.addDer(tResVar),
      dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(1.0 / Math.max(1.0, cThermal)), dae.addName(qThermVar)),
    );
  }

  // 6. GEM Mode: Component Mole Balances
  if (deck.mode === "GEM" && deck.components.length > 0) {
    const initTotalMoles = vPore * (1.0 - swc) * (isField ? 2.5 : 15.0);
    const zSum = deck.components.reduce((acc, c) => acc + Math.max(0.0, c.moleFraction), 0.0);
    const molarScale = isField ? 1.8 : 8.0;

    for (const comp of deck.components) {
      const safeComp = sanitizeIdentifier(comp.name);
      const zFrac = zSum > 0 ? Math.max(0.0, comp.moleFraction) / zSum : 1.0 / deck.components.length;
      const mVar = dae.addVariable(
        `M_${safeComp}`,
        VarType.Real,
        Variability.Continuous,
        Causality.Local,
        initTotalMoles * zFrac,
      );
      const rateSum = dae.addBinaryExpr(BinOp.Add, dae.addName(qOilTotVar), dae.addName(qGasTotVar));
      dae.addEquation(
        EqKind.Simple,
        dae.addDer(mVar),
        dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(-zFrac * molarScale), rateSum),
      );
    }
  }

  return dae;
}
