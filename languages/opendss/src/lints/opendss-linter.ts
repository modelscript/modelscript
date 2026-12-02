// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/opendss — Pre-Flight Distribution Grid Linter (Codes M8401–M8415).
 */

import { OpenDssErrorCode } from "../errors.js";
import type { DssDeck, DssRange } from "../types.js";

export interface OpenDssDiagnostic {
  code: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  range: DssRange;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?:
    | Array<{
        message: string;
        uri?: string | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        line?: number | undefined;
        col?: number | undefined;
        endLine?: number | undefined;
        endCol?: number | undefined;
      }>
    | undefined;
}

const DEFAULT_DSS_RANGE: DssRange = { startLine: 1, startCol: 1, endLine: 1, endCol: 2 };

function ensureNonEmptyDssRange(range?: DssRange): DssRange {
  if (!range) return DEFAULT_DSS_RANGE;
  const startLine = Math.max(1, range.startLine);
  const startCol = Math.max(1, range.startCol);
  const endLine = Math.max(startLine, range.endLine);
  const endCol = endLine === startLine ? Math.max(startCol + 1, range.endCol) : Math.max(1, range.endCol);
  return { startLine, startCol, endLine, endCol };
}

function resolveDeckFallbackRange(deck: DssDeck): DssRange {
  const candidate =
    deck.circuit?.range ??
    deck.lines.values().next().value?.range ??
    deck.transformers.values().next().value?.range ??
    deck.loads.values().next().value?.range ??
    deck.pvSystems.values().next().value?.range ??
    deck.storages.values().next().value?.range ??
    deck.capacitors.values().next().value?.range;
  return ensureNonEmptyDssRange(candidate);
}

