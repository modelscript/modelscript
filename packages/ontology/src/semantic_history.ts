// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Semantic Time-Travel & Regression Attribution.
 *
 * Tracks commit-indexed `VerificationVerdictInput` snapshots and answers regression-blame
 * queries (identifying the exact commit where an entity's safety margin degraded below
 * threshold or flipped to `violated`).
 */

import type { VerificationVerdictInput } from "./verification_feedback.js";

export interface SemanticHistorySnapshot {
  readonly commitSha: string;
  readonly timestampIso: string;
  readonly changedFiles: readonly string[];
  readonly verdicts: readonly VerificationVerdictInput[];
  readonly trigSha256?: string | undefined;
}

export interface MarginRegressionBlame {
  readonly entityIri: string;
  readonly found: boolean;
  readonly regressedAtCommit?: string | undefined;
  readonly timestampIso?: string | undefined;
  readonly previousMargin?: number | undefined;
  readonly newMargin?: number | undefined;
  readonly newStatus?: "verified" | "violated" | "unknown" | undefined;
  readonly suspectFiles: readonly string[];
}

export class SemanticHistoryLog {
  private readonly snapshots: SemanticHistorySnapshot[] = [];

  public appendSnapshot(snapshot: SemanticHistorySnapshot): void {
    this.snapshots.push(snapshot);
  }

  public getSnapshots(): readonly SemanticHistorySnapshot[] {
    return this.snapshots;
  }

  public serializeJsonl(): string {
    return this.snapshots.map((s) => JSON.stringify(s)).join("\n");
  }

  public static parseJsonl(jsonlText: string): SemanticHistoryLog {
    const log = new SemanticHistoryLog();
    for (const line of jsonlText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      log.appendSnapshot(JSON.parse(trimmed) as SemanticHistorySnapshot);
    }
    return log;
  }

  /**
   * Finds the first commit where `entityIri`'s safety margin dropped below `minMarginThreshold`
   * or its status transitioned to `"violated"`.
   */
  public blameMarginRegression(entityIri: string, minMarginThreshold = 0): MarginRegressionBlame {
    let previousMargin: number | undefined;
    let wasHealthy = true;

    for (const snap of this.snapshots) {
      const verdict = snap.verdicts.find((v) => v.entityIri === entityIri);
      if (!verdict) continue;

      const marginBreached = typeof verdict.safetyMargin === "number" && verdict.safetyMargin < minMarginThreshold;
      const statusViolated = verdict.status === "violated";

      if ((marginBreached || statusViolated) && wasHealthy) {
        return {
          entityIri,
          found: true,
          regressedAtCommit: snap.commitSha,
          timestampIso: snap.timestampIso,
          previousMargin,
          newMargin: verdict.safetyMargin,
          newStatus: verdict.status,
          suspectFiles: [...snap.changedFiles],
        };
      }

      if (typeof verdict.safetyMargin === "number") {
        previousMargin = verdict.safetyMargin;
      }
      wasHealthy = !marginBreached && !statusViolated;
    }

    return {
      entityIri,
      found: false,
      suspectFiles: [],
    };
  }
}
