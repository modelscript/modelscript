// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * NIST ASTM E3012 Unit Manufacturing Process (UMP) to GPSS Discrete-Event
 * Simulation Bridge.
 *
 * Uses structural typing (no dependency on `@modelscript/cad`) so `@modelscript/gpss`
 * stays decoupled while accepting `AstmE3012UmpResult` directly.
 */

export interface AstmE3012UmpLike {
  readonly programName?: string | undefined;
  readonly material?:
    | {
        readonly id?: string | undefined;
        readonly name?: string | undefined;
      }
    | undefined;
  readonly inputs?:
    | {
        readonly toolCount?: number | undefined;
      }
    | undefined;
  readonly transformations: {
    readonly maxToolWearFraction: number;
    readonly estimatedRaUm?: number | undefined;
    readonly peakCuttingPowerKw?: number | undefined;
  };
  readonly outputs: {
    readonly cycleTimeSec: number;
    readonly cuttingTimeSec?: number | undefined;
    readonly rapidTimeSec?: number | undefined;
    readonly totalEnergyKwh?: number | undefined;
    readonly scope2Co2Kg?: number | undefined;
  };
  readonly collisions?: readonly unknown[] | undefined;
}

export interface UmpGpssOptions {
  /** Number of parts in the production batch (`START` count, default: 100). */
  batchSize?: number | undefined;
  /** Number of parallel VMC machining cells (default: 1). */
  machineCount?: number | undefined;
  /** Mean part interarrival time in seconds (defaults to balanced cell pace). */
  interarrivalSec?: number | undefined;
  /** Tool-change downtime in seconds when Taylor wear triggers a replacement (default: 45). */
  toolChangeDowntimeSec?: number | undefined;
  /** Base scrap/rework risk probability per part in [0, 1] (default: 0.02). */
  scrapRiskFactor?: number | undefined;
}

export interface UmpGpssProjectionResult {
  readonly gpssCode: string;
  readonly expectedThroughputPartsPerHr: number;
  readonly expectedToolChangesPerBatch: number;
  readonly expectedScrapParts: number;
}

function sanitizeGpssModelName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+/, "");
  return cleaned.length > 0 ? cleaned : "UmpCncCell";
}

function fmtSec(val: number): string {
  return Math.max(0, val).toFixed(2);
}

/**
 * Projects an ASTM E3012 UMP evaluation into an executable GPSS discrete-event
 * manufacturing cell simulation (`VMC_CELL`) modeling cycle time, Taylor tool-wear
 * replacement downtime (`TEST`), and scrap/rework branching (`TRANSFER`).
 */
export function projectUmpToGpss(ump: AstmE3012UmpLike, options: UmpGpssOptions = {}): UmpGpssProjectionResult {
  const batchSize = Math.max(1, Math.round(options.batchSize ?? 100));
  const machineCount = Math.max(1, Math.round(options.machineCount ?? 1));
  const toolChangeDowntimeSec = Math.max(0, options.toolChangeDowntimeSec ?? 45);
  const scrapRiskFactor = Math.min(1, Math.max(0, options.scrapRiskFactor ?? 0.02));

  const cycleTimeSec = Math.max(0.1, ump.outputs.cycleTimeSec);
  const wearFraction = Math.max(0, ump.transformations.maxToolWearFraction);
  const toolChangeProb = Math.min(1, wearFraction);
  const expectedToolChangesPerBatch = Number((batchSize * wearFraction).toFixed(4));

  const collisionCount = ump.collisions?.length ?? 0;
  const scrapProb = Math.min(0.95, Math.max(0, scrapRiskFactor * (1 + wearFraction) + (collisionCount > 0 ? 0.05 : 0)));
  const expectedScrapParts = Number((batchSize * scrapProb).toFixed(4));

  const effectiveCycleSec = cycleTimeSec + wearFraction * toolChangeDowntimeSec;
  const interarrivalSec = Math.max(0.1, options.interarrivalSec ?? effectiveCycleSec / machineCount);

  const arrivalRatePerHr = 3600 / interarrivalSec;
  const cellCapacityPerHr = (3600 / effectiveCycleSec) * machineCount;
  const expectedThroughputPartsPerHr = Number(
    (Math.min(arrivalRatePerHr, cellCapacityPerHr) * (1 - scrapProb)).toFixed(4),
  );

  const interarrivalSpread = interarrivalSec * 0.1;
  const cycleSpread = cycleTimeSec * 0.05;
  const downtimeSpread = toolChangeDowntimeSec * 0.15;
  const modelName = sanitizeGpssModelName(ump.programName ?? "UmpCncCell");
  const materialLabel = ump.material?.name ?? ump.material?.id ?? "Alloy";

  const lines: string[] = [
    `* MODEL: ${modelName}_GPSS`,
    `* NIST ASTM E3012 UMP Discrete-Event Cell Simulation (${materialLabel})`,
    `* Cycle: ${cycleTimeSec.toFixed(2)}s | MaxToolWear: ${wearFraction.toFixed(4)} | Machines: ${machineCount}`,
    `VMC_BANK STORAGE ${machineCount}`,
    `      GENERATE ${fmtSec(interarrivalSec)},${fmtSec(interarrivalSpread)} ; Part arrival stream`,
    `      QUEUE    VMC_Q`,
    `      SEIZE    VMC_CELL`,
    `      DEPART   VMC_Q`,
    `      ADVANCE  ${fmtSec(cycleTimeSec)},${fmtSec(cycleSpread)} ; UMP machining cycle time`,
    `      TEST L   RN1,${toolChangeProb.toFixed(4)},SKIP_TOOL_CHG ; Taylor tool-wear trigger`,
    `      ADVANCE  ${fmtSec(toolChangeDowntimeSec)},${fmtSec(downtimeSpread)} ; Tool-change downtime`,
    `SKIP_TOOL_CHG RELEASE VMC_CELL`,
  ];

  if (scrapProb > 0) {
    const pScrap = Math.min(0.9999, Math.max(0.0001, scrapProb));
    lines.push(`      TRANSFER ${pScrap.toFixed(4)},GOOD_PART,SCRAP_PART ; Quality / scrap branching`);
    lines.push(`SCRAP_PART ADVANCE 15.00,3.00 ; Scrap disposition / rework`);
    lines.push(`      TERMINATE 1`);
    lines.push(`GOOD_PART TERMINATE 1`);
  } else {
    lines.push(`      TRANSFER ,GOOD_PART`);
    lines.push(`GOOD_PART TERMINATE 1`);
  }

  lines.push(`      START    ${batchSize}`);
  lines.push(`      END`);

  return {
    gpssCode: lines.join("\n") + "\n",
    expectedThroughputPartsPerHr,
    expectedToolChangesPerBatch,
    expectedScrapParts,
  };
}
