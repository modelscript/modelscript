// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/atopile — Semantic Hardware Diff.
 *
 * Computes a structured semantic comparison between two `PCBLayout` revisions,
 * covering component placement & footprint changes, netlist topology diffs,
 * trace/via routing metric deltas, fabrication DFM readiness deltas, and a
 * PR-ready Markdown summary.
 */

import {
  runFabDfmAudit,
  type FabDfmReport,
  type FabProfileId,
  type Net,
  type NetlistComponent,
  type PCBLayout,
} from "@modelscript/eda/ecad";

// ── Public Types ──

export interface MovedComponentDelta {
  refDes: string;
  fromXMm: number;
  fromYMm: number;
  toXMm: number;
  toYMm: number;
  dxMm: number;
  dyMm: number;
  distanceMm: number;
}

export interface FootprintChangeDelta {
  refDes: string;
  beforeFootprint: string;
  afterFootprint: string;
}

export interface ModifiedNetDelta {
  netId: string;
  addedPins: string[];
  removedPins: string[];
}

export interface SemanticDfmDelta {
  profileId: FabProfileId;
  beforeScore: number;
  afterScore: number;
  scoreDelta: number;
  beforeErrors: number;
  afterErrors: number;
  resolvedRuleIds: string[];
  introducedRuleIds: string[];
}

export interface SemanticHardwareDiff {
  addedComponents: string[];
  removedComponents: string[];
  movedComponents: MovedComponentDelta[];
  changedFootprints: FootprintChangeDelta[];
  addedNets: string[];
  removedNets: string[];
  modifiedNets: ModifiedNetDelta[];
  traceCountDelta: number;
  viaCountDelta: number;
  totalTraceLengthDeltaMm: number;
  dfmDelta: SemanticDfmDelta;
  markdownSummary: string;
}

export interface SemanticHardwareDiffOptions {
  fabProfileId?: FabProfileId | undefined;
  moveEpsilonMm?: number | undefined;
}

// ── Helpers ──

const DEFAULT_FAB_PROFILE_ID: FabProfileId = "jlcpcb-standard-2l";
const DEFAULT_MOVE_EPSILON_MM = 1e-4;

function diffStringSets(
  beforeSet: ReadonlySet<string>,
  afterSet: ReadonlySet<string>,
): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];

  for (const item of afterSet) {
    if (!beforeSet.has(item)) {
      added.push(item);
    }
  }
  for (const item of beforeSet) {
    if (!afterSet.has(item)) {
      removed.push(item);
    }
  }

  added.sort();
  removed.sort();
  return { added, removed };
}

function resolveComponentFootprint(layout: PCBLayout, comp: NetlistComponent): string {
  return comp.placement?.footprint ?? layout.bom?.[comp.name]?.footprint ?? "";
}

function computeTotalTraceLengthMm(layout: PCBLayout): number {
  let total = 0;
  for (const trace of layout.traces) {
    total += Math.hypot(trace.end[0] - trace.start[0], trace.end[1] - trace.start[1]);
  }
  return total;
}

function collectActionableDfmRules(report: FabDfmReport): Set<string> {
  const rules = new Set<string>();
  for (const finding of report.findings) {
    if (finding.severity === "error" || finding.severity === "warning") {
      rules.add(finding.rule);
    }
  }
  return rules;
}

function formatSigned(value: number, decimals = 0): string {
  const sign = value > 0 ? "+" : "";
  return decimals > 0 ? `${sign}${value.toFixed(decimals)}` : `${sign}${String(value)}`;
}

function formatCodeList(items: readonly string[]): string {
  if (items.length === 0) return "none";
  return items.map((item) => `\`${item}\``).join(", ");
}

