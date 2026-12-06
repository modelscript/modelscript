// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * DWSIM Chemical Process Flowsheet (.dwxmz / XML) Parser, Archive Codec,
 * Sequential-Modular Flowsheet Solver (backed by `@modelscript/simulate` `solvePTFlash`),
 * and Bidirectional DEXPI P&ID <-> DWSIM Flowsheet Bridge.
 */

import { containerDeclaration } from "@modelscript/dsl";
import { solvePTFlash, type FlashComponent } from "@modelscript/simulate";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { DexpiEquipment, DexpiPidModel, DexpiPipingNetworkSegment } from "./dexpi-s88.js";
import { escapeXml, extractFirstElementText, extractXmlElements } from "./xml-utils.js";

export const DWSIM_CONTAINER_DECL = containerDeclaration({
  extensions: [".dwxmz"],
  manifestPath: "simulation.xml",
  extract: (data, toolkit) => {
    const entries = toolkit.zip.entries(data);
    const primary = entries.find(
      (e) =>
        !e.isDirectory &&
        (e.name === "simulation.xml" ||
          e.name.toLowerCase().endsWith(".xml") ||
          e.name.toLowerCase().endsWith(".dwxml")),
    );
    if (!primary) return null;
    const text = toolkit.zip.readText(data, primary.name) ?? "";
    return {
      manifest: { path: primary.name, content: text, language: "xml" },
      entries: entries.map((e) => ({
        path: e.name,
        size: e.size,
        read: () => toolkit.zip.read(data, e.name),
        readText: () => toolkit.zip.readText(data, e.name),
      })),
    };
  },
});

export type DwsimObjectType =
  | "MaterialStream"
  | "EnergyStream"
  | "Mixer"
  | "Splitter"
  | "Pump"
  | "Compressor"
  | "Valve"
  | "Heater"
  | "Cooler"
  | "HeatExchanger"
  | "Vessel"
  | "ShortcutColumn"
  | "Reactor_Conversion";

export interface DwsimCompound {
  name: string;
  formula?: string;
  molarWeight?: number; // g/mol
  criticalTempK?: number;
  criticalPressurePa?: number;
  acentricFactor?: number;
  cpJPerMolK?: number;
}

export interface DwsimMaterialStreamState {
  temperatureK: number;
  pressurePa: number;
  molarFlowMolS: number;
  moleFractions: Record<string, number>;
  vaporFraction?: number;
}

export interface DwsimSimulationObject {
  id: string;
  name: string;
  type: DwsimObjectType | string;
  inletIds: string[];
  outletIds: string[];
  energyStreamId?: string;
  streamState?: DwsimMaterialStreamState;
  params: Record<string, number | string>;
}

export interface DwsimFlowsheet {
  name: string;
  propertyPackage: "Peng-Robinson" | "SRK" | "NRTL" | "Wilson" | "Ideal" | string;
  compounds: DwsimCompound[];
  objects: DwsimSimulationObject[];
}

export interface DwsimUnitSolveSummary {
  id: string;
  name: string;
  type: string;
  dutyW?: number;
  vaporFraction?: number;
}

export interface DwsimSolveResult {
  converged: boolean;
  streams: Record<string, DwsimMaterialStreamState>;
  units: DwsimUnitSolveSummary[];
  warnings: string[];
}

