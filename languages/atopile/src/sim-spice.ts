// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/atopile — SPICE & SI/PI Transient Simulation Builder.
 *
 * Converts an `.ato` source file (and optional multi-file project context) into a
 * runnable SPICE transient netlist in one of two modes:
 *
 *  - **`"circuit"` mode:** When the elaborated netlist contains 2-pin passives
 *    (`R`, `C`, `L`, `D`) and/or explicit sources (`V`, `I`, `Power`) forming a
 *    closed electrical path to ground, lowers them directly into SPICE elements
 *    and injects a turn-on step supply on any un-driven power/input rail so
 *    passive networks (voltage dividers, RC/RL/RLC filters, decoupling networks)
 *    produce real transient waveforms.
 *  - **`"si-pi"` mode:** When the board is primarily multi-pin IC/connector
 *    interconnects without a closed passive circuit path, synthesizes a
 *    layout-aware SI/PI RLGC π-ladder testbench for top signal nets plus a PDN
 *    rail-droop testbench for power rails (mirroring `@modelscript/kicad`'s
 *    `buildKiCadBoardSiPiSpice`), guaranteeing meaningful, finite waveforms for
 *    every valid `.ato` file.
 */

import { elaborateAtopileProject, type AtopileElaborationResult, type ElaboratedComponent } from "./netlist.js";
import { parseAtoPhysicalValue, parseAtopile } from "./parser/atopile-parser.js";
import type { AtoBlock, AtoFile, AtoPhysicalValue } from "./types.js";

export interface AtopileSimSpiceOptions {
  /** Optional multi-file project map (filename -> source) for cross-file imports. */
  projectFiles?: Record<string, string> | undefined;
  /** Filename of the active `source` within `projectFiles` (excluded from imports to avoid duplication). */
  activeFileName?: string | undefined;
  /** Optional entry module name override. */
  entryModule?: string | undefined;
  /** Override transient stop time in seconds. */
  stopTime?: number | undefined;
  /** Override transient timestep in seconds. */
  tstep?: number | undefined;
}

export interface AtopileSimSpiceResult {
  spiceNetlist: string;
  stopTime: number;
  tstep: number;
  /** Clean probe node names (without `V(...)` wrapper) to highlight in the waveform plot. */
  probeNodes: string[];
  /** Clean branch names (without `I(...)` wrapper) to include. */
  probeBranches: string[];
  variableMetadata: Record<string, { unit?: string | undefined; description?: string | undefined }>;
  mode: "circuit" | "si-pi";
}

const GROUND_NET_NAMES = new Set(["GND", "0", "VSS", "AGND", "DGND", "GNDD", "GNDA", "PGND", "SGND", "EARTH"]);

function stripNetDecorators(name: string): string {
  return name
    .replace(/^\/+/, "")
    .replace(/~\{([^}]+)\}/g, "$1")
    .trim();
}

function sanitizeSpiceIdent(raw: string): string {
  const cleaned = stripNetDecorators(raw)
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "NET";
  return /^[0-9]/.test(cleaned) ? `N_${cleaned}` : cleaned;
}

function isGroundNet(name: string): boolean {
  const upper = stripNetDecorators(name).toUpperCase();
  if (GROUND_NET_NAMES.has(upper)) return true;
  if (upper.endsWith("_GND") || upper.startsWith("GND_") || upper.includes("/GND")) return true;
  return false;
}

function inferPowerRailVoltage(name: string): number | null {
  const upper = stripNetDecorators(name).toUpperCase();
  if (isGroundNet(upper)) return null;

  // Match explicit voltage patterns like +5V, 3V3, 3.3V, +12V, 1V8, 2V5, vcc_3v3, 24V
  const vMatch = /(?:^|[^A-Z0-9])(\d+)V(\d+)(?:[^0-9]|$)/.exec(upper);
  if (vMatch) {
    const parsed = Number.parseFloat(`${vMatch[1]}.${vMatch[2]}`);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 60) return parsed;
  }
  const decMatch = /(?:^|[^A-Z0-9])(\d+(?:\.\d+)?)V(?:[^A-Z0-9]|$|_)/.exec(upper);
  if (decMatch) {
    const parsed = Number.parseFloat(decMatch[1]!);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 60) return parsed;
  }

  if (/(?:^|_)(VCC|VDD|VBUS|VBAT|PWR|POWER|AVCC|DVCC|AVDD|DVDD|VREG|VIN|V_IN|VSRC|VSUPPLY)(?:$|_|\d)/.test(upper)) {
    return 3.3;
  }
  if (upper.startsWith("+") && upper.includes("V")) {
    return 5.0;
  }
  return null;
}

