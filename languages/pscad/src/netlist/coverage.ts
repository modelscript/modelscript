// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EmtNetlist, PscxComponent, PscxModule, PscxProject } from "../types.js";
import { resolveSubModule } from "./emt-netlist.js";

/** Component kinds that never carry electrical/EMT behavior (graphics, plotting, annotations). */
const NON_SIMULATED = new Set([
  "annotation",
  "sticky",
  "pgb",
  "datalabel",
  "xnode",
  "import",
  "export",
  "radiolink",
  "breakout",
  "datatap",
  "datamerge",
  "nodeloop",
  "nodelabel",
  "pin",
  "bus",
  "wire",
  "wirelabel",
  "mrun",
  "graph",
  "recorder2_0",
  "ground",
]);

export interface SimulationCoverage {
  /** Instances that should participate in EMT simulation (excludes pure graphics/plumbing). */
  simulatable: number;
  /** Simulatable instances that were lowered into the netlist. */
  lowered: number;
  /** `lowered / simulatable` (1 when nothing is simulatable). */
  ratio: number;
  /** Definition names that were dropped, with counts, most frequent first. */
  dropped: { definition: string; count: number }[];
}

function idsInNetlist(netlist: EmtNetlist): Set<string> {
  const ids = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && v) ids.add(v);
  };
  const lists: unknown[] = [
    netlist.branches,
    netlist.transformers,
    netlist.fmuInstances,
    netlist.sources,
    netlist.currentSources,
    netlist.faults,
    (netlist as unknown as Record<string, unknown>)["transmissionLines"],
    (netlist as unknown as Record<string, unknown>)["lines"],
    (netlist as unknown as Record<string, unknown>)["switches"],
    (netlist as unknown as Record<string, unknown>)["surgeArresters"],
    (netlist as unknown as Record<string, unknown>)["synchronousMachines"],
    (netlist as unknown as Record<string, unknown>)["inductionMachines"],
    (netlist as unknown as Record<string, unknown>)["converterBridges"],
    (netlist as unknown as Record<string, unknown>)["protectionRelays"],
    (netlist as unknown as Record<string, unknown>)["controlBlocks"],
    (netlist as unknown as Record<string, unknown>)["customFortranBlocks"],
    (netlist as unknown as Record<string, unknown>)["voltageDependentLoads"],
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list as Record<string, unknown>[]) {
      add(item["id"]);
      add(item["componentId"]);
      add(item["name"]);
    }
  }
  return ids;
}

/**
 * Measures how much of a project actually reaches the EMT netlist and returns the dropped component nodes.
 */
const LOWERED_ID_SUFFIX_RE = /^(?:_phase[ABC]|_[RLCdq0]|_shunt|_status|_P|_Q|_Vrms|_Irms|_V|_I|_br\d+|_sens)?$/;

export function analyzeSimulationCoverage(
  project: PscxProject,
  netlist: EmtNetlist,
): SimulationCoverage & { unlowered: PscxComponent[] } {
  const idSet = idsInNetlist(netlist);
  const stemSet = new Set<string>();
  for (const id of idSet) {
    const lastU = id.lastIndexOf("_");
    if (lastU > 0 && LOWERED_ID_SUFFIX_RE.test(id.slice(lastU))) {
      stemSet.add(id.slice(0, lastU));
    }
  }
  const matchesIdToken = (target: string, qualifiedTarget: string): boolean => {
    if (!target) return false;
    return idSet.has(qualifiedTarget) || idSet.has(target) || stemSet.has(qualifiedTarget) || stemSet.has(target);
  };
  const reached = (cmpId: string, instanceName: string, prefix: string) => {
    const qCmpId = prefix ? `${prefix}_${cmpId}` : cmpId;
    const qInst = prefix && instanceName ? `${prefix}_${instanceName}` : instanceName;
    return matchesIdToken(cmpId, qCmpId) || (instanceName !== "" && matchesIdToken(instanceName, qInst));
  };
  let simulatable = 0;
  let lowered = 0;
  const dropped = new Map<string, number>();
  const unlowered: PscxComponent[] = [];
  // Walk the instantiated hierarchy (root plus every resolvable user module reached from it).
  const subCache = new Map<string, PscxModule | undefined>();
  const seen = new Set<string>();
  const queue: { mod: PscxModule; prefix: string; ancestors: Set<string> }[] = [
    { mod: project.rootModule, prefix: "", ancestors: new Set([project.rootModule.name]) },
  ];
  while (queue.length > 0) {
    const { mod, prefix, ancestors } = queue.shift()!;
    const modKey = `${mod.name}::${prefix}`;
    if (seen.has(modKey)) continue;
    seen.add(modKey);
    const instanceNameCounts = new Map<string, number>();
    for (const c of mod.components) {
      if (c.disabled) continue;
      const n = c.instanceName || c.id;
      instanceNameCounts.set(n, (instanceNameCounts.get(n) ?? 0) + 1);
    }
    const localName = (c: PscxComponent): string => {
      const n = c.instanceName || c.id;
      return (instanceNameCounts.get(n) ?? 1) > 1 ? `${n}_${c.id}` : n;
    };
    for (const cmp of mod.components) {
      if (cmp.disabled) continue;
      const short = (cmp.definitionName.split(":").pop() ?? cmp.definitionName).toLowerCase();
      if (NON_SIMULATED.has(short)) continue;
      // User definitions with their own schematic are flattened; their children are counted instead.
      let sub = subCache.get(cmp.definitionName);
      if (sub === undefined && !subCache.has(cmp.definitionName)) {
        sub = resolveSubModule(project, cmp.definitionName);
        subCache.set(cmp.definitionName, sub);
      }
      if (sub) {
        if (ancestors.has(sub.name)) continue;
        const instLocal = localName(cmp);
        const nextPrefix = prefix ? `${prefix}_${instLocal}` : instLocal;
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(sub.name);
        queue.push({ mod: sub, prefix: nextPrefix, ancestors: nextAncestors });
        continue;
      }
      simulatable++;
      if (reached(cmp.id, localName(cmp), prefix)) {
        lowered++;
      } else {
        dropped.set(cmp.definitionName, (dropped.get(cmp.definitionName) ?? 0) + 1);
        unlowered.push(cmp);
      }
    }
  }
  return {
    simulatable,
    lowered,
    ratio: simulatable === 0 ? 1 : lowered / simulatable,
    dropped: [...dropped].map(([definition, count]) => ({ definition, count })).sort((a, b) => b.count - a.count),
    unlowered,
  };
}

/**
 * Measures how much of a project actually reaches the EMT netlist. A low ratio means the
 * simulation result does not represent the schematic and must not be trusted for studies.
 */
export function computeSimulationCoverage(project: PscxProject, netlist: EmtNetlist): SimulationCoverage {
  const { simulatable, lowered, ratio, dropped } = analyzeSimulationCoverage(project, netlist);
  return { simulatable, lowered, ratio, dropped };
}
