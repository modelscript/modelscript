// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ISA-18.2 Alarm Lifecycle Engine + Signal Temporal Logic (STL) Predictive Alarming
 * + Topological Causal Alarm Flood Collapse.
 */

import { StlMonitor, type StlFormula, type TrajectoryTrace } from "@modelscript/runtime";
import type { CausalAlarmCluster, ElectricTopologyModel, Isa182AlarmPriority, Isa182AlarmRecord } from "../types.js";

export interface RaiseAlarmInput {
  alarmId: string;
  tagId: string;
  busId?: string | undefined;
  deviceId?: string | undefined;
  priority: Isa182AlarmPriority;
  message: string;
  timestampMs?: number | undefined;
  onDelayMs?: number | undefined;
  stlRobustnessMargin?: number | undefined;
  predictedViolationSec?: number | undefined;
}

export class Isa182AlarmEngine {
  private readonly alarms = new Map<string, Isa182AlarmRecord>();
  private readonly pendingOnDelaySince = new Map<string, number>();

  public raiseAlarm(input: RaiseAlarmInput): Isa182AlarmRecord | null {
    const now = input.timestampMs ?? Date.now();
    const existing = this.alarms.get(input.alarmId);

    if (existing && (existing.state === "SHELVED" || existing.state === "OUT_OF_SERVICE")) {
      return existing;
    }

    // Chattering / fleeting filter via on-delay timer
    if (input.onDelayMs && input.onDelayMs > 0 && (!existing || existing.state === "NORMAL")) {
      const firstSeen = this.pendingOnDelaySince.get(input.alarmId);
      if (firstSeen === undefined) {
        this.pendingOnDelaySince.set(input.alarmId, now);
        return null;
      }
      if (now - firstSeen < input.onDelayMs) {
        return null;
      }
      this.pendingOnDelaySince.delete(input.alarmId);
    }

    if (existing && (existing.state === "UNACK_ACTIVE" || existing.state === "ACK_ACTIVE")) {
      existing.stlRobustnessMargin = input.stlRobustnessMargin;
      existing.predictedViolationSec = input.predictedViolationSec;
      return existing;
    }

    const record: Isa182AlarmRecord = {
      alarmId: input.alarmId,
      tagId: input.tagId,
      busId: input.busId,
      deviceId: input.deviceId,
      priority: input.priority,
      state: "UNACK_ACTIVE",
      message: input.message,
      raisedAtMs: now,
      stlRobustnessMargin: input.stlRobustnessMargin,
      predictedViolationSec: input.predictedViolationSec,
    };
    this.alarms.set(input.alarmId, record);
    return record;
  }

  public clearAlarm(alarmId: string, timestampMs: number = Date.now()): Isa182AlarmRecord | undefined {
    this.pendingOnDelaySince.delete(alarmId);
    const rec = this.alarms.get(alarmId);
    if (!rec) return undefined;
    rec.clearedAtMs = timestampMs;
    if (rec.state === "UNACK_ACTIVE") {
      rec.state = "UNACK_CLEARED";
    } else if (rec.state === "ACK_ACTIVE" || rec.state === "SUPPRESSED") {
      rec.state = "NORMAL";
    }
    return rec;
  }

  public acknowledge(
    alarmId: string,
    operatorId: string,
    timestampMs: number = Date.now(),
  ): Isa182AlarmRecord | undefined {
    const rec = this.alarms.get(alarmId);
    if (!rec) return undefined;
    rec.ackedAtMs = timestampMs;
    rec.ackedBy = operatorId;
    if (rec.state === "UNACK_ACTIVE") {
      rec.state = "ACK_ACTIVE";
    } else if (rec.state === "UNACK_CLEARED") {
      rec.state = "NORMAL";
    }
    return rec;
  }

  public shelve(
    alarmId: string,
    reason: string,
    durationMs: number,
    nowMs: number = Date.now(),
  ): Isa182AlarmRecord | undefined {
    const rec = this.alarms.get(alarmId);
    if (!rec) return undefined;
    if (!reason.trim()) {
      throw new Error("ISA-18.2 shelving requires a mandatory operator reason.");
    }
    rec.state = "SHELVED";
    rec.shelveReason = reason;
    rec.shelvedUntilMs = nowMs + durationMs;
    return rec;
  }

  public tickShelvedExpirations(nowMs: number = Date.now()): void {
    for (const rec of this.alarms.values()) {
      if (rec.state === "SHELVED" && rec.shelvedUntilMs !== undefined && nowMs >= rec.shelvedUntilMs) {
        rec.state = rec.clearedAtMs ? "NORMAL" : "UNACK_ACTIVE";
        rec.shelvedUntilMs = undefined;
      }
    }
  }

  public getAlarm(alarmId: string): Isa182AlarmRecord | undefined {
    return this.alarms.get(alarmId);
  }

  public listActiveAlarms(): Isa182AlarmRecord[] {
    return Array.from(this.alarms.values()).filter((a) => a.state !== "NORMAL");
  }