function fmtEng(val: number): string {
  if (!Number.isFinite(val) || val === 0) return "0";
  return val.toExponential(4);
}

const ENG_MULTIPLIERS: Record<string, number> = {
  f: 1e-15,
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  µ: 1e-6,
  m: 1e-3,
  k: 1e3,
  K: 1e3,
  meg: 1e6,
  M: 1e6,
  G: 1e9,
  T: 1e12,
};

/**
 * Parses an atopile physical value or SPICE/engineering string (e.g. `10k`,
 * `10kohm`, `100nF`, `4.7uH`, `4k7`, `100R`, `3.3V`, `2.2meg`).
 */
export function parseAtopileSpiceValue(raw: string | AtoPhysicalValue | undefined): number | null {
  if (raw === undefined) return null;
  if (typeof raw === "object" && raw !== null) {
    return Number.isFinite(raw.nominal) ? raw.nominal : null;
  }
  const s = raw.trim();
  if (!s) return null;

  // Handle European/PCB shorthand like 4k7, 2u2, 4R7, 10n5
  const shorthand = /^(\d+)([rRkKmMuUnNpP])(\d+)(?:ohm|ohms|Ω|F|H|V|A)?$/i.exec(s);
  if (shorthand) {
    const whole = shorthand[1]!;
    const multKey = shorthand[2]!;
    const frac = shorthand[3]!;
    const num = Number.parseFloat(`${whole}.${frac}`);
    const scale =
      multKey === "r" || multKey === "R"
        ? 1
        : multKey === "m"
          ? 1e-3
          : multKey === "M"
            ? 1e6
            : (ENG_MULTIPLIERS[multKey.toLowerCase()] ?? 1);
    if (Number.isFinite(num)) return num * scale;
  }

  // Handle SPICE `meg` suffix explicitly before `parseAtoPhysicalValue`
  const megMatch = /^(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*meg(?:ohm|ohms|Ω|Hz)?$/i.exec(s);
  if (megMatch) {
    const num = Number.parseFloat(megMatch[1]!);
    if (Number.isFinite(num)) return num * 1e6;
  }

  // Handle `100R` / `10R`
  const rMatch = /^(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*R$/i.exec(s);
  if (rMatch) {
    const num = Number.parseFloat(rMatch[1]!);
    if (Number.isFinite(num)) return num;
  }

  const pv = parseAtoPhysicalValue(s);
  if (pv && Number.isFinite(pv.nominal)) {
    return pv.nominal;
  }

  const plain = Number.parseFloat(s);
  return Number.isFinite(plain) ? plain : null;
}

type ElementKind = "R" | "C" | "L" | "V" | "I" | "D";

interface LoweredElement {
  refDes: string;
  spiceName: string;
  kind: ElementKind;
  netA: string;
  netB: string;
  value: number;
  isPowerBlock: boolean;
}

function resolveTypeChain(typeName: string, blockMap: Map<string, AtoBlock>): string[] {
  const chain: string[] = [typeName];
  const visited = new Set<string>([typeName]);
  let cur = blockMap.get(typeName)?.baseName;
  while (cur && !visited.has(cur)) {
    chain.push(cur);
    visited.add(cur);
    cur = blockMap.get(cur)?.baseName;
  }
  return chain;
}

function classifyComponent(comp: ElaboratedComponent, blockMap: Map<string, AtoBlock>): ElementKind | null {
  if (comp.pins.length !== 2) return null;

  const chain = resolveTypeChain(comp.typeName, blockMap).map((s) => s.toLowerCase());
  for (const t of chain) {
    if (t.includes("resistor") || t === "r") return "R";
    if (t.includes("capacitor") || t === "c") return "C";
    if (t.includes("inductor") || t === "l") return "L";
    if (t.includes("voltagesource") || t.includes("voltage_source") || t === "vsource" || t === "power") {
      return "V";
    }
    if (t.includes("currentsource") || t.includes("current_source") || t === "isource") return "I";
    if (t.includes("diode") || t === "led") return "D";
  }

  if (comp.properties["resistance"] !== undefined) return "R";
  if (comp.properties["capacitance"] !== undefined) return "C";
  if (comp.properties["inductance"] !== undefined) return "L";
  if (comp.properties["voltage"] !== undefined) return "V";
  if (comp.properties["current"] !== undefined) return "I";

  return null;
}

function defaultElementValue(kind: ElementKind): number {
  switch (kind) {
    case "R":
      return 1e3; // 1 kOhm
    case "C":
      return 100e-9; // 100 nF
    case "L":
      return 10e-6; // 10 uH
    case "V":
      return 3.3; // 3.3 V
    case "I":
      return 1e-3; // 1 mA
    case "D":
      return 0;
  }
}

function extractElementValue(comp: ElaboratedComponent, kind: ElementKind): number {
  const keysByKind: Record<ElementKind, string[]> = {
    R: ["resistance", "value"],
    C: ["capacitance", "value"],
    L: ["inductance", "value"],
    V: ["voltage", "value"],
    I: ["current", "value"],
    D: ["value"],
  };
  for (const k of keysByKind[kind]) {
    const parsed = parseAtopileSpiceValue(comp.properties[k]);
    if (parsed !== null) {
      if ((kind === "R" || kind === "C" || kind === "L") && parsed <= 0) continue;
      return parsed;
    }
  }
  return defaultElementValue(kind);
}

function allocUniqueName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let idx = 2;
  while (used.has(`${base}_${idx}`)) idx++;
  const unique = `${base}_${idx}`;
  used.add(unique);
  return unique;
}

function makeSpiceElementName(kind: ElementKind, refDes: string, used: Set<string>): string {
  const clean = sanitizeSpiceIdent(refDes);
  const base = clean.charAt(0).toUpperCase() === kind ? clean : `${kind}_${clean}`;
  return allocUniqueName(base, used);
}

function buildCircuitModeSpice(
  elaboration: AtopileElaborationResult,
  elements: LoweredElement[],
  options?: AtopileSimSpiceOptions,
): AtopileSimSpiceResult | null {
  // Determine which nets are ground
  const groundNets = new Set<string>();
  for (const net of elaboration.netlist.nets) {
    if (isGroundNet(net.id)) {
      groundNets.add(net.id);
    }
  }
  // Also treat the second pin of an explicit VoltageSource or Power block as ground if no named ground exists
  if (groundNets.size === 0) {
    const vSrc = elements.find((e) => e.kind === "V");
    if (vSrc) {
      groundNets.add(vSrc.netB);
    }
  }
  if (groundNets.size === 0) return null;

  // Map net IDs to clean SPICE node names (`"0"` for ground)
  const netToNode = new Map<string, string>();
  const usedNodes = new Set<string>(["0"]);
  const mapNode = (netId: string): string => {
    if (groundNets.has(netId)) return "0";
    let node = netToNode.get(netId);
    if (!node) {
      node = allocUniqueName(sanitizeSpiceIdent(netId), usedNodes);
      netToNode.set(netId, node);
    }
    return node;
  };

  // Map elements onto SPICE nodes and drop self-loops
  const mappedElements = elements
    .map((e) => ({
      ...e,
      nodeA: mapNode(e.netA),
      nodeB: mapNode(e.netB),
    }))
    .filter((e) => e.nodeA !== e.nodeB);

  const passives = mappedElements.filter((e) => e.kind === "R" || e.kind === "C" || e.kind === "L" || e.kind === "D");
  const explicitSources = mappedElements.filter((e) => e.kind === "V" || e.kind === "I");

  if (passives.length === 0 && explicitSources.length === 0) return null;

  // Check if ground `"0"` is actually touched by any lowered element
  const touchesGround = mappedElements.some((e) => e.nodeA === "0" || e.nodeB === "0");
  if (!touchesGround) return null;

  // Identify nodes already driven by an explicit voltage source
  const drivenNodes = new Set<string>();
  for (const s of explicitSources) {
    if (s.kind === "V") {
      if (s.nodeB === "0") drivenNodes.add(s.nodeA);
      else if (s.nodeA === "0") drivenNodes.add(s.nodeB);
      else {
        drivenNodes.add(s.nodeA);
        drivenNodes.add(s.nodeB);
      }
    }
  }

  // Detect un-driven power/input rails touched by at least one lowered passive
  const passiveNodes = new Set<string>();
  for (const p of passives) {
    if (p.nodeA !== "0") passiveNodes.add(p.nodeA);
    if (p.nodeB !== "0") passiveNodes.add(p.nodeB);
  }

  const injectedRails: Array<{ netId: string; node: string; voltage: number; srcName: string }> = [];
  const usedElems = new Set<string>(mappedElements.map((e) => e.spiceName));

  for (const [netId, node] of netToNode) {
    if (!passiveNodes.has(node)) continue;
    if (drivenNodes.has(node)) continue;
    const railV = inferPowerRailVoltage(netId);
    if (railV !== null) {
      const srcName = allocUniqueName(`V_pwr_${node}`, usedElems);
      injectedRails.push({ netId, node, voltage: railV, srcName });
      drivenNodes.add(node);
    }
  }

  if (explicitSources.length === 0 && injectedRails.length === 0) {
    return null;
  }

  // Check connectivity: at least one passive must lie on a closed path between a source and ground
  const adj = new Map<string, Array<{ to: string; kind: ElementKind }>>();
  const addEdge = (a: string, b: string, kind: ElementKind) => {
    let la = adj.get(a);
    if (!la) {
      la = [];
      adj.set(a, la);
    }
    la.push({ to: b, kind });
    let lb = adj.get(b);
    if (!lb) {
      lb = [];
      adj.set(b, lb);
    }
    lb.push({ to: a, kind });
  };
  for (const p of passives) {
    addEdge(p.nodeA, p.nodeB, p.kind);
  }

  // BFS from ground `"0"` through passive elements only
  const reachableFromGround = new Set<string>(["0"]);
  const queue: string[] = ["0"];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const edge of adj.get(cur) ?? []) {
      if (!reachableFromGround.has(edge.to)) {
        reachableFromGround.add(edge.to);
        queue.push(edge.to);
      }
    }
  }

  const hasClosedPassivePath = Array.from(drivenNodes).some((n) => reachableFromGround.has(n));
  if (!hasClosedPassivePath && explicitSources.length === 0) {
    return null;
  }

  // If the board is dominated by multi-pin ICs (pins.length > 2) and passives do NOT form
  // an internal passive network (only decoupling caps/resistors directly across rail & ground),
  // prefer SI/PI mode so IC interconnects are simulated instead of a trivial ideal source step.
  const multiPinIcCount = elaboration.components.filter((c) => c.pins.length > 2).length;
  if (multiPinIcCount > 0 && explicitSources.length === 0) {
    const internalPassiveNodes = Array.from(passiveNodes).filter(
      (n) => !drivenNodes.has(n) && reachableFromGround.has(n),
    );
    if (internalPassiveNodes.length === 0) {
      return null;
    }
  }

  // Compute adaptive simulation stop time from dominant R/C/L time constants
  const rVals = passives.filter((e) => e.kind === "R").map((e) => e.value);
  const cVals = passives.filter((e) => e.kind === "C").map((e) => e.value);
  const lVals = passives.filter((e) => e.kind === "L").map((e) => e.value);

  const geoMean = (arr: number[]): number =>
    Math.exp(arr.reduce((acc, v) => acc + Math.log(Math.max(v, 1e-18)), 0) / arr.length);

  let defaultStopTime = 100e-6; // 100 us default for purely resistive networks
  if (rVals.length > 0 && cVals.length > 0) {
    const tauRC = geoMean(rVals) * geoMean(cVals);
    defaultStopTime = Math.max(10e-6, Math.min(1.0, 5 * tauRC));
  } else if (lVals.length > 0 && cVals.length > 0) {
    const tauLC = 2 * Math.PI * Math.sqrt(geoMean(lVals) * geoMean(cVals));
    defaultStopTime = Math.max(1e-6, Math.min(1.0, 6 * tauLC));
  } else if (lVals.length > 0 && rVals.length > 0) {
    const tauLR = geoMean(lVals) / geoMean(rVals);
    defaultStopTime = Math.max(10e-6, Math.min(1.0, 5 * tauLR));
  }

  const stopTime = options?.stopTime ?? defaultStopTime;
  const tstep = options?.tstep ?? Math.max(stopTime / 200, 1e-11);
  const tDelay = stopTime >= 50e-6 ? 1e-6 : Math.max(stopTime * 0.02, 1e-9);
  const tRise = stopTime >= 50e-6 ? 1e-6 : Math.max(stopTime * 0.01, 1e-9);
  const tPulse = stopTime;
  const tPeriod = stopTime * 2;

  const lines: string[] = [
    `* atopile Circuit Transient Simulation (generated by @modelscript/atopile)`,
    `* Module: ${elaboration.entryModule || "root"}`,
  ];

  const probeNodes: string[] = [];
  const probeBranches: string[] = [];
  const variableMetadata: Record<string, { unit?: string | undefined; description?: string | undefined }> = {};
  let hasDiode = false;

  // Emit explicit sources (use turn-on step PULSE for VoltageSource/Power so transient curves are visible)
  for (const s of explicitSources) {
    if (s.kind === "V") {
      lines.push(
        `${s.spiceName} ${s.nodeA} ${s.nodeB} PULSE(0 ${fmtEng(s.value)} ${fmtEng(tDelay)} ${fmtEng(tRise)} ${fmtEng(tRise)} ${fmtEng(tPulse)} ${fmtEng(tPeriod)})`,
      );
      probeBranches.push(s.spiceName);
      variableMetadata[`I(${s.spiceName})`] = {
        unit: "A",
        description: `Supply current through '${s.refDes}' (${s.value}V step)`,
      };
    } else if (s.kind === "I") {
      lines.push(
        `${s.spiceName} ${s.nodeA} ${s.nodeB} PULSE(0 ${fmtEng(s.value)} ${fmtEng(tDelay)} ${fmtEng(tRise)} ${fmtEng(tRise)} ${fmtEng(tPulse)} ${fmtEng(tPeriod)})`,
      );
    }
  }

  // Emit injected power/input rail step supplies
  for (const rail of injectedRails) {
    lines.push(`* Auto-injected turn-on supply for rail '${rail.netId}' (${rail.voltage}V)`);
    lines.push(
      `${rail.srcName} ${rail.node} 0 PULSE(0 ${fmtEng(rail.voltage)} ${fmtEng(tDelay)} ${fmtEng(tRise)} ${fmtEng(tRise)} ${fmtEng(tPulse)} ${fmtEng(tPeriod)})`,
    );
    probeBranches.push(rail.srcName);
    variableMetadata[`I(${rail.srcName})`] = {
      unit: "A",
      description: `Supply current into rail '${rail.netId}' (${rail.voltage}V step)`,
    };
  }

  // Emit passive elements
  for (const p of passives) {
    if (p.kind === "D") {
      hasDiode = true;
      lines.push(`${p.spiceName} ${p.nodeA} ${p.nodeB} DDEFAULT`);
    } else {
      lines.push(`${p.spiceName} ${p.nodeA} ${p.nodeB} ${fmtEng(p.value)}`);
    }
  }

  // Ensure every non-ground node has a DC path to ground (add 1 GOhm gmin bleed resistor if needed)
  const dcAdj = new Map<string, string[]>();
  const addDcEdge = (a: string, b: string) => {
    let la = dcAdj.get(a);
    if (!la) {
      la = [];
      dcAdj.set(a, la);
    }
    la.push(b);
    let lb = dcAdj.get(b);
    if (!lb) {
      lb = [];
      dcAdj.set(b, lb);
    }
    lb.push(a);
  };
  for (const e of mappedElements) {
    if (e.kind !== "C" && e.kind !== "I") {
      addDcEdge(e.nodeA, e.nodeB);
    }
  }
  for (const rail of injectedRails) {
    addDcEdge(rail.node, "0");
  }
  const dcReachable = new Set<string>(["0"]);
  const dcQueue: string[] = ["0"];
  while (dcQueue.length > 0) {
    const cur = dcQueue.shift()!;
    for (const next of dcAdj.get(cur) ?? []) {
      if (!dcReachable.has(next)) {
        dcReachable.add(next);
        dcQueue.push(next);
      }
    }
  }
  for (const node of netToNode.values()) {
    if (!dcReachable.has(node)) {
      const gminName = allocUniqueName(`R_gmin_${node}`, usedElems);
      lines.push(`${gminName} ${node} 0 1e9`);
    }
  }

  if (hasDiode) {
    lines.push(`.MODEL DDEFAULT D(IS=1e-14 N=1.0)`);
  }

  // Collect probe nodes & metadata (reverse-lookup original net names)
  for (const [netId, node] of netToNode) {
    probeNodes.push(node);
    variableMetadata[`V(${node})`] = {
      unit: "V",
      description: `Node voltage on net '${netId}'`,
    };
  }

  lines.push(`.TRAN ${fmtEng(tstep)} ${fmtEng(stopTime)}`);
  lines.push(`.END`);

  return {
    spiceNetlist: lines.join("\n"),
    stopTime,
    tstep,
    probeNodes,
    probeBranches,
    variableMetadata,
    mode: "circuit",
  };
}