const DEFAULT_COMPOUND_PROPS: Record<string, DwsimCompound> = {
  Methane: {
    name: "Methane",
    molarWeight: 16.04,
    criticalTempK: 190.56,
    criticalPressurePa: 4.599e6,
    acentricFactor: 0.011,
    cpJPerMolK: 35.7,
  },
  Ethane: {
    name: "Ethane",
    molarWeight: 30.07,
    criticalTempK: 305.32,
    criticalPressurePa: 4.872e6,
    acentricFactor: 0.099,
    cpJPerMolK: 52.5,
  },
  Propane: {
    name: "Propane",
    molarWeight: 44.1,
    criticalTempK: 369.83,
    criticalPressurePa: 4.248e6,
    acentricFactor: 0.152,
    cpJPerMolK: 73.6,
  },
  "n-Butane": {
    name: "n-Butane",
    molarWeight: 58.12,
    criticalTempK: 425.12,
    criticalPressurePa: 3.796e6,
    acentricFactor: 0.2,
    cpJPerMolK: 97.5,
  },
  "n-Pentane": {
    name: "n-Pentane",
    molarWeight: 72.15,
    criticalTempK: 469.7,
    criticalPressurePa: 3.37e6,
    acentricFactor: 0.252,
    cpJPerMolK: 120.2,
  },
  Water: {
    name: "Water",
    molarWeight: 18.015,
    criticalTempK: 647.1,
    criticalPressurePa: 22.064e6,
    acentricFactor: 0.344,
    cpJPerMolK: 75.3,
  },
  Ethanol: {
    name: "Ethanol",
    molarWeight: 46.07,
    criticalTempK: 513.9,
    criticalPressurePa: 6.148e6,
    acentricFactor: 0.644,
    cpJPerMolK: 112.0,
  },
  Benzene: {
    name: "Benzene",
    molarWeight: 78.11,
    criticalTempK: 562.05,
    criticalPressurePa: 4.895e6,
    acentricFactor: 0.21,
    cpJPerMolK: 136.0,
  },
  Toluene: {
    name: "Toluene",
    molarWeight: 92.14,
    criticalTempK: 591.75,
    criticalPressurePa: 4.108e6,
    acentricFactor: 0.264,
    cpJPerMolK: 157.0,
  },
};

