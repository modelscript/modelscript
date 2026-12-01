// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for NASA ROCETS Liquid Propulsion Engine Decks.
 *
 * Translates propulsion modules (turbopumps, combustion chambers, regenerative
 * cooling jackets, piping manifolds, valves, and rotating shafts) directly into
 * @modelscript/runtime's IDaeBuilder linear memory representation without
 * allocating intermediate AST wrappers.
 */

import { BinOp, Causality, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { ensureBuiltInRocetsLibraryRegistered, lookupRocetsModelSchema } from "../catalog/library-package-adapter.js";
import { resolveCanonicalPortName } from "../catalog/modules.js";
import { lowerRocetsRoutineToDae } from "../script/user-routines.js";
import type { RocetsEngineModel } from "../types.js";

export interface RocetsDaeLoweringResult {
  stateVarIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

/**
 * Resolves parameter defaults for a ROCETS propulsion module from `@modelscript/rocets-std-lib`,
 * merging any user-specified overrides over the cleanroom schema defaults.
 */
export function resolveRocetsSchemaParamDefaults(
  modelType: string,
  overrides: Record<string, number | string | boolean> = {},
): Record<string, number | string | boolean> {
  ensureBuiltInRocetsLibraryRegistered();
  const out: Record<string, number | string | boolean> = {};
  const schema = lookupRocetsModelSchema(modelType);
  if (schema) {
    for (const p of schema.parameters) {
      if (p.defaultValue !== undefined) {
        out[p.key] = p.defaultValue;
      }
    }
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function lowerRocetsToDae(builder: IDaeBuilder, model: RocetsEngineModel): RocetsDaeLoweringResult {
  ensureBuiltInRocetsLibraryRegistered();
  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  let equationCount = 0;

  // Pre-scan connections with canonical port resolution so boundary inputs vs driven locals
  // receive accurate causality and multi-branch junctions sum cleanly.
  const incomingKeys = new Set<string>();
  const groupedConnections = new Map<
    string,
    { toComp: string; toPort: string; fromRefs: Array<{ fromComp: string; fromPort: string }> }
  >();

  for (const conn of model.connections) {
    const fromCompObj = model.components.get(conn.fromComponent);
    const toCompObj = model.components.get(conn.toComponent);
    const fromPort = fromCompObj
      ? resolveCanonicalPortName(fromCompObj.type, conn.fromPort)
      : conn.fromPort.toUpperCase();
    const toPort = toCompObj ? resolveCanonicalPortName(toCompObj.type, conn.toPort) : conn.toPort.toUpperCase();

    const targetKey = `${conn.toComponent.toUpperCase()}_${toPort}`;
    incomingKeys.add(targetKey);
    const group = groupedConnections.get(targetKey);
    if (group) {
      group.fromRefs.push({ fromComp: conn.fromComponent, fromPort });
    } else {
      groupedConnections.set(targetKey, {
        toComp: conn.toComponent,
        toPort,
        fromRefs: [{ fromComp: conn.fromComponent, fromPort }],
      });
    }
  }

  function getOrAddVar(
    name: string,
    variability: Variability = Variability.Continuous,
    startVal: number = 0.0,
    causality: Causality = Causality.Local,
  ): number {
    const key = name.toUpperCase();
    const mapped = variableMap.get(key);
    if (mapped !== undefined) return mapped;

    const existingIdx = builder.lookupVariable(name);
    if (existingIdx !== -1) {
      variableMap.set(key, existingIdx);
      return existingIdx;
    }

    const idx = builder.addVariable(name, VarType.Real, variability, causality, startVal);
    variableMap.set(key, idx);
    return idx;
  }

  function inputCausality(varName: string): Causality {
    return incomingKeys.has(varName.toUpperCase()) ? Causality.Local : Causality.Input;
  }

  // 1. Lower Modules/Components
  for (const [compId, comp] of model.components) {
    const typeUpper = comp.type.toUpperCase();

    switch (typeUpper) {
      case "CHAMBER":
      case "TC":
      case "COMBUSTOR": {
        // Combustion Chamber Dynamics
        // Vc * dPc/dt = (gamma * R * Tc / Vc) * (mdot_in - Pc * At / cstar)
        const vc = typeof comp.parameters["VC"] === "number" ? comp.parameters["VC"] : 0.01;
        const at = typeof comp.parameters["AT"] === "number" ? comp.parameters["AT"] : 0.005;
        const cstar = typeof comp.parameters["CSTAR"] === "number" ? comp.parameters["CSTAR"] : 1780.0;
        const p0 =
          comp.initialStates["PC"] ?? (typeof comp.parameters["PC"] === "number" ? comp.parameters["PC"] : 7.0e6);

        const pcVar = getOrAddVar(`${compId}_Pc`, Variability.Continuous, p0, Causality.Local);
        stateVarIndices.push(pcVar);

        const oxName = `${compId}_IN_OX`;
        const fuelName = `${compId}_IN_FUEL`;
        const mdotOx = getOrAddVar(oxName, Variability.Continuous, 0.0, inputCausality(oxName));
        const mdotFuel = getOrAddVar(fuelName, Variability.Continuous, 0.0, inputCausality(fuelName));
        const mdotGas = getOrAddVar(`${compId}_OUT_GAS`, Variability.Continuous, 0.0, Causality.Local);

        // mdot_gas = Pc * At / cstar
        const atOverCstar = at / cstar;
        const rhsMdotGas = builder.addBinaryExpr(
          BinOp.Mul,
          builder.addName(pcVar),
          builder.addRealLiteral(atOverCstar),
        );
        builder.addEquation(EqKind.Simple, builder.addName(mdotGas), rhsMdotGas);
        equationCount++;

        // der(Pc) = (gamma * R * Tc / Vc) * (mdot_ox + mdot_fuel - mdot_gas)
        const timeConstant = (1.2 * 360.0 * 3000.0) / Math.max(1e-5, vc);
        const mdotIn = builder.addBinaryExpr(BinOp.Add, builder.addName(mdotOx), builder.addName(mdotFuel));
        const deltaMdot = builder.addBinaryExpr(BinOp.Sub, mdotIn, builder.addName(mdotGas));
        const derPc = builder.addDer(pcVar);
        const rhsDerPc = builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(timeConstant), deltaMdot);
        builder.addEquation(EqKind.Simple, derPc, rhsDerPc);
        equationCount++;
        break;
      }

      case "SHAFT": {
        // Rotating Shaft Dynamics: J * der(omega) = Tau_turb - Tau_pump
        const inertia = typeof comp.parameters["INERTIA"] === "number" ? comp.parameters["INERTIA"] : 0.08;
        const rpm0 =
          comp.initialStates["SPEED_RPM"] ??
          (typeof comp.parameters["SPEED_RPM"] === "number" ? comp.parameters["SPEED_RPM"] : 30000.0);
        const omega0 = (rpm0 * 2.0 * Math.PI) / 60.0;

        const omegaVar = getOrAddVar(`${compId}_omega`, Variability.Continuous, omega0, Causality.Local);
        stateVarIndices.push(omegaVar);

        const tauTurbName = `${compId}_TORQUE_TURB`;
        const tauPumpName = `${compId}_TORQUE_PUMP`;
        const tauTurb = getOrAddVar(tauTurbName, Variability.Continuous, 0.0, inputCausality(tauTurbName));
        const tauPump = getOrAddVar(tauPumpName, Variability.Continuous, 0.0, inputCausality(tauPumpName));
        const netTorque = builder.addBinaryExpr(BinOp.Sub, builder.addName(tauTurb), builder.addName(tauPump));

        // der(omega) = netTorque / inertia
        const derOmega = builder.addDer(omegaVar);
        const rhsDerOmega = builder.addBinaryExpr(BinOp.Div, netTorque, builder.addRealLiteral(inertia));
        builder.addEquation(EqKind.Simple, derOmega, rhsDerOmega);
        equationCount++;

        // Also define SPEED_RPM = omega * 60 / (2*PI)
        const rpmVar = getOrAddVar(`${compId}_SPEED_RPM`, Variability.Continuous, rpm0, Causality.Local);
        const radToRpm = 60.0 / (2.0 * Math.PI);
        const rhsRpm = builder.addBinaryExpr(BinOp.Mul, builder.addName(omegaVar), builder.addRealLiteral(radToRpm));
        builder.addEquation(EqKind.Simple, builder.addName(rpmVar), rhsRpm);
        equationCount++;
        break;
      }

      case "PUMP": {
        // Centrifugal/Axial Pump: Head and Power
        // P_out - P_in = DeltaP = rho * g * H
        // Power = mdot * DeltaP / (rho * eta)
        const prise = typeof comp.parameters["DELTA_P"] === "number" ? comp.parameters["DELTA_P"] : 10.0e6;
        const eta = typeof comp.parameters["ETA"] === "number" ? comp.parameters["ETA"] : 0.75;
        const rho = typeof comp.parameters["RHO"] === "number" ? comp.parameters["RHO"] : 1140.0;
        const pIn0 =
          typeof comp.parameters["P_IN"] === "number"
            ? comp.parameters["P_IN"]
            : typeof comp.parameters["IN_P"] === "number"
              ? comp.parameters["IN_P"]
              : 3.0e5;
        const mdot0 = typeof comp.parameters["DESIGN_FLOW"] === "number" ? comp.parameters["DESIGN_FLOW"] : 50.0;

        const inPName = `${compId}_IN_P`;
        const mdotName = `${compId}_MDOT`;
        const inP = getOrAddVar(inPName, Variability.Continuous, pIn0, inputCausality(inPName));
        const outP = getOrAddVar(`${compId}_OUT_P`, Variability.Continuous, pIn0 + prise, Causality.Local);
        const mdot = getOrAddVar(mdotName, Variability.Continuous, mdot0, inputCausality(mdotName));
        const power = getOrAddVar(`${compId}_POWER`, Variability.Continuous, 0.0, Causality.Local);

        // OUT_P = IN_P + DELTA_P
        const rhsOutP = builder.addBinaryExpr(BinOp.Add, builder.addName(inP), builder.addRealLiteral(prise));
        builder.addEquation(EqKind.Simple, builder.addName(outP), rhsOutP);
        equationCount++;

        // POWER = MDOT * DELTA_P / (rho * eta)
        const coeff = prise / Math.max(1e-5, rho * eta);
        const rhsPower = builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(coeff), builder.addName(mdot));
        builder.addEquation(EqKind.Simple, builder.addName(power), rhsPower);
        equationCount++;
        break;
      }

      case "TURBINE": {
        // Gas Turbine: Power = MDOT * Cp * Tin * eta * (1 - (Pout/Pin)^((gamma-1)/gamma))
        const cp = typeof comp.parameters["CP"] === "number" ? comp.parameters["CP"] : 2200.0;
        const tin = typeof comp.parameters["T_IN"] === "number" ? comp.parameters["T_IN"] : 950.0;
        const eta = typeof comp.parameters["ETA"] === "number" ? comp.parameters["ETA"] : 0.72;
        const pr = typeof comp.parameters["PR"] === "number" ? comp.parameters["PR"] : 1.6;
        const mdot0 = typeof comp.parameters["DESIGN_FLOW"] === "number" ? comp.parameters["DESIGN_FLOW"] : 15.0;

        const inPName = `${compId}_IN_P`;
        const mdotName = `${compId}_MDOT`;
        const inP = getOrAddVar(inPName, Variability.Continuous, 1.0e7, inputCausality(inPName));
        const outP = getOrAddVar(`${compId}_OUT_P`, Variability.Continuous, 1.0e7 / pr, Causality.Local);
        const mdot = getOrAddVar(mdotName, Variability.Continuous, mdot0, inputCausality(mdotName));
        const power = getOrAddVar(`${compId}_POWER`, Variability.Continuous, 0.0, Causality.Local);

        // OUT_P = IN_P / PR
        const rhsOutP = builder.addBinaryExpr(BinOp.Div, builder.addName(inP), builder.addRealLiteral(pr));
        builder.addEquation(EqKind.Simple, builder.addName(outP), rhsOutP);
        equationCount++;

        // Specific enthalpy drop dh = cp * tin * eta * (1 - (1/pr)^0.285)
        const tempDropFrac = 1.0 - Math.pow(1.0 / pr, 0.285);
        const dh = cp * tin * eta * tempDropFrac;
        const rhsPower = builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(dh), builder.addName(mdot));
        builder.addEquation(EqKind.Simple, builder.addName(power), rhsPower);
        equationCount++;
        break;
      }

      case "VALVE":
      case "ORIFICE": {
        // Flow Control Valve: mdot = Cv * position * sqrt(rho * (Pin - Pout))
        const cv = typeof comp.parameters["CV"] === "number" ? comp.parameters["CV"] : 0.002;
        const pos = typeof comp.parameters["POSITION"] === "number" ? comp.parameters["POSITION"] : 1.0;
        const effectiveCv = cv * pos;

        const inPName = `${compId}_IN_P`;
        const mdotName = `${compId}_MDOT`;
        const inP = getOrAddVar(inPName, Variability.Continuous, 0.0, inputCausality(inPName));
        const outP = getOrAddVar(`${compId}_OUT_P`, Variability.Continuous, 0.0, Causality.Local);
        const mdot = getOrAddVar(mdotName, Variability.Continuous, 0.0, inputCausality(mdotName));

        // Linearized DP relationship for solver robust convergence:
        // OUT_P = IN_P - R * MDOT
        const rVal = 1.0 / Math.max(1e-9, effectiveCv * 100.0);
        const lossTerm = builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(rVal), builder.addName(mdot));
        const rhsOutP = builder.addBinaryExpr(BinOp.Sub, builder.addName(inP), lossTerm);
        builder.addEquation(EqKind.Simple, builder.addName(outP), rhsOutP);
        equationCount++;
        break;
      }

      case "COOLING_JACKET": {
        // Regenerative Cooling Jacket: M_wall * C_wall * der(Tw) = Q_gas - Q_cool
        const tw0 =
          comp.initialStates["T_WALL"] ??
          (typeof comp.parameters["T_WALL"] === "number" ? comp.parameters["T_WALL"] : 600.0);
        const twVar = getOrAddVar(`${compId}_Tw`, Variability.Continuous, tw0, Causality.Local);
        stateVarIndices.push(twVar);

        const qGasName = `${compId}_Q_GAS`;
        const qCoolName = `${compId}_Q_COOL`;
        const qGas = getOrAddVar(qGasName, Variability.Continuous, 0.0, inputCausality(qGasName));
        const qCool = getOrAddVar(qCoolName, Variability.Continuous, 0.0, inputCausality(qCoolName));
        const netQ = builder.addBinaryExpr(BinOp.Sub, builder.addName(qGas), builder.addName(qCool));

        // der(Tw) = (Q_gas - Q_cool) / (M_wall * C_wall)
        const heatCap = 50.0 * 500.0; // 25,000 J/K
        const derTw = builder.addDer(twVar);
        const rhsDerTw = builder.addBinaryExpr(BinOp.Div, netQ, builder.addRealLiteral(heatCap));
        builder.addEquation(EqKind.Simple, derTw, rhsDerTw);
        equationCount++;
        break;
      }

      case "LINE":
      case "PIPE": {
        const inPName = `${compId}_IN_P`;
        const inP = getOrAddVar(inPName, Variability.Continuous, 0.0, inputCausality(inPName));
        const outP = getOrAddVar(`${compId}_OUT_P`, Variability.Continuous, 0.0, Causality.Local);
        builder.addEquation(EqKind.Simple, builder.addName(outP), builder.addName(inP));
        equationCount++;
        break;
      }

      default: {
        // User custom module with Fortran code if present
        if (comp.userCode) {
          const res = lowerRocetsRoutineToDae(builder, comp.userCode, compId);
          stateVarIndices.push(...res.stateVarIndices);
          equationCount += res.equationCount;
        } else if (comp.ports["IN"] && comp.ports["OUT"]) {
          const inName = `${compId}_IN`;
          const inVar = getOrAddVar(inName, Variability.Continuous, 0.0, inputCausality(inName));
          const outVar = getOrAddVar(`${compId}_OUT`, Variability.Continuous, 0.0, Causality.Local);
          builder.addEquation(EqKind.Simple, builder.addName(outVar), builder.addName(inVar));
          equationCount++;
        }
        break;
      }
    }
  }

  // 2. Lower Connections (to.port = from.port, summing multiple inlets into the same manifold port)
  for (const { toComp, toPort, fromRefs } of groupedConnections.values()) {
    const toVarName = `${toComp}_${toPort}`;
    const toVarIdx = getOrAddVar(toVarName, Variability.Continuous, 0.0, Causality.Local);

    const [firstRef, ...restRefs] = fromRefs;
    if (!firstRef) continue;
    const firstVarName = `${firstRef.fromComp}_${firstRef.fromPort}`;
    const firstVarIdx = getOrAddVar(firstVarName, Variability.Continuous, 0.0, Causality.Input);
    let rhs = builder.addName(firstVarIdx);

    for (const ref of restRefs) {
      const varName = `${ref.fromComp}_${ref.fromPort}`;
      const varIdx = getOrAddVar(varName, Variability.Continuous, 0.0, Causality.Input);
      rhs = builder.addBinaryExpr(BinOp.Add, rhs, builder.addName(varIdx));
    }

    const lhs = builder.addName(toVarIdx);
    builder.addEquation(EqKind.Simple, lhs, rhs);
    equationCount++;
  }

  return {
    stateVarIndices,
    equationCount,
    variableMap,
  };
}