function signalPriorityScore(name: string, estLenMm: number): number {
  const upper = stripNetDecorators(name).toUpperCase();
  let bonus = 0;
  if (/(CLK|CLOCK|PHI\d|PHI_|SCK|MCLK|XTAL|OSC)/.test(upper)) bonus += 1000;
  else if (/(TX|RX|SDA|SCL|MOSI|MISO|CAS|RAS|RST|RESET|IRQ|NMI|CS|RW)/.test(upper)) bonus += 400;
  else if (/^(A\d+|D\d+|DQ\d+|ADDR|DATA)/.test(upper)) bonus += 250;
  if (upper.startsWith("NET-(") || upper.startsWith("NET_(")) bonus -= 500;
  return bonus + estLenMm;
}

function findAtopileDecouplingCapF(elements: LoweredElement[], powerNet: string): number {
  let totalCapF = 0;
  for (const e of elements) {
    if (e.kind !== "C") continue;
    const touchesPower = e.netA === powerNet || e.netB === powerNet;
    const touchesGround = (e.netA !== powerNet && isGroundNet(e.netA)) || (e.netB !== powerNet && isGroundNet(e.netB));
    if (touchesPower && touchesGround && e.value > 0 && e.value < 1) {
      totalCapF += e.value;
    }
  }
  return totalCapF;
}