function buildMarkdownSummary(diff: Omit<SemanticHardwareDiff, "markdownSummary">): string {
  const lines: string[] = [
    `## Semantic Hardware Diff (\`${diff.dfmDelta.profileId}\`)`,
    "",
    "### Components",
    `- Added (${String(diff.addedComponents.length)}): ${formatCodeList(diff.addedComponents)}`,
    `- Removed (${String(diff.removedComponents.length)}): ${formatCodeList(diff.removedComponents)}`,
  ];

  if (diff.movedComponents.length === 0) {
    lines.push("- Moved (0): none");
  } else {
    lines.push(`- Moved (${String(diff.movedComponents.length)}):`);
    for (const moved of diff.movedComponents) {
      lines.push(
        `  - \`${moved.refDes}\`: (${moved.fromXMm.toFixed(2)}, ${moved.fromYMm.toFixed(2)}) -> (${moved.toXMm.toFixed(2)}, ${moved.toYMm.toFixed(2)}) mm (dx=${formatSigned(moved.dxMm, 2)}, dy=${formatSigned(moved.dyMm, 2)}, dist=${moved.distanceMm.toFixed(2)} mm)`,
      );
    }
  }

  if (diff.changedFootprints.length === 0) {
    lines.push("- Footprint Changes (0): none");
  } else {
    lines.push(`- Footprint Changes (${String(diff.changedFootprints.length)}):`);
    for (const fp of diff.changedFootprints) {
      lines.push(`  - \`${fp.refDes}\`: \`${fp.beforeFootprint || "(none)"}\` -> \`${fp.afterFootprint || "(none)"}\``);
    }
  }

  lines.push(
    "",
    "### Nets",
    `- Added (${String(diff.addedNets.length)}): ${formatCodeList(diff.addedNets)}`,
    `- Removed (${String(diff.removedNets.length)}): ${formatCodeList(diff.removedNets)}`,
  );

  if (diff.modifiedNets.length === 0) {
    lines.push("- Modified (0): none");
  } else {
    lines.push(`- Modified (${String(diff.modifiedNets.length)}):`);
    for (const net of diff.modifiedNets) {
      lines.push(`  - \`${net.netId}\`: +[${formatCodeList(net.addedPins)}], -[${formatCodeList(net.removedPins)}]`);
    }
  }

  lines.push(
    "",
    "### Routing Metrics",
    `- Traces: ${formatSigned(diff.traceCountDelta)}`,
    `- Vias: ${formatSigned(diff.viaCountDelta)}`,
    `- Total Trace Length: ${formatSigned(diff.totalTraceLengthDeltaMm, 2)} mm`,
    "",
    `### DFM Readiness (\`${diff.dfmDelta.profileId}\`)`,
    `- Score: ${String(diff.dfmDelta.beforeScore)} -> ${String(diff.dfmDelta.afterScore)} (${formatSigned(diff.dfmDelta.scoreDelta)})`,
    `- Errors: ${String(diff.dfmDelta.beforeErrors)} -> ${String(diff.dfmDelta.afterErrors)}`,
    `- Resolved Rules (${String(diff.dfmDelta.resolvedRuleIds.length)}): ${formatCodeList(diff.dfmDelta.resolvedRuleIds)}`,
    `- Introduced Rules (${String(diff.dfmDelta.introducedRuleIds.length)}): ${formatCodeList(diff.dfmDelta.introducedRuleIds)}`,
  );

  return lines.join("\n");
}

// ── Public API ──

/**
 * Computes a semantic hardware diff between `before` and `after` PCB layouts,
 * including component/net deltas, routing metrics, Fab-DFM readiness deltas,
 * and a PR-ready Markdown summary.
 */
