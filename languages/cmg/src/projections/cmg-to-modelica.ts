// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cmg — Modelica 3.x Projection for CMG IMEX / GEM / STARS Reservoirs.
 */

import type { CmgDeck } from "../types.js";

function sanitizeId(name: string): string {
  const out = name.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[0-9]/.test(out) ? `c_${out}` : out || "item";
}

export function cmgToModelica(deck: CmgDeck, modelName = "CmgReservoirSimulation"): string {
  const safeModelName = sanitizeId(modelName);
  const lines: string[] = [];

  const isField = deck.units === "FIELD";
  const pUnit = isField ? "psi" : "kPa";
  const rateUnit = isField ? "stb/d" : "m3/d";
  const tempUnitLabel = deck.tempUnit ?? (isField ? "F" : "C");
  const bblPerFt3 = 1.0 / 5.614583;
  const { grid } = deck;

  const totalCells = Math.max(1, grid.ni) * Math.max(1, grid.nj) * Math.max(1, grid.nk);
  const vBulkTotal = Math.max(1e-3, grid.di * grid.dj * grid.dk * totalCells);
  const effPoro = Math.max(1e-4, grid.poro);
  const vPore = isField ? vBulkTotal * effPoro * bblPerFt3 : vBulkTotal * effPoro;
  const ct = isField ? 1.5e-5 : 2.0e-6;
  const boi = 1.2;
  const cDarcy = isField ? 0.00708 : 8.527e-5;
  const kAvg = Math.sqrt(Math.max(1e-4, grid.permI * grid.permJ));
  const ro = 0.28 * Math.sqrt(grid.di * grid.di + grid.dj * grid.dj) * 0.5;
  const rw = isField ? 0.25 : 0.1;
  const defaultWi = (cDarcy * kAvg * grid.dk) / Math.log(Math.max(1.1, ro / rw));
  const isDual = grid.dualPorosity || grid.dualPermeability;

  lines.push(`model ${safeModelName}`);
  lines.push(`  "CMG ${deck.mode} Subsurface Reservoir Simulation (${deck.units})"`);
  lines.push(``);
  lines.push(`  // --- Grid & Fluid Parameters ---`);
  lines.push(`  parameter Integer ni = ${grid.ni};`);
  lines.push(`  parameter Integer nj = ${grid.nj};`);
  lines.push(`  parameter Integer nk = ${grid.nk};`);
  lines.push(`  parameter Real di = ${grid.di.toFixed(2)};`);
  lines.push(`  parameter Real dj = ${grid.dj.toFixed(2)};`);
  lines.push(`  parameter Real dk = ${grid.dk.toFixed(2)};`);
  lines.push(`  parameter Real poro = ${effPoro.toFixed(4)};`);
  lines.push(`  parameter Real permI = ${grid.permI.toFixed(2)} "Permeability I [mD]";`);
  lines.push(`  parameter Real permJ = ${grid.permJ.toFixed(2)} "Permeability J [mD]";`);
  lines.push(`  parameter Real permK = ${grid.permK.toFixed(2)} "Permeability K [mD]";`);
  lines.push(`  parameter Real Bo = ${boi.toFixed(4)};`);
  lines.push(`  parameter Real V_pore = ${vPore.toFixed(2)};`);
  lines.push(`  parameter Real ct = ${ct.toExponential(4)} "Total compressibility [1/${pUnit}]";`);

  if (deck.mode === "STARS") {
    const rockCp = deck.rockHeatCapacity ?? (isField ? 35.0 : 2.35e6);
    const cThermal = isField ? vBulkTotal * rockCp : vBulkTotal * ((1.0 - effPoro) * rockCp + effPoro * 4.184e6);
    lines.push(`  parameter Real C_thermal = ${cThermal.toExponential(4)} "Bulk thermal capacitance";`);
    lines.push(`  parameter Real T_init = ${deck.initialTemp.toFixed(2)} "Initial temperature [${tempUnitLabel}]";`);
  }

  if (deck.mode === "GEM" && deck.components.length > 0) {
    lines.push(`  // EOS: ${deck.eos ?? "PR"}`);
    for (const comp of deck.components) {
      const sc = sanitizeId(comp.name);
      lines.push(`  parameter Real z_${sc} = ${comp.moleFraction.toFixed(6)} "Global mole fraction of ${comp.name}";`);
    }
  }

  if (isDual) {
    const fs = grid.fractureSpacing ?? { dx: 10.0, dy: 10.0, dz: 10.0 };
    const sigma =
      4.0 *
      (1.0 / Math.max(1e-4, fs.dx * fs.dx) + 1.0 / Math.max(1e-4, fs.dy * fs.dy) + 1.0 / Math.max(1e-4, fs.dz * fs.dz));
    lines.push(`  parameter Real sigma_mf = ${sigma.toFixed(6)} "Warren-Root shape factor";`);
  }

  lines.push(``);
  lines.push(`  // --- Dynamic State Variables ---`);
  lines.push(`  Real P_avg(start = ${deck.initialPressure.toFixed(2)}) "Average reservoir pressure [${pUnit}]";`);
  lines.push(`  Real S_w(start = ${deck.initialSwat.toFixed(4)}) "Water saturation";`);
  lines.push(`  Real Np(start = 0.0) "Cumulative oil production";`);
  lines.push(`  Real Wp(start = 0.0) "Cumulative water production";`);
  lines.push(`  Real Gp(start = 0.0) "Cumulative gas production";`);
  lines.push(`  Real Q_oil_total "Total oil rate [${rateUnit}]";`);
  lines.push(`  Real Q_water_total "Total water rate [${rateUnit}]";`);
  lines.push(`  Real Q_gas_total "Total gas rate";`);

  if (deck.mode === "STARS") {
    lines.push(`  Real T_res(start = ${deck.initialTemp.toFixed(2)}) "Reservoir temperature [${tempUnitLabel}]";`);
    lines.push(`  Real Q_thermal_total "Net thermal power";`);
  }

  if (deck.mode === "GEM" && deck.components.length > 0) {
    const initTotalMoles = vPore * (1.0 - deck.initialSwat) * (isField ? 2.5 : 15.0);
    for (const comp of deck.components) {
      const sc = sanitizeId(comp.name);
      lines.push(
        `  Real M_${sc}(start = ${(initTotalMoles * comp.moleFraction).toFixed(2)}) "Component ${comp.name} moles";`,
      );
    }
  }

  if (isDual) {
    lines.push(`  Real P_matrix(start = ${deck.initialPressure.toFixed(2)}) "Matrix pressure [${pUnit}]";`);
    lines.push(`  Real P_fracture(start = ${deck.initialPressure.toFixed(2)}) "Fracture pressure [${pUnit}]";`);
    lines.push(`  Real q_mf "Matrix-fracture transfer rate";`);
  }

  lines.push(``);
  lines.push(`  // --- Wells ---`);
  for (const well of deck.wells.values()) {
    const sw = sanitizeId(well.name);
    const nLayers = Math.max(1, well.k2 - well.k1 + 1);
    lines.push(`  parameter Real WI_${sw} = ${(defaultWi * nLayers).toFixed(4)};`);
    lines.push(`  Real q_oil_${sw}(start = 0.0);`);
    lines.push(`  Real q_water_${sw}(start = 0.0);`);
    lines.push(`  Real q_gas_${sw}(start = 0.0);`);
    lines.push(`  Real bhp_${sw}(start = ${well.targetValue.toFixed(2)});`);
  }

  lines.push(``);
  lines.push(`equation`);

  const oilNames: string[] = [];
  const waterNames: string[] = [];
  const gasNames: string[] = [];
  const pRefName = isDual ? "P_fracture" : "P_avg";

  for (const well of deck.wells.values()) {
    const sw = sanitizeId(well.name);
    oilNames.push(`q_oil_${sw}`);
    waterNames.push(`q_water_${sw}`);
    gasNames.push(`q_gas_${sw}`);

    if (well.type === "PRODUCER") {
      lines.push(`  q_oil_${sw} = WI_${sw} * (${pRefName} - bhp_${sw});`);
      lines.push(`  q_water_${sw} = q_oil_${sw} * max(0.0, S_w - ${deck.initialSwat.toFixed(4)});`);
      lines.push(`  q_gas_${sw} = q_oil_${sw} * ${(isField ? 0.5 : 80.0).toFixed(2)};`);
      lines.push(
        `  bhp_${sw} = ${(well.operateMode === "BHP" ? well.targetValue : isField ? 1500.0 : 10000.0).toFixed(2)};`,
      );
    } else {
      const qInj =
        well.operateMode === "STW" ||
        well.operateMode === "STEAM" ||
        well.operateMode === "STO" ||
        well.operateMode === "STG"
          ? Math.max(0.0, well.targetValue)
          : 0.0;
      lines.push(`  q_oil_${sw} = 0.0;`);
      lines.push(`  q_water_${sw} = ${(-qInj).toFixed(2)};`);
      lines.push(`  q_gas_${sw} = 0.0;`);
      lines.push(
        `  bhp_${sw} = ${(well.operateMode === "BHP" ? well.targetValue : deck.initialPressure * 1.15).toFixed(2)};`,
      );
    }
  }

  lines.push(`  Q_oil_total = ${oilNames.length > 0 ? oilNames.join(" + ") : "0.0"};`);
  lines.push(`  Q_water_total = ${waterNames.length > 0 ? waterNames.join(" + ") : "0.0"};`);
  lines.push(`  Q_gas_total = ${gasNames.length > 0 ? gasNames.join(" + ") : "0.0"};`);
  lines.push(`  der(Np) = Q_oil_total;`);
  lines.push(`  der(Wp) = Q_water_total;`);
  lines.push(`  der(Gp) = Q_gas_total;`);
  lines.push(`  der(S_w) = (Bo / V_pore) * (Q_oil_total - Q_water_total);`);

  if (isDual) {
    const fs = grid.fractureSpacing ?? { dx: 10.0, dy: 10.0, dz: 10.0 };
    const sigma =
      4.0 *
      (1.0 / Math.max(1e-4, fs.dx * fs.dx) + 1.0 / Math.max(1e-4, fs.dy * fs.dy) + 1.0 / Math.max(1e-4, fs.dz * fs.dz));
    const kMatrix = Math.max(1e-3, grid.permI * 0.05);
    const tCoeff = (sigma * cDarcy * kMatrix * vBulkTotal) / 1.5;
    const matrixPoro = grid.matrixPoro ?? effPoro * 0.9;
    const fracPoro = grid.fracturePoro ?? Math.max(0.005, effPoro * 0.1);
    const vpMatrix = vPore * (matrixPoro / Math.max(1e-6, matrixPoro + fracPoro));
    const vpFracture = Math.max(1e-3, vPore - vpMatrix);
    const wm = vpMatrix / Math.max(1e-6, vpMatrix + vpFracture);
    const wf = 1.0 - wm;
    lines.push(`  q_mf = ${tCoeff.toFixed(6)} * (P_matrix - P_fracture);`);
    lines.push(`  der(P_matrix) = -q_mf / (${vpMatrix.toFixed(2)} * ct);`);
    lines.push(`  der(P_fracture) = (q_mf - Bo * Q_oil_total) / (${vpFracture.toFixed(2)} * ct);`);
    lines.push(`  P_avg = ${wm.toFixed(4)} * P_matrix + ${wf.toFixed(4)} * P_fracture;`);
  } else {
    lines.push(`  der(P_avg) = -(Q_oil_total * Bo) / (V_pore * ct);`);
  }

  if (deck.mode === "STARS") {
    lines.push(`  Q_thermal_total = -C_thermal * 1e-4 * (T_res - T_init);`);
    lines.push(`  der(T_res) = Q_thermal_total / C_thermal;`);
  }

  if (deck.mode === "GEM" && deck.components.length > 0) {
    const molarScale = isField ? 1.8 : 8.0;
    for (const comp of deck.components) {
      const sc = sanitizeId(comp.name);
      lines.push(`  der(M_${sc}) = -z_${sc} * ${molarScale.toFixed(2)} * (Q_oil_total + Q_gas_total);`);
    }
  }

  lines.push(`end ${safeModelName};`);
  return lines.join("\n");
}
