// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/powerworld — PowerWorld Auxiliary (.aux) Parser.
 *
 * Parses DATA (ObjectType, [Fields]) { ... } and SCRIPT { ... } blocks
 * into typed Bus, Gen, Load, Branch, Shunt, and Contingency collections.
 */

import type { AuxBranch, AuxBus, AuxContingency, AuxGen, AuxLoad, AuxShunt, PowerWorldAuxModel } from "../types.js";
import { parsePowerWorldAuxViaWasm } from "./wasm-loader.js";

function unquote(val: string): string {
  const trimmed = val.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function toNum(val: string | undefined, fallback = 0): number {
  if (val === undefined || val === "") return fallback;
  const n = Number(unquote(val));
  return Number.isFinite(n) ? n : fallback;
}

function isStatusOpen(val: string | undefined): boolean {
  const s = unquote(val ?? "").toUpperCase();
  return s === "OPEN" || s === "NO" || s === "0" || s === "FALSE";
}

function isTruthyFlag(val: string | undefined): boolean {
  const s = unquote(val ?? "").toUpperCase();
  return s === "YES" || s === "TRUE" || s === "1";
}

function getField(rec: Record<string, string>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    if (rec[k] !== undefined) return rec[k];
    const lowerK = k.toLowerCase();
    for (const [rk, rv] of Object.entries(rec)) {
      if (rk.toLowerCase() === lowerK) return rv;
    }
  }
  return undefined;
}

/**
 * Parse a PowerWorld Auxiliary (.aux) file into a structured PowerWorldAuxModel via `parser.wasm`.
 */
export function parsePowerWorldAux(source: string): PowerWorldAuxModel {
  const { dataSections, scriptBlocks } = parsePowerWorldAuxViaWasm(source);

  const buses: AuxBus[] = [];
  const busByNum = new Map<number, AuxBus>();
  const generators: AuxGen[] = [];
  const loads: AuxLoad[] = [];
  const branches: AuxBranch[] = [];
  const shunts: AuxShunt[] = [];
  const contingencies: AuxContingency[] = [];

  for (const sec of dataSections) {
    const typeUpper = sec.objectType.toUpperCase();
    for (const row of sec.rows) {
      const rec = row.record;
      if (typeUpper === "BUS") {
        const busNum = toNum(getField(rec, "BusNum", "Number"));
        const bus: AuxBus = {
          busNum,
          busName: getField(rec, "BusName", "Name") ?? `Bus_${busNum}`,
          nomVoltKv: toNum(getField(rec, "BusNomVolt", "NomkV"), 138),
          puVolt: toNum(getField(rec, "BusPUVolt", "PUVolt"), 1.0),
          angleDeg: toNum(getField(rec, "BusAngle", "Angle"), 0.0),
          isSlack: isTruthyFlag(getField(rec, "BusSlack", "Slack")),
          areaName: getField(rec, "AreaName"),
          zoneName: getField(rec, "ZoneName"),
          span: row.span,
        };
        buses.push(bus);
        if (!busByNum.has(busNum)) busByNum.set(busNum, bus);
      } else if (typeUpper === "GEN") {
        const mwMaxRaw = getField(rec, "GenMWMax", "MaxMW");
        const mwMinRaw = getField(rec, "GenMWMin", "MinMW");
        const vSetRaw = getField(rec, "GenVoltSet", "VoltSet");
        generators.push({
          busNum: toNum(getField(rec, "BusNum")),
          genId: getField(rec, "GenID", "ID") ?? "1",
          status: isStatusOpen(getField(rec, "GenStatus", "Status")) ? "Open" : "Closed",
          mw: toNum(getField(rec, "GenMW", "MW")),
          mvar: toNum(getField(rec, "GenMVR", "GenMVAR", "MVAR")),
          mwMax: mwMaxRaw !== undefined ? toNum(mwMaxRaw) : undefined,
          mwMin: mwMinRaw !== undefined ? toNum(mwMinRaw) : undefined,
          voltSetPu: vSetRaw !== undefined ? toNum(vSetRaw, 1.0) : undefined,
          span: row.span,
        });
      } else if (typeUpper === "LOAD") {
        loads.push({
          busNum: toNum(getField(rec, "BusNum")),
          loadId: getField(rec, "LoadID", "ID") ?? "1",
          status: isStatusOpen(getField(rec, "LoadStatus", "Status")) ? "Open" : "Closed",
          mw: toNum(getField(rec, "LoadMW", "MW")),
          mvar: toNum(getField(rec, "LoadMVR", "LoadMVAR", "MVAR")),
          span: row.span,
        });
      } else if (typeUpper === "BRANCH") {
        branches.push({
          fromBus: toNum(getField(rec, "BusNumFrom", "FromBus")),
          toBus: toNum(getField(rec, "BusNumTo", "ToBus")),
          circuit: getField(rec, "LineCircuit", "Circuit") ?? "1",
          status: isStatusOpen(getField(rec, "LineStatus", "Status")) ? "Open" : "Closed",
          rPu: toNum(getField(rec, "LineR", "R")),
          xPu: toNum(getField(rec, "LineX", "X"), 0.01),
          bPu: toNum(getField(rec, "LineC", "LineB", "B")),
          rateAMva: toNum(getField(rec, "LineAMVA", "RateA"), 100),
          tapRatio: toNum(getField(rec, "LineTap", "Tap"), 1.0),
          phaseShiftDeg: toNum(getField(rec, "LinePhase", "Phase"), 0.0),
          isTransformer: isTruthyFlag(getField(rec, "LineXfmr", "Xfmr")),
          span: row.span,
        });
      } else if (typeUpper === "SHUNT") {
        shunts.push({
          busNum: toNum(getField(rec, "BusNum")),
          shuntId: getField(rec, "ShuntID", "ID") ?? "1",
          status: isStatusOpen(getField(rec, "ShuntStatus", "Status")) ? "Open" : "Closed",
          mw: toNum(getField(rec, "ShuntMW", "MW")),
          mvar: toNum(getField(rec, "ShuntMVR", "ShuntMVAR", "MVAR")),
          span: row.span,
        });
      } else if (typeUpper === "CONTINGENCY" || typeUpper === "CTG") {
        contingencies.push({
          name: getField(rec, "CTGName", "Name") ?? "CTG",
          skip: isTruthyFlag(getField(rec, "CTGSkip", "Skip")),
          span: row.span,
        });
      }
    }
  }

  return {
    dataSections,
    scriptBlocks,
    buses,
    busByNum,
    generators,
    loads,
    branches,
    shunts,
    contingencies,
  };
}