export function lintOpenDss(deck: DssDeck): OpenDssDiagnostic[] {
  const rawDiags: OpenDssDiagnostic[] = [];
  const pushDiag = (diag: OpenDssDiagnostic) => {
    rawDiags.push({ ...diag, range: ensureNonEmptyDssRange(diag.range) });
  };
  const diags = { push: pushDiag };

  // 1. M8405: Missing Circuit definition
  if (!deck.circuit) {
    diags.push({
      code: OpenDssErrorCode.MISSING_CIRCUIT_DEFINITION.code,
      rule: OpenDssErrorCode.MISSING_CIRCUIT_DEFINITION.rule,
      severity: OpenDssErrorCode.MISSING_CIRCUIT_DEFINITION.severity,
      message: OpenDssErrorCode.MISSING_CIRCUIT_DEFINITION.message(),
      range: resolveDeckFallbackRange(deck),
    });
  }

  // Collect all valid bus names and nominal phase counts / kVs from circuit, lines, and transformers
  const knownBuses = new Set<string>();
  const busPhases = new Map<string, number>();
  const busKv = new Map<string, number>();
  if (deck.circuit) {
    knownBuses.add(deck.circuit.bus1);
    busPhases.set(deck.circuit.bus1, deck.circuit.phases);
    busKv.set(deck.circuit.bus1, deck.circuit.baseKv);
  }
  for (const [, xfmr] of deck.transformers) {
    for (let i = 0; i < xfmr.buses.length; i++) {
      const b = xfmr.buses[i];
      if (!b) continue;
      knownBuses.add(b);
      if (!busPhases.has(b)) busPhases.set(b, xfmr.phases);
      const wKv = xfmr.kvs[i];
      if (wKv !== undefined && !busKv.has(b)) {
        busKv.set(b, wKv);
      }
    }
  }
  for (const [, line] of deck.lines) {
    knownBuses.add(line.bus1);
    knownBuses.add(line.bus2);
    if (!busPhases.has(line.bus1)) busPhases.set(line.bus1, line.phases);
    if (!busPhases.has(line.bus2)) busPhases.set(line.bus2, line.phases);
  }

  // 2. Check Line definitions
  for (const [, line] of deck.lines) {
    // M8407: Non-positive length
    if (line.length <= 0) {
      diags.push({
        code: OpenDssErrorCode.ZERO_OR_NEGATIVE_LINE_LENGTH.code,
        rule: OpenDssErrorCode.ZERO_OR_NEGATIVE_LINE_LENGTH.rule,
        severity: OpenDssErrorCode.ZERO_OR_NEGATIVE_LINE_LENGTH.severity,
        message: OpenDssErrorCode.ZERO_OR_NEGATIVE_LINE_LENGTH.message(line.name, line.length),
        range: line.range,
      });
    }

    // M8408: Missing line code
    if (line.lineCode && !deck.lineCodes.has(line.lineCode)) {
      diags.push({
        code: OpenDssErrorCode.MISSING_LINE_CODE.code,
        rule: OpenDssErrorCode.MISSING_LINE_CODE.rule,
        severity: OpenDssErrorCode.MISSING_LINE_CODE.severity,
        message: OpenDssErrorCode.MISSING_LINE_CODE.message(line.name, line.lineCode),
        range: line.range,
      });
    }

    // M8402: Phase count mismatch
    const b1Phases = busPhases.get(line.bus1);
    if (b1Phases !== undefined && line.phases !== b1Phases) {
      diags.push({
        code: OpenDssErrorCode.PHASE_COUNT_MISMATCH.code,
        rule: OpenDssErrorCode.PHASE_COUNT_MISMATCH.rule,
        severity: OpenDssErrorCode.PHASE_COUNT_MISMATCH.severity,
        message: OpenDssErrorCode.PHASE_COUNT_MISMATCH.message(line.name, line.phases, line.bus1, b1Phases),
        range: line.range,
      });
    }

    // M8412: Non-positive-definite line impedance matrix
    const lc = line.lineCode ? deck.lineCodes.get(line.lineCode) : undefined;
    const hasNonPositiveSeqR =
      (line.r1 !== undefined && line.r1 <= 0) ||
      (line.r0 !== undefined && line.r0 <= 0) ||
      (lc !== undefined && (lc.r1 <= 0 || (lc.r0 !== undefined && lc.r0 <= 0)));
    let hasNonPositiveRMatrix = false;
    if (line.rmatrix && line.rmatrix.length > 0) {
      for (let rIdx = 0; rIdx < line.rmatrix.length; rIdx++) {
        const row = line.rmatrix[rIdx];
        if (!row) continue;
        const diagVal = row[Math.min(rIdx, row.length - 1)];
        if (diagVal !== undefined && diagVal <= 0) {
          hasNonPositiveRMatrix = true;
          break;
        }
      }
    }
    if (hasNonPositiveSeqR || hasNonPositiveRMatrix) {
      diags.push({
        code: OpenDssErrorCode.NON_POSITIVE_DEFINITE_ZMATRIX.code,
        rule: OpenDssErrorCode.NON_POSITIVE_DEFINITE_ZMATRIX.rule,
        severity: OpenDssErrorCode.NON_POSITIVE_DEFINITE_ZMATRIX.severity,
        message: OpenDssErrorCode.NON_POSITIVE_DEFINITE_ZMATRIX.message(line.name),
        range: line.range,
      });
    }
  }

  // 3. Check Transformer definitions (M8409 & M8410)
  for (const [, xfmr] of deck.transformers) {
    if (xfmr.xhl !== undefined && xfmr.xhl <= 0) {
      diags.push({
        code: OpenDssErrorCode.TRANSFORMER_IMPEDANCE_ZERO.code,
        rule: OpenDssErrorCode.TRANSFORMER_IMPEDANCE_ZERO.rule,
        severity: OpenDssErrorCode.TRANSFORMER_IMPEDANCE_ZERO.severity,
        message: OpenDssErrorCode.TRANSFORMER_IMPEDANCE_ZERO.message(xfmr.name, xfmr.xhl),
        range: xfmr.range,
      });
    }

    for (let i = 0; i < xfmr.buses.length; i++) {
      const b = xfmr.buses[i];
      if (!b) continue;
      const wKv = xfmr.kvs[i];
      const expectedKv = busKv.get(b);
      if (
        wKv !== undefined &&
        expectedKv !== undefined &&
        Math.abs(wKv - expectedKv) / Math.max(1e-6, expectedKv) > 0.1
      ) {
        diags.push({
          code: OpenDssErrorCode.TRANSFORMER_VOLTAGE_MISMATCH.code,
          rule: OpenDssErrorCode.TRANSFORMER_VOLTAGE_MISMATCH.rule,
          severity: OpenDssErrorCode.TRANSFORMER_VOLTAGE_MISMATCH.severity,
          message: OpenDssErrorCode.TRANSFORMER_VOLTAGE_MISMATCH.message(xfmr.name, i + 1, wKv, expectedKv),
          range: xfmr.range,
        });
      }
    }
  }

  // 4. Check Load definitions
  for (const [, load] of deck.loads) {
    // M8401: Unconnected bus node
    if (!knownBuses.has(load.bus1)) {
      diags.push({
        code: OpenDssErrorCode.UNCONNECTED_BUS_NODE.code,
        rule: OpenDssErrorCode.UNCONNECTED_BUS_NODE.rule,
        severity: OpenDssErrorCode.UNCONNECTED_BUS_NODE.severity,
        message: OpenDssErrorCode.UNCONNECTED_BUS_NODE.message("Load", load.name, load.bus1),
        range: load.range,
      });
    }

    // M8406: Negative load power
    if (load.kw < 0) {
      diags.push({
        code: OpenDssErrorCode.NEGATIVE_LOAD_POWER.code,
        rule: OpenDssErrorCode.NEGATIVE_LOAD_POWER.rule,
        severity: OpenDssErrorCode.NEGATIVE_LOAD_POWER.severity,
        message: OpenDssErrorCode.NEGATIVE_LOAD_POWER.message(load.name, load.kw),
        range: load.range,
      });
    }

    // M8403: Load power factor out of range
    if (load.pf !== undefined && (Math.abs(load.pf) > 1.0 || load.pf === 0)) {
      diags.push({
        code: OpenDssErrorCode.LOAD_PF_OUT_OF_RANGE.code,
        rule: OpenDssErrorCode.LOAD_PF_OUT_OF_RANGE.rule,
        severity: OpenDssErrorCode.LOAD_PF_OUT_OF_RANGE.severity,
        message: OpenDssErrorCode.LOAD_PF_OUT_OF_RANGE.message(load.name, load.pf),
        range: load.range,
      });
    }
  }

  // 5. Check PV systems
  for (const [, pv] of deck.pvSystems) {
    if (!knownBuses.has(pv.bus1)) {
      diags.push({
        code: OpenDssErrorCode.UNCONNECTED_BUS_NODE.code,
        rule: OpenDssErrorCode.UNCONNECTED_BUS_NODE.rule,
        severity: OpenDssErrorCode.UNCONNECTED_BUS_NODE.severity,
        message: OpenDssErrorCode.UNCONNECTED_BUS_NODE.message("PVSystem", pv.name, pv.bus1),
        range: pv.range,
      });
    }
  }

  // 6. M8404: Reverse power hosting risk check
  let totalDerKw = 0;
  for (const [, pv] of deck.pvSystems) totalDerKw += pv.pmpp;
  for (const [, st] of deck.storages) totalDerKw += st.kwRated;

  for (const [, xfmr] of deck.transformers) {
    const kvaRating = xfmr.kvas[1] ?? xfmr.kvas[0] ?? 1000;
    if (totalDerKw > kvaRating) {
      diags.push({
        code: OpenDssErrorCode.REVERSE_POWER_HOSTING_RISK.code,
        rule: OpenDssErrorCode.REVERSE_POWER_HOSTING_RISK.rule,
        severity: OpenDssErrorCode.REVERSE_POWER_HOSTING_RISK.severity,
        message: OpenDssErrorCode.REVERSE_POWER_HOSTING_RISK.message(xfmr.name, totalDerKw, kvaRating),
        range: xfmr.range,
      });
    }
  }

  // 7. M8411: Isolated island with no slack bus or grid-forming inverter
  if (deck.circuit && knownBuses.size > 1) {
    const adj = new Map<string, Set<string>>();
    for (const b of knownBuses) adj.set(b, new Set());
    for (const [, line] of deck.lines) {
      adj.get(line.bus1)?.add(line.bus2);
      adj.get(line.bus2)?.add(line.bus1);
    }
    for (const [, xfmr] of deck.transformers) {
      const b0 = xfmr.buses[0];
      if (!b0) continue;
      for (let i = 1; i < xfmr.buses.length; i++) {
        const bi = xfmr.buses[i];
        if (!bi) continue;
        adj.get(b0)?.add(bi);
        adj.get(bi)?.add(b0);
      }
    }
    const visited = new Set<string>();
    const queue: string[] = [deck.circuit.bus1];
    visited.add(deck.circuit.bus1);
    for (const [, st] of deck.storages) {
      if (knownBuses.has(st.bus1) && !visited.has(st.bus1)) {
        visited.add(st.bus1);
        queue.push(st.bus1);
      }
    }
    while (queue.length > 0) {
      const curr = queue.shift();
      if (!curr) break;
      const neighbors = adj.get(curr);
      if (!neighbors) continue;
      for (const nb of neighbors) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    if (visited.size < knownBuses.size) {
      let islandRange: DssRange | undefined;
      for (const [, line] of deck.lines) {
        if (!visited.has(line.bus1) || !visited.has(line.bus2)) {
          islandRange = line.range;
          break;
        }
      }
      if (!islandRange) {
        for (const [, xfmr] of deck.transformers) {
          if (xfmr.buses.some((b) => !visited.has(b))) {
            islandRange = xfmr.range;
            break;
          }
        }
      }
      diags.push({
        code: OpenDssErrorCode.ISOLATED_ISLAND_NO_SLACK.code,
        rule: OpenDssErrorCode.ISOLATED_ISLAND_NO_SLACK.rule,
        severity: OpenDssErrorCode.ISOLATED_ISLAND_NO_SLACK.severity,
        message: OpenDssErrorCode.ISOLATED_ISLAND_NO_SLACK.message(),
        range: islandRange ?? resolveDeckFallbackRange(deck),
      });
    }
  }

  // 8. M8413: Capacitor bank kVAR rating exceeds feeder minimum load
  let totalLoadKvar = 0;
  for (const [, load] of deck.loads) {
    totalLoadKvar += load.kvar;
  }
  for (const [, cap] of deck.capacitors) {
    if (cap.kvar > totalLoadKvar) {
      diags.push({
        code: OpenDssErrorCode.CAPACITOR_OVERVOLTAGE_RISK.code,
        rule: OpenDssErrorCode.CAPACITOR_OVERVOLTAGE_RISK.rule,
        severity: OpenDssErrorCode.CAPACITOR_OVERVOLTAGE_RISK.severity,
        message: OpenDssErrorCode.CAPACITOR_OVERVOLTAGE_RISK.message(cap.name, cap.kvar, totalLoadKvar),
        range: cap.range,
      });
    }
  }

  return rawDiags;
}