  /**
   * Evaluates a twin forecast trajectory against an STL safety formula and raises a predictive
   * alarm with quantitative robustness margin & estimated time-to-violation.
   */
  public evaluatePredictiveStlAlarm(
    alarmId: string,
    tagId: string,
    formula: StlFormula,
    forecastTrace: TrajectoryTrace,
    options?: {
      busId?: string | undefined;
      priority?: Isa182AlarmPriority | undefined;
      earlyWarningMargin?: number | undefined;
    },
  ): { robustness: number; alarm: Isa182AlarmRecord | null } {
    const evalRes = StlMonitor.evaluate(formula, forecastTrace);
    const margin = options?.earlyWarningMargin ?? 0;

    if (!evalRes.isSatisfied || evalRes.worstRobustness < margin) {
      const t0 = forecastTrace.time[0] ?? 0;
      const pointEval = formula.kind === "always" ? StlMonitor.evaluate(formula.child, forecastTrace) : evalRes;
      const violationTime = pointEval.violationIntervals[0]?.[0] ?? pointEval.timeOfWorstViolation ?? t0;
      const etaSec = Math.max(0, violationTime - t0);
      const alarm = this.raiseAlarm({
        alarmId,
        tagId,
        busId: options?.busId,
        priority: !evalRes.isSatisfied ? (options?.priority ?? "HIGH") : "MEDIUM",
        message: !evalRes.isSatisfied
          ? `STL Predictive Safety Violation in ${etaSec.toFixed(1)}s (worst robustness=${evalRes.worstRobustness.toFixed(4)})`
          : `STL Safety Margin Low (robustness=${evalRes.worstRobustness.toFixed(4)} < ${margin})`,
        stlRobustnessMargin: evalRes.worstRobustness,
        predictedViolationSec: etaSec,
      });
      return { robustness: evalRes.worstRobustness, alarm };
    }

    this.clearAlarm(alarmId);
    return { robustness: evalRes.worstRobustness, alarm: null };
  }
}

/**
 * Collapses cascading symptomatic alarms into topological root-cause clusters
 * (e.g. upstream slack/source bus or breaker trip causing dozens of downstream under-voltage alarms).
 */
export function collapseAlarmFlood(
  alarms: readonly Isa182AlarmRecord[],
  topology: ElectricTopologyModel,
): CausalAlarmCluster[] {
  const active = alarms.filter((a) => a.state === "UNACK_ACTIVE" || a.state === "ACK_ACTIVE");
  if (active.length === 0) return [];

  // Build directed downstream adjacency starting from slack/generator buses
  const adj = new Map<string, Set<string>>();
  for (const br of topology.branches) {
    let s = adj.get(br.fromBusId);
    if (!s) {
      s = new Set();
      adj.set(br.fromBusId, s);
    }
    s.add(br.toBusId);
  }
  for (const sw of topology.breakers) {
    let s = adj.get(sw.fromBusId);
    if (!s) {
      s = new Set();
      adj.set(sw.fromBusId, s);
    }
    s.add(sw.toBusId);
  }

  const reachableDownstream = (startBusId: string): Set<string> => {
    const visited = new Set<string>();
    const q = [startBusId];
    while (q.length > 0) {
      const cur = q.shift()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) q.push(nxt);
      }
    }
    visited.delete(startBusId);
    return visited;
  };

  // Sort candidate root causes: CRITICAL first, then earliest raisedAtMs
  const prioRank: Record<Isa182AlarmPriority, number> = {
    CRITICAL: 0,
    HIGH: 1,
    MEDIUM: 2,
    LOW: 3,
    DIAGNOSTIC: 4,
  };
  const sorted = [...active].sort((a, b) => prioRank[a.priority] - prioRank[b.priority] || a.raisedAtMs - b.raisedAtMs);

  const claimed = new Set<string>();
  const clusters: CausalAlarmCluster[] = [];

  for (const root of sorted) {
    if (claimed.has(root.alarmId)) continue;
    claimed.add(root.alarmId);
    root.isRootCause = true;

    const downstreamBuses = root.busId ? reachableDownstream(root.busId) : new Set<string>();
    const children: string[] = [];

    for (const other of sorted) {
      if (claimed.has(other.alarmId)) continue;
      if (other.busId && (downstreamBuses.has(other.busId) || other.busId === root.busId)) {
        claimed.add(other.alarmId);
        other.state = "SUPPRESSED";
        other.suppressedByAlarmId = root.alarmId;
        children.push(other.alarmId);
      }
    }

    clusters.push({
      rootCauseAlarmId: root.alarmId,
      rootCauseBusId: root.busId,
      rootCauseMessage: root.message,
      suppressedChildAlarmIds: children,
      totalCollapsedCount: 1 + children.length,
      explanation:
        children.length > 0
          ? `Collapsed ${children.length} downstream symptomatic alarms under root-cause '${root.alarmId}' (${root.busId ?? "system"}).`
          : `Standalone root-cause alarm '${root.alarmId}'.`,
    });
  }

  return clusters;
}