function numOr(val: string | undefined, fallback: number): number {
  if (val === undefined || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

// ── XML & Archive Codec ─────────────────────────────────────────────────

export function parseDwsimXml(xml: string): DwsimFlowsheet {
  const simInfo = extractXmlElements(xml, "Settings")[0];
  const simName =
    simInfo?.attrs["SimulationName"] ?? extractFirstElementText(xml, "SimulationName") ?? "DWSIM Flowsheet";

  const ppEl = extractXmlElements(xml, "PropertyPackage")[0];
  const propertyPackage =
    ppEl?.attrs["ComponentName"] ??
    ppEl?.attrs["Name"] ??
    extractFirstElementText(xml, "PropertyPackage") ??
    "Peng-Robinson";

  const compounds: DwsimCompound[] = extractXmlElements(xml, "Compound").map((cEl) => {
    const name = cEl.attrs["Name"] ?? extractFirstElementText(cEl.body, "Name") ?? "Component";
    const def = DEFAULT_COMPOUND_PROPS[name];
    const tc = numOr(
      cEl.attrs["Critical_Temperature"] ?? extractFirstElementText(cEl.body, "Critical_Temperature"),
      def?.criticalTempK ?? 400,
    );
    const pc = numOr(
      cEl.attrs["Critical_Pressure"] ?? extractFirstElementText(cEl.body, "Critical_Pressure"),
      def?.criticalPressurePa ?? 4e6,
    );
    const omega = numOr(
      cEl.attrs["Acentric_Factor"] ?? extractFirstElementText(cEl.body, "Acentric_Factor"),
      def?.acentricFactor ?? 0.2,
    );
    const mw = numOr(
      cEl.attrs["Molar_Weight"] ?? extractFirstElementText(cEl.body, "Molar_Weight"),
      def?.molarWeight ?? 50,
    );
    const cp = numOr(cEl.attrs["Cp"] ?? extractFirstElementText(cEl.body, "Cp"), def?.cpJPerMolK ?? 75);
    const formula = cEl.attrs["Formula"] ?? extractFirstElementText(cEl.body, "Formula");
    return {
      name,
      ...(formula ? { formula } : {}),
      molarWeight: mw,
      criticalTempK: tc,
      criticalPressurePa: pc,
      acentricFactor: omega,
      cpJPerMolK: cp,
    };
  });

  // GraphicObject connections (From -> To)
  const inletMap = new Map<string, string[]>();
  const outletMap = new Map<string, string[]>();
  for (const conn of extractXmlElements(xml, "Connection")) {
    const fromId = conn.attrs["FromID"] ?? conn.attrs["From"];
    const toId = conn.attrs["ToID"] ?? conn.attrs["To"];
    if (fromId && toId) {
      outletMap.set(fromId, [...(outletMap.get(fromId) ?? []), toId]);
      inletMap.set(toId, [...(inletMap.get(toId) ?? []), fromId]);
    }
  }

  const objects: DwsimSimulationObject[] = extractXmlElements(xml, "SimulationObject").map((objEl) => {
    const type = objEl.attrs["Type"] ?? extractFirstElementText(objEl.body, "Type") ?? "MaterialStream";
    const id = objEl.attrs["Name"] ?? objEl.attrs["ID"] ?? extractFirstElementText(objEl.body, "Name") ?? "";
    const tag = objEl.attrs["Tag"] ?? extractFirstElementText(objEl.body, "Tag") ?? id;

    const inlets = [
      ...extractXmlElements(objEl.body, "Inlet").map((i) => i.attrs["ID"] ?? i.body.trim()),
      ...(inletMap.get(id) ?? []),
    ].filter(Boolean);
    const outlets = [
      ...extractXmlElements(objEl.body, "Outlet").map((o) => o.attrs["ID"] ?? o.body.trim()),
      ...(outletMap.get(id) ?? []),
    ].filter(Boolean);

    const params: Record<string, number | string> = {};
    for (const pEl of extractXmlElements(objEl.body, "Param")) {
      const pk = pEl.attrs["Name"] ?? pEl.attrs["name"];
      const pv = pEl.attrs["Value"] ?? pEl.body.trim();
      if (pk) {
        const asNum = Number(pv);
        params[pk] = pv !== "" && Number.isFinite(asNum) ? asNum : pv;
      }
    }

    let streamState: DwsimMaterialStreamState | undefined;
    if (type === "MaterialStream") {
      const T = numOr(objEl.attrs["Temperature"] ?? extractFirstElementText(objEl.body, "Temperature"), 298.15);
      const P = numOr(objEl.attrs["Pressure"] ?? extractFirstElementText(objEl.body, "Pressure"), 101325);
      const molarFlow = numOr(objEl.attrs["MolarFlow"] ?? extractFirstElementText(objEl.body, "MolarFlow"), 1);
      const moleFractions: Record<string, number> = {};
      for (const compEl of extractXmlElements(objEl.body, "Component")) {
        const cname = compEl.attrs["Name"] ?? "";
        const z = numOr(compEl.attrs["MoleFraction"] ?? compEl.body.trim(), 0);
        if (cname) moleFractions[cname] = z;
      }
      const vfAttr = objEl.attrs["VaporFraction"] ?? extractFirstElementText(objEl.body, "VaporFraction");
      streamState = {
        temperatureK: T,
        pressurePa: P,
        molarFlowMolS: molarFlow,
        moleFractions,
        ...(vfAttr !== undefined ? { vaporFraction: numOr(vfAttr, 0) } : {}),
      };
    }

    const energyId = objEl.attrs["EnergyStreamID"] ?? extractFirstElementText(objEl.body, "EnergyStreamID");
    return {
      id,
      name: tag,
      type,
      inletIds: Array.from(new Set(inlets)),
      outletIds: Array.from(new Set(outlets)),
      ...(energyId ? { energyStreamId: energyId } : {}),
      ...(streamState ? { streamState } : {}),
      params,
    };
  });

  return { name: simName, propertyPackage, compounds, objects };
}

export function serializeDwsimXml(flowsheet: DwsimFlowsheet): string {
  const lines: string[] = [];
  lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  lines.push(`<DWSIM_Simulation_Data>`);
  lines.push(`  <Settings SimulationName="${escapeXml(flowsheet.name)}">`);
  lines.push(
    `    <PropertyPackages><PropertyPackage ComponentName="${escapeXml(flowsheet.propertyPackage)}" /></PropertyPackages>`,
  );
  lines.push(`  </Settings>`);
  lines.push(`  <Compounds>`);
  for (const c of flowsheet.compounds) {
    lines.push(
      `    <Compound Name="${escapeXml(c.name)}"${c.formula ? ` Formula="${escapeXml(c.formula)}"` : ""} Molar_Weight="${c.molarWeight ?? 50}" Critical_Temperature="${c.criticalTempK ?? 400}" Critical_Pressure="${c.criticalPressurePa ?? 4e6}" Acentric_Factor="${c.acentricFactor ?? 0.2}" Cp="${c.cpJPerMolK ?? 75}" />`,
    );
  }
  lines.push(`  </Compounds>`);
  lines.push(`  <SimulationObjects>`);
  for (const obj of flowsheet.objects) {
    const attrs = [`Name="${escapeXml(obj.id)}"`, `Tag="${escapeXml(obj.name)}"`, `Type="${escapeXml(obj.type)}"`];
    if (obj.energyStreamId) attrs.push(`EnergyStreamID="${escapeXml(obj.energyStreamId)}"`);
    if (obj.streamState) {
      attrs.push(`Temperature="${obj.streamState.temperatureK}"`);
      attrs.push(`Pressure="${obj.streamState.pressurePa}"`);
      attrs.push(`MolarFlow="${obj.streamState.molarFlowMolS}"`);
      if (obj.streamState.vaporFraction !== undefined) attrs.push(`VaporFraction="${obj.streamState.vaporFraction}"`);
    }
    lines.push(`    <SimulationObject ${attrs.join(" ")}>`);
    for (const inId of obj.inletIds) lines.push(`      <Inlet ID="${escapeXml(inId)}" />`);
    for (const outId of obj.outletIds) lines.push(`      <Outlet ID="${escapeXml(outId)}" />`);
    if (obj.streamState) {
      for (const [comp, z] of Object.entries(obj.streamState.moleFractions)) {
        lines.push(`      <Component Name="${escapeXml(comp)}" MoleFraction="${z}" />`);
      }
    }
    for (const [pk, pv] of Object.entries(obj.params)) {
      lines.push(`      <Param Name="${escapeXml(pk)}" Value="${escapeXml(String(pv))}" />`);
    }
    lines.push(`    </SimulationObject>`);
  }
  lines.push(`  </SimulationObjects>`);
  lines.push(`</DWSIM_Simulation_Data>`);
  return lines.join("\n") + "\n";
}

export function packDwsimArchive(flowsheet: DwsimFlowsheet): Uint8Array {
  const xml = serializeDwsimXml(flowsheet);
  return zipSync({ "simulation.xml": strToU8(xml) });
}

export function unpackDwsimArchive(bytes: Uint8Array): DwsimFlowsheet {
  const files = unzipSync(bytes);
  const xmlEntry =
    files["simulation.xml"] ??
    Object.entries(files).find(
      ([name]) => name.toLowerCase().endsWith(".xml") || name.toLowerCase().endsWith(".dwxml"),
    )?.[1];
  if (!xmlEntry) {
    throw new Error("DWSIM .dwxmz archive does not contain an XML simulation file.");
  }
  return parseDwsimXml(strFromU8(xmlEntry));
}

// ── Sequential-Modular Flowsheet Solver ─────────────────────────────────

function mapEosModel(pp: string): "PR" | "SRK" | "ideal" {
  const low = pp.toLowerCase();
  if (low.includes("srk") || low.includes("soave")) return "SRK";
  if (low.includes("ideal")) return "ideal";
  return "PR";
}

function buildFlashComponents(compounds: readonly DwsimCompound[]): FlashComponent[] {
  return compounds.map((c) => {
    const def = DEFAULT_COMPOUND_PROPS[c.name];
    return {
      name: c.name,
      Tc: c.criticalTempK ?? def?.criticalTempK ?? 400,
      Pc: c.criticalPressurePa ?? def?.criticalPressurePa ?? 4e6,
      omega: c.acentricFactor ?? def?.acentricFactor ?? 0.2,
    };
  });
}

function normalizeComposition(comp: Record<string, number>, compoundNames: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  let sum = 0;
  for (const name of compoundNames) {
    const v = Math.max(0, comp[name] ?? 0);
    out[name] = v;
    sum += v;
  }
  if (sum <= 0 && compoundNames.length > 0) {
    const eq = 1 / compoundNames.length;
    for (const name of compoundNames) out[name] = eq;
    return out;
  }
  for (const name of compoundNames) out[name] = out[name]! / sum;
  return out;
}

/**
 * Sequential-modular steady-state solver for DWSIM flowsheets.
 * Delegates phase equilibria (`Vessel`) to `@modelscript/simulate`'s `solvePTFlash`.
 */
export function solveDwsimFlowsheet(flowsheet: DwsimFlowsheet): DwsimSolveResult {
  const objById = new Map<string, DwsimSimulationObject>();
  for (const obj of flowsheet.objects) objById.set(obj.id, obj);

  const compNames = flowsheet.compounds.map((c) => c.name);
  const cpAvg =
    flowsheet.compounds.reduce((s, c) => s + (c.cpJPerMolK ?? DEFAULT_COMPOUND_PROPS[c.name]?.cpJPerMolK ?? 75), 0) /
    Math.max(1, flowsheet.compounds.length);
  const flashComps = buildFlashComponents(flowsheet.compounds);
  const eosModel = mapEosModel(flowsheet.propertyPackage);

  const streams: Record<string, DwsimMaterialStreamState> = {};
  for (const obj of flowsheet.objects) {
    if (obj.type === "MaterialStream" && obj.streamState) {
      streams[obj.id] = {
        ...obj.streamState,
        moleFractions: normalizeComposition(obj.streamState.moleFractions, compNames),
      };
    }
  }

  // Kahn topological ordering over unit operations and streams
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const obj of flowsheet.objects) {
    inDegree.set(obj.id, 0);
    adj.set(obj.id, []);
  }
  for (const obj of flowsheet.objects) {
    for (const inId of obj.inletIds) {
      if (objById.has(inId)) {
        adj.get(inId)!.push(obj.id);
        inDegree.set(obj.id, (inDegree.get(obj.id) ?? 0) + 1);
      }
    }
    for (const outId of obj.outletIds) {
      if (objById.has(outId)) {
        adj.get(obj.id)!.push(outId);
        inDegree.set(outId, (inDegree.get(outId) ?? 0) + 1);
      }
    }
  }

  // Deduplicate edges
  for (const [k, list] of adj) {
    adj.set(k, Array.from(new Set(list)));
  }
  // Recompute accurate inDegree from deduplicated adj
  for (const id of inDegree.keys()) inDegree.set(id, 0);
  for (const targets of adj.values()) {
    for (const t of targets) inDegree.set(t, (inDegree.get(t) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of adj.get(id) ?? []) {
      const nd = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nd);
      if (nd === 0) queue.push(next);
    }
  }
  for (const obj of flowsheet.objects) {
    if (!order.includes(obj.id)) order.push(obj.id);
  }

  const units: DwsimUnitSolveSummary[] = [];
  const warnings: string[] = [];

  for (const id of order) {
    const obj = objById.get(id);
    if (!obj || obj.type === "MaterialStream" || obj.type === "EnergyStream") continue;

    const inletStates = obj.inletIds
      .map((sid) => streams[sid])
      .filter((s): s is DwsimMaterialStreamState => Boolean(s));
    if (inletStates.length === 0) {
      warnings.push(`Unit '${obj.id}' (${obj.type}) has no resolved inlet MaterialStream.`);
      continue;
    }

    const firstIn = inletStates[0]!;
    let outState: DwsimMaterialStreamState = { ...firstIn, moleFractions: { ...firstIn.moleFractions } };
    let dutyW: number | undefined;
    let vaporFraction: number | undefined;

    if (obj.type === "Mixer") {
      let totalFlow = 0;
      let enthalpySum = 0;
      let minP = Infinity;
      const compFlows: Record<string, number> = {};
      for (const name of compNames) compFlows[name] = 0;
      for (const st of inletStates) {
        totalFlow += st.molarFlowMolS;
        enthalpySum += st.molarFlowMolS * st.temperatureK;
        minP = Math.min(minP, st.pressurePa);
        for (const name of compNames) {
          compFlows[name] = (compFlows[name] ?? 0) + st.molarFlowMolS * (st.moleFractions[name] ?? 0);
        }
      }
      const moleFractions: Record<string, number> = {};
      for (const name of compNames) {
        moleFractions[name] = totalFlow > 0 ? compFlows[name]! / totalFlow : 0;
      }
      outState = {
        temperatureK: totalFlow > 0 ? enthalpySum / totalFlow : firstIn.temperatureK,
        pressurePa: Number.isFinite(minP) ? minP : firstIn.pressurePa,
        molarFlowMolS: totalFlow,
        moleFractions,
      };
      if (obj.outletIds[0]) streams[obj.outletIds[0]] = outState;
    } else if (obj.type === "Splitter") {
      const splitRatio = Number(obj.params["SplitRatio1"] ?? obj.params["SplitFraction"] ?? 0.5);
      const frac1 = Math.max(0, Math.min(1, Number.isFinite(splitRatio) ? splitRatio : 0.5));
      if (obj.outletIds[0]) {
        streams[obj.outletIds[0]] = {
          ...firstIn,
          molarFlowMolS: firstIn.molarFlowMolS * frac1,
          moleFractions: { ...firstIn.moleFractions },
        };
      }
      if (obj.outletIds[1]) {
        streams[obj.outletIds[1]] = {
          ...firstIn,
          molarFlowMolS: firstIn.molarFlowMolS * (1 - frac1),
          moleFractions: { ...firstIn.moleFractions },
        };
      }
    } else if (obj.type === "Heater" || obj.type === "Cooler" || obj.type === "HeatExchanger") {
      const outletT = Number(obj.params["OutletTemperatureK"] ?? obj.params["TemperatureK"] ?? firstIn.temperatureK);
      const dP = Number(obj.params["PressureDropPa"] ?? 0);
      const tOut = Number.isFinite(outletT) ? outletT : firstIn.temperatureK;
      dutyW = firstIn.molarFlowMolS * cpAvg * (tOut - firstIn.temperatureK);
      outState = {
        ...firstIn,
        temperatureK: tOut,
        pressurePa: Math.max(1e3, firstIn.pressurePa - (Number.isFinite(dP) ? dP : 0)),
        moleFractions: { ...firstIn.moleFractions },
      };
      if (obj.outletIds[0]) streams[obj.outletIds[0]] = outState;
    } else if (obj.type === "Pump" || obj.type === "Compressor" || obj.type === "Valve") {
      const outletP = Number(obj.params["OutletPressurePa"] ?? firstIn.pressurePa);
      const pOut = Number.isFinite(outletP) ? outletP : firstIn.pressurePa;
      const eff = Number(obj.params["Efficiency"] ?? 0.75);
      const dP = pOut - firstIn.pressurePa;
      // Approximate shaft power for incompressible/ideal compression step
      dutyW = obj.type === "Valve" ? 0 : (firstIn.molarFlowMolS * 0.05e-3 * dP) / Math.max(0.1, eff);
      outState = { ...firstIn, pressurePa: pOut, moleFractions: { ...firstIn.moleFractions } };
      if (obj.outletIds[0]) streams[obj.outletIds[0]] = outState;
    } else if (obj.type === "Vessel") {
      const flashT = Number(obj.params["TemperatureK"] ?? firstIn.temperatureK);
      const flashP = Number(obj.params["PressurePa"] ?? firstIn.pressurePa);
      const zVec = compNames.map((n) => firstIn.moleFractions[n] ?? 0);
      const flash = solvePTFlash(flashComps, zVec, flashT, flashP, { model: eosModel });
      vaporFraction = flash.vaporFraction;

      const vapMoleFracs: Record<string, number> = {};
      const liqMoleFracs: Record<string, number> = {};
      compNames.forEach((n, idx) => {
        vapMoleFracs[n] = flash.y[idx] ?? 0;
        liqMoleFracs[n] = flash.x[idx] ?? 0;
      });
      if (obj.outletIds[0]) {
        streams[obj.outletIds[0]] = {
          temperatureK: flashT,
          pressurePa: flashP,
          molarFlowMolS: firstIn.molarFlowMolS * flash.vaporFraction,
          moleFractions: vapMoleFracs,
          vaporFraction: 1,
        };
      }
      if (obj.outletIds[1]) {
        streams[obj.outletIds[1]] = {
          temperatureK: flashT,
          pressurePa: flashP,
          molarFlowMolS: firstIn.molarFlowMolS * (1 - flash.vaporFraction),
          moleFractions: liqMoleFracs,
          vaporFraction: 0,
        };
      }
    } else {
      if (obj.outletIds[0]) streams[obj.outletIds[0]] = outState;
    }

    units.push({
      id: obj.id,
      name: obj.name,
      type: obj.type,
      ...(dutyW !== undefined ? { dutyW } : {}),
      ...(vaporFraction !== undefined ? { vaporFraction } : {}),
    });
  }

  return { converged: warnings.length === 0, streams, units, warnings };
}

// ── Bidirectional DEXPI P&ID <-> DWSIM Flowsheet Bridge ─────────────────

function dexpiClassToDwsimType(componentClass: string): DwsimObjectType {
  const low = componentClass.toLowerCase();
  if (low.includes("pump")) return "Pump";
  if (low.includes("compressor") || low.includes("blower")) return "Compressor";
  if (low.includes("valve")) return "Valve";
  if (low.includes("heatexchanger") || low.includes("reboiler") || low.includes("condenser")) return "HeatExchanger";
  if (low.includes("heater")) return "Heater";
  if (low.includes("cooler")) return "Cooler";
  if (low.includes("column") || low.includes("distillation")) return "ShortcutColumn";
  if (low.includes("reactor")) return "Reactor_Conversion";
  return "Vessel";
}

function dwsimTypeToDexpiClass(type: string): string {
  switch (type) {
    case "Pump":
      return "CentrifugalPump";
    case "Compressor":
      return "CentrifugalCompressor";
    case "Valve":
      return "ControlValve";
    case "HeatExchanger":
    case "Heater":
    case "Cooler":
      return "ShellAndTubeHeatExchanger";
    case "ShortcutColumn":
      return "DistillationColumn";
    case "Reactor_Conversion":
      return "ChemicalReactor";
    default:
      return "PressureVessel";
  }
}

export function dexpiToDwsimFlowsheet(
  pid: DexpiPidModel,
  opts?: { compounds?: DwsimCompound[]; propertyPackage?: string; name?: string },
): DwsimFlowsheet {
  const compounds = opts?.compounds ?? [DEFAULT_COMPOUND_PROPS["Propane"]!, DEFAULT_COMPOUND_PROPS["n-Pentane"]!];
  const eqObjects = new Map<string, DwsimSimulationObject>();
  for (const eq of pid.equipment) {
    const params: Record<string, number | string> = {};
    if (eq.attributes) {
      for (const [k, v] of Object.entries(eq.attributes)) {
        const n = Number(v);
        params[k] = v !== "" && Number.isFinite(n) ? n : v;
      }
    }
    eqObjects.set(eq.id, {
      id: eq.id,
      name: eq.tagName,
      type: dexpiClassToDwsimType(eq.componentClass),
      inletIds: [],
      outletIds: [],
      params,
    });
  }

  const streamObjects: DwsimSimulationObject[] = [];
  const defaultFrac = 1 / Math.max(1, compounds.length);
  const defaultMoleFractions: Record<string, number> = {};
  for (const c of compounds) defaultMoleFractions[c.name] = defaultFrac;

  for (const seg of pid.pipingNetworkSegments) {
    const streamId = seg.tagName ?? seg.id;
    const streamObj: DwsimSimulationObject = {
      id: streamId,
      name: streamId,
      type: "MaterialStream",
      inletIds: seg.fromId && eqObjects.has(seg.fromId) ? [seg.fromId] : [],
      outletIds: seg.toId && eqObjects.has(seg.toId) ? [seg.toId] : [],
      streamState: {
        temperatureK: 298.15,
        pressurePa: 101325,
        molarFlowMolS: 10,
        moleFractions: { ...defaultMoleFractions },
      },
      params: {},
    };
    streamObjects.push(streamObj);
    if (seg.fromId && eqObjects.has(seg.fromId)) {
      eqObjects.get(seg.fromId)!.outletIds.push(streamId);
    }
    if (seg.toId && eqObjects.has(seg.toId)) {
      eqObjects.get(seg.toId)!.inletIds.push(streamId);
    }
  }

  return {
    name: opts?.name ?? pid.originatingSystem ?? "DEXPI-Derived Flowsheet",
    propertyPackage: opts?.propertyPackage ?? "Peng-Robinson",
    compounds,
    objects: [...eqObjects.values(), ...streamObjects],
  };
}

export function dwsimToDexpiPlant(flowsheet: DwsimFlowsheet): DexpiPidModel {
  const equipment: DexpiEquipment[] = [];
  const pipingNetworkSegments: DexpiPipingNetworkSegment[] = [];
  const streamById = new Map<string, DwsimSimulationObject>();

  for (const obj of flowsheet.objects) {
    if (obj.type === "MaterialStream") {
      streamById.set(obj.id, obj);
    } else if (obj.type !== "EnergyStream") {
      const attrs: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj.params)) attrs[k] = String(v);
      equipment.push({
        id: obj.id,
        tagName: obj.name,
        componentClass: dwsimTypeToDexpiClass(obj.type),
        nozzles: [
          ...obj.inletIds.map((inId, i) => ({
            id: `${obj.id}_N_IN_${i + 1}`,
            componentClass: "Nozzle",
            tagName: inId,
          })),
          ...obj.outletIds.map((outId, i) => ({
            id: `${obj.id}_N_OUT_${i + 1}`,
            componentClass: "Nozzle",
            tagName: outId,
          })),
        ],
        ...(Object.keys(attrs).length > 0 ? { attributes: attrs } : {}),
      });
    }
  }

  for (const st of streamById.values()) {
    pipingNetworkSegments.push({
      id: st.id,
      tagName: st.name,
      componentClass: "PipingNetworkSegment",
      ...(st.inletIds[0] ? { fromId: st.inletIds[0] } : {}),
      ...(st.outletIds[0] ? { toId: st.outletIds[0] } : {}),
    });
  }

  return {
    schemaVersion: "4.0.1",
    originatingSystem: `DWSIM:${flowsheet.name}`,
    equipment,
    pipingNetworkSegments,
    instrumentationFunctions: [],
  };
}