function buildSiPiModeSpice(
  elaboration: AtopileElaborationResult,
  elements: LoweredElement[],
  options?: AtopileSimSpiceOptions,
): AtopileSimSpiceResult {
  const maxSignalNets = 3;
  const maxPowerNets = 1;
  const piSections = 3;
  const driveVoltageV = 3.3;
  const sourceResistanceOhm = 25;
  const baseLoadCapF = 5e-12;
  const loadResistanceOhm = 1e6;
  const powerLoadCurrentA = 0.5;

  interface EstNet {
    net: string;
    pinCount: number;
    lengthMm: number;
    resistanceOhm: number;
    inductanceNH: number;
    capacitancePF: number;
    z0Ohm: number;
    maxCurrentA: number;
  }

  const signalCandidates: Array<{ est: EstNet; score: number }> = [];
  const powerCandidates: Array<{ est: EstNet; voltage: number }> = [];

  for (const net of elaboration.netlist.nets) {
    const netName = net.id.trim();
    if (!netName || isGroundNet(netName)) continue;

    // Estimate trace span from fanout (typical FR4 0.25 mm microstrip: Z0≈75 Ohm, 0.002 Ohm/mm, 0.7 nH/mm, 0.08 pF/mm)
    const pinCount = Math.max(1, net.pins.length);
    const lengthMm = Math.max(15, (pinCount - 1) * 18);
    const est: EstNet = {
      net: netName,
      pinCount,
      lengthMm,
      resistanceOhm: lengthMm * 0.002,
      inductanceNH: lengthMm * 0.7,
      capacitancePF: lengthMm * 0.08,
      z0Ohm: 75,
      maxCurrentA: 0.75,
    };

    const railV = inferPowerRailVoltage(netName);
    if (railV !== null) {
      powerCandidates.push({ est, voltage: railV });
    } else {
      signalCandidates.push({ est, score: signalPriorityScore(netName, lengthMm) });
    }
  }

  signalCandidates.sort((a, b) => b.score - a.score);
  powerCandidates.sort((a, b) => b.est.lengthMm - a.est.lengthMm);

  const chosenSignals = signalCandidates.slice(0, maxSignalNets);
  const chosenPowers = powerCandidates.slice(0, maxPowerNets);

  const usedIds = new Set<string>();
  const allocId = (net: string): string => allocUniqueName(sanitizeSpiceIdent(net), usedIds);

  let maxDelaySec = 0.5e-9;
  for (const s of chosenSignals) {
    const lH = Math.max(s.est.inductanceNH * 1e-9, 1e-11);
    const cF = Math.max(s.est.capacitancePF * 1e-12, 1e-13);
    const loadCap = Math.max(1, s.est.pinCount - 1) * baseLoadCapF;
    const lcDelay = Math.sqrt(lH * (cF + loadCap));
    maxDelaySec = Math.max(maxDelaySec, lcDelay);
  }
  if (chosenSignals.length === 0 && chosenPowers.length > 0) {
    maxDelaySec = 2e-9;
  }

  const tRise = Math.max(0.5e-9, Math.min(2e-9, maxDelaySec * 0.4));
  const tDelay = Math.max(1e-9, tRise * 2);
  const defaultStopTime = Math.max(25e-9, Math.min(200e-9, maxDelaySec * 25));
  const stopTime = options?.stopTime ?? defaultStopTime;
  const tstep = options?.tstep ?? Math.max(stopTime / 200, 1e-11);
  const tPulse = stopTime * 0.45;
  const tPeriod = stopTime * 2;

  const lines: string[] = [
    `* atopile SI/PI Transient Simulation (generated by @modelscript/atopile)`,
    `* Module: ${elaboration.entryModule || "root"} (${elaboration.components.length} components, ${elaboration.netlist.nets.length} nets)`,
  ];

  const probeNodes: string[] = [];
  const probeBranches: string[] = [];
  const variableMetadata: Record<string, { unit?: string | undefined; description?: string | undefined }> = {};

  // 1. Signal Integrity (SI) — Cascaded RLGC π-ladder per selected signal net
  for (const item of chosenSignals) {
    const est = item.est;
    const id = allocId(est.net);
    const rTotal = Math.max(est.resistanceOhm, 1e-3);
    const lTotal = Math.max(est.inductanceNH * 1e-9, 1e-11);
    const cTotal = Math.max(est.capacitancePF * 1e-12, 1e-13);
    const loadCapF = Math.max(1, est.pinCount - 1) * baseLoadCapF;

    const rSec = rTotal / piSections;
    const lSec = lTotal / piSections;
    const cHalfSec = cTotal / (2 * piSections);

    const srcNode = `${id}_src`;
    const nearNode = `${id}_near`;
    const farNode = `${id}_far`;

    lines.push(
      `* Signal Net "${est.net}" (${est.pinCount} pins, est ${est.lengthMm.toFixed(1)} mm, Z0≈${est.z0Ohm} Ω, L=${est.inductanceNH.toFixed(1)} nH, C=${est.capacitancePF.toFixed(2)} pF)`,
    );
    lines.push(
      `V_drv_${id} ${srcNode} 0 PULSE(0 ${fmtEng(driveVoltageV)} ${fmtEng(tDelay)} ${fmtEng(tRise)} ${fmtEng(tRise)} ${fmtEng(tPulse)} ${fmtEng(tPeriod)})`,
    );
    lines.push(`R_src_${id} ${srcNode} ${nearNode} ${fmtEng(sourceResistanceOhm)}`);

    for (let k = 0; k < piSections; k++) {
      const nA = k === 0 ? nearNode : `${id}_p${k}`;
      const nMid = `${id}_r${k + 1}`;
      const nB = k === piSections - 1 ? farNode : `${id}_p${k + 1}`;
      lines.push(`C_piA_${id}_${k + 1} ${nA} 0 ${fmtEng(cHalfSec)}`);
      lines.push(`R_tr_${id}_${k + 1} ${nA} ${nMid} ${fmtEng(rSec)}`);
      lines.push(`L_tr_${id}_${k + 1} ${nMid} ${nB} ${fmtEng(lSec)}`);
      lines.push(`C_piB_${id}_${k + 1} ${nB} 0 ${fmtEng(cHalfSec)}`);
    }

    lines.push(`C_load_${id} ${farNode} 0 ${fmtEng(loadCapF)}`);
    lines.push(`R_load_${id} ${farNode} 0 ${fmtEng(loadResistanceOhm)}`);

    probeNodes.push(nearNode, farNode);
    variableMetadata[`V(${nearNode})`] = {
      unit: "V",
      description: `Near-end (driver) voltage on net '${est.net}' (est ${est.lengthMm.toFixed(1)} mm, Z0≈${est.z0Ohm} Ω)`,
    };
    variableMetadata[`V(${farNode})`] = {
      unit: "V",
      description: `Far-end (receiver) voltage on net '${est.net}' (L=${est.inductanceNH.toFixed(1)} nH, C=${est.capacitancePF.toFixed(1)} pF)`,
    };
  }

  // 2. Power Integrity (PI / PDN) — Trace R/L + decoupling cap + transient load step
  for (const item of chosenPowers) {
    const est = item.est;
    const id = allocId(est.net);
    const rTotal = Math.max(est.resistanceOhm, 5e-3);
    const lTotal = Math.max(est.inductanceNH * 1e-9, 1e-10);
    const boardDecapF = findAtopileDecouplingCapF(elements, est.net);
    const cDecap = boardDecapF > 0 ? Math.min(boardDecapF, 100e-9) : Math.max(est.capacitancePF * 1e-12, 10e-9);
    const iStep = Math.min(powerLoadCurrentA, Math.max(0.1, est.maxCurrentA * 0.8));

    const vrmNode = `${id}_vrm`;
    const midNode = `${id}_mid`;
    const railNode = `${id}_rail`;

    lines.push(
      `* Power Rail "${est.net}" (${item.voltage}V, ${est.pinCount} pins, est ${est.lengthMm.toFixed(1)} mm, R=${rTotal.toFixed(3)} Ω, L=${est.inductanceNH.toFixed(1)} nH)`,
    );
    lines.push(`V_pwr_${id} ${vrmNode} 0 DC ${fmtEng(item.voltage)}`);
    lines.push(`R_pwr_${id} ${vrmNode} ${midNode} ${fmtEng(rTotal)}`);
    lines.push(`L_pwr_${id} ${midNode} ${railNode} ${fmtEng(lTotal)}`);
    lines.push(`C_decap_${id} ${railNode} 0 ${fmtEng(cDecap)}`);
    lines.push(
      `I_load_${id} ${railNode} 0 PULSE(${fmtEng(iStep * 0.1)} ${fmtEng(iStep)} ${fmtEng(tDelay)} ${fmtEng(tRise * 2)} ${fmtEng(tRise * 2)} ${fmtEng(tPulse)} ${fmtEng(tPeriod)})`,
    );

    probeNodes.push(railNode);
    probeBranches.push(`V_pwr_${id}`);
    variableMetadata[`V(${railNode})`] = {
      unit: "V",
      description: `Power rail '${est.net}' load voltage (${item.voltage}V nom, R=${rTotal.toFixed(3)} Ω, L=${est.inductanceNH.toFixed(1)} nH)`,
    };
    variableMetadata[`I(V_pwr_${id})`] = {
      unit: "A",
      description: `Supply current drawn on power rail '${est.net}'`,
    };
  }

  // Fallback if board had zero non-ground nets at all
  if (chosenSignals.length === 0 && chosenPowers.length === 0) {
    lines.push(`* Fallback reference 50 Ohm microstrip trace (no non-ground nets found)`);
    lines.push(`V_drv_REF ref_src 0 PULSE(0 3.3 1e-9 1e-9 1e-9 12e-9 50e-9)`);
    lines.push(`R_src_REF ref_src ref_near 25`);
    lines.push(`R_tr_REF ref_near ref_mid 0.1`);
    lines.push(`L_tr_REF ref_mid ref_far 20e-9`);
    lines.push(`C_load_REF ref_far 0 5e-12`);
    probeNodes.push("ref_near", "ref_far");
    variableMetadata["V(ref_near)"] = { unit: "V", description: "Reference trace near-end voltage" };
    variableMetadata["V(ref_far)"] = { unit: "V", description: "Reference trace far-end voltage" };
  }

  lines.push(`.TRAN ${fmtEng(tstep)} ${fmtEng(stopTime)}`);
  lines.push(`.END`);

  return {
    spiceNetlist: lines.join("\n"),
    stopTime,
    tstep,
    probeNodes,
    probeBranches,
    variableMetadata,
    mode: "si-pi",
  };
}