export function computeSemanticHardwareDiff(
  before: PCBLayout,
  after: PCBLayout,
  options?: SemanticHardwareDiffOptions,
): SemanticHardwareDiff {
  const fabProfileId: FabProfileId = options?.fabProfileId ?? DEFAULT_FAB_PROFILE_ID;
  const moveEpsilonMm = options?.moveEpsilonMm ?? DEFAULT_MOVE_EPSILON_MM;

  // 1. Components diff
  const beforeComps = new Map<string, NetlistComponent>(before.netlist.components.map((comp) => [comp.name, comp]));
  const afterComps = new Map<string, NetlistComponent>(after.netlist.components.map((comp) => [comp.name, comp]));
  const { added: addedComponents, removed: removedComponents } = diffStringSets(
    new Set(beforeComps.keys()),
    new Set(afterComps.keys()),
  );

  const sharedCompNames = [...beforeComps.keys()].filter((name) => afterComps.has(name)).sort();
  const movedComponents: MovedComponentDelta[] = [];
  const changedFootprints: FootprintChangeDelta[] = [];

  for (const name of sharedCompNames) {
    const beforeComp = beforeComps.get(name);
    const afterComp = afterComps.get(name);
    if (beforeComp === undefined || afterComp === undefined) continue;

    if (beforeComp.placement !== null && afterComp.placement !== null) {
      const dxMm = afterComp.placement.x - beforeComp.placement.x;
      const dyMm = afterComp.placement.y - beforeComp.placement.y;
      const distanceMm = Math.hypot(dxMm, dyMm);
      if (distanceMm > moveEpsilonMm) {
        movedComponents.push({
          refDes: name,
          fromXMm: beforeComp.placement.x,
          fromYMm: beforeComp.placement.y,
          toXMm: afterComp.placement.x,
          toYMm: afterComp.placement.y,
          dxMm,
          dyMm,
          distanceMm,
        });
      }
    }

    const beforeFootprint = resolveComponentFootprint(before, beforeComp);
    const afterFootprint = resolveComponentFootprint(after, afterComp);
    if (beforeFootprint !== afterFootprint) {
      changedFootprints.push({
        refDes: name,
        beforeFootprint,
        afterFootprint,
      });
    }
  }

  // 2. Nets diff
  const beforeNets = new Map<string, Net>(before.netlist.nets.map((net) => [net.id, net]));
  const afterNets = new Map<string, Net>(after.netlist.nets.map((net) => [net.id, net]));
  const { added: addedNets, removed: removedNets } = diffStringSets(
    new Set(beforeNets.keys()),
    new Set(afterNets.keys()),
  );

  const sharedNetIds = [...beforeNets.keys()].filter((id) => afterNets.has(id)).sort();
  const modifiedNets: ModifiedNetDelta[] = [];

  for (const netId of sharedNetIds) {
    const beforeNet = beforeNets.get(netId);
    const afterNet = afterNets.get(netId);
    if (beforeNet === undefined || afterNet === undefined) continue;

    const beforePins = new Set(beforeNet.pins.map((pin) => pin.name));
    const afterPins = new Set(afterNet.pins.map((pin) => pin.name));
    const { added: addedPins, removed: removedPins } = diffStringSets(beforePins, afterPins);
    if (addedPins.length > 0 || removedPins.length > 0) {
      modifiedNets.push({
        netId,
        addedPins,
        removedPins,
      });
    }
  }

  // 3. Routing metrics diff
  const traceCountDelta = after.traces.length - before.traces.length;
  const viaCountDelta = after.vias.length - before.vias.length;
  const totalTraceLengthDeltaMm = computeTotalTraceLengthMm(after) - computeTotalTraceLengthMm(before);

  // 4. Fab-DFM delta
  const beforeDfm = runFabDfmAudit(before, { profileId: fabProfileId });
  const afterDfm = runFabDfmAudit(after, { profileId: fabProfileId });
  const { added: introducedRuleIds, removed: resolvedRuleIds } = diffStringSets(
    collectActionableDfmRules(beforeDfm),
    collectActionableDfmRules(afterDfm),
  );

  const dfmDelta: SemanticDfmDelta = {
    profileId: fabProfileId,
    beforeScore: beforeDfm.fabReadinessScore,
    afterScore: afterDfm.fabReadinessScore,
    scoreDelta: afterDfm.fabReadinessScore - beforeDfm.fabReadinessScore,
    beforeErrors: beforeDfm.errorCount,
    afterErrors: afterDfm.errorCount,
    resolvedRuleIds,
    introducedRuleIds,
  };

  const baseDiff: Omit<SemanticHardwareDiff, "markdownSummary"> = {
    addedComponents,
    removedComponents,
    movedComponents,
    changedFootprints,
    addedNets,
    removedNets,
    modifiedNets,
    traceCountDelta,
    viaCountDelta,
    totalTraceLengthDeltaMm,
    dfmDelta,
  };

  return {
    ...baseDiff,
    markdownSummary: buildMarkdownSummary(baseDiff),
  };
}