/**
 * Parses and elaborates an `.ato` source (plus optional multi-file project
 * context) and builds a runnable SPICE transient netlist in `"circuit"` or
 * `"si-pi"` mode.
 */
export function buildAtopileSimSpice(source: string, options?: AtopileSimSpiceOptions): AtopileSimSpiceResult {
  const rootFile = parseAtopile(source);
  const importedFiles: Record<string, AtoFile> = {};
  const allBlocks: AtoBlock[] = [...rootFile.blocks];

  if (options?.projectFiles) {
    for (const [fileName, fileSource] of Object.entries(options.projectFiles)) {
      if (options.activeFileName && fileName === options.activeFileName) continue;
      if (!fileName.toLowerCase().endsWith(".ato")) continue;
      const parsed = parseAtopile(fileSource);
      importedFiles[fileName] = parsed;
      allBlocks.push(...parsed.blocks);
    }
  }

  const blockMap = new Map<string, AtoBlock>();
  for (const b of allBlocks) blockMap.set(b.name, b);

  const elaboration = elaborateAtopileProject(rootFile, importedFiles, options?.entryModule);

  const usedElems = new Set<string>();
  const elements: LoweredElement[] = [];

  for (const comp of elaboration.components) {
    const kind = classifyComponent(comp, blockMap);
    if (!kind) continue;
    const netA = elaboration.pinNetMap.get(`${comp.refDes}.${comp.pins[0]!}`);
    const netB = elaboration.pinNetMap.get(`${comp.refDes}.${comp.pins[1]!}`);
    if (!netA || !netB) continue;

    elements.push({
      refDes: comp.refDes,
      spiceName: makeSpiceElementName(kind, comp.refDes, usedElems),
      kind,
      netA,
      netB,
      value: extractElementValue(comp, kind),
      isPowerBlock: comp.typeName.toLowerCase() === "power",
    });
  }

  const circuitResult = buildCircuitModeSpice(elaboration, elements, options);
  if (circuitResult) {
    return circuitResult;
  }

  return buildSiPiModeSpice(elaboration, elements, options);
}
