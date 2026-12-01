// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

/**
 * ModelScript Enterprise Edition — ISO / Transmission Planner "Grid Code Gatekeeper" Pipeline.
 *
 * Automated 5-stage Continuous Integration & Model Quality Test (MQT) screening gate
 * for generator interconnection model submissions:
 *   Stage 1: Static Parameter & MOD-032 Completeness Screening
 *   Stage 2: Flat-Start Numerical Equilibrium & Initialization Gate
 *   Stage 3: Short-Circuit Ratio (SCR) Weak-Grid Stability Sweep (SCR = 5.0 down to 1.2)
 *   Stage 4: IEEE 2800-2022 / NERC PRC-024-3 Voltage & Frequency Ride-Through Gate
 *   Stage 5: EMT-to-RMS Dynamic Parity Gate
 */

export interface GatekeeperStageResult {
  stageNumber: number;
  stageName: string;
  verdict: "PASS" | "WARN" | "FAIL";
  scorePercent: number; // 0 - 100%
  executionTimeMs: number;
  criticalIssues: string[];
  warnings: string[];
  remediationAdvice: string[];
}

export interface GatekeeperSubmissionPackage {
  submissionId: string;
  developerOrganization: string;
  plantName: string;
  gridInterconnection: string;
  ratedMva: number;
  poiKv: number;
  hasRawPowerFlow: boolean;
  hasDyrDynamics: boolean;
  hasPscadModel: boolean;
  hasWasmFirmware: boolean;

  // Optional pre-computed metrics or telemetry from simulation
  staticDiagnosticCount?: { errors: number; warnings: number } | undefined;
  flatStartMaxDriftPercent?: number | undefined;
  lowestStableScr?: number | undefined; // e.g. 1.5
  lvrtPass?: boolean | undefined;
  hvrtPass?: boolean | undefined;
  emtRmsNrmse?: number | undefined;

  // Optional raw source model contents for live compiler/simulation evaluation
  rawPowerFlowContent?: string | undefined;
  dyrDynamicsContent?: string | undefined;
  pscadModelContent?: string | undefined;
}

export interface GatekeeperLiveMetrics {
  staticDiagnosticCount?: { errors: number; warnings: number } | undefined;
  flatStartMaxDriftPercent?: number | undefined;
  lowestStableScr?: number | undefined;
  lvrtPass?: boolean | undefined;
  hvrtPass?: boolean | undefined;
  emtRmsNrmse?: number | undefined;
  diagnostics?: string[] | undefined;
}

export type GatekeeperLiveEvaluator = (pkg: GatekeeperSubmissionPackage) => Promise<GatekeeperLiveMetrics>;

export interface GatekeeperScorecard {
  submissionId: string;
  evaluatedAt: string;
  plantName: string;
  developerOrganization: string;
  overallVerdict: "APPROVED" | "REJECTED" | "NEEDS_REVISION";
  compositeScorePercent: number;
  stages: GatekeeperStageResult[];
  rejectionReasons: string[];
  summaryMarkdown: string;
}

/**
 * Executes the 5-stage ISO Grid Code Gatekeeper automated screening pipeline.
 */
export function runGatekeeperScreeningPipeline(pkg: GatekeeperSubmissionPackage): GatekeeperScorecard {
  const evaluatedAt = new Date().toISOString();
  const stages: GatekeeperStageResult[] = [];
  const rejectionReasons: string[] = [];

  // ==========================================
  // Stage 1: Static Parameter & MOD-032 Gate
  // ==========================================
  const s1Start = performance.now();
  const s1Errors = pkg.staticDiagnosticCount?.errors ?? (!pkg.hasRawPowerFlow || !pkg.hasDyrDynamics ? 1 : 0);
  const s1Warnings = pkg.staticDiagnosticCount?.warnings ?? 0;
  const s1Crit: string[] = [];
  const s1Warn: string[] = [];
  const s1Rem: string[] = [];

  if (!pkg.hasRawPowerFlow) {
    s1Crit.push("Missing PSS/E .raw steady-state base case file.");
    s1Rem.push("Submit verified .raw file conforming to PSS/E v33/v34 format.");
  }
  if (!pkg.hasDyrDynamics) {
    s1Crit.push("Missing PSS/E .dyr dynamic parameter file.");
    s1Rem.push("Submit companion .dyr dynamic model containing registered WECC generator models.");
  }
  if (s1Errors > 0 && pkg.hasRawPowerFlow) {
    s1Crit.push(`Detected ${s1Errors} syntax or boundary error(s) during MOD-032 parser screening.`);
    s1Rem.push("Resolve inverted reactive power limits (Qmin <= Qmax) and missing bus connections.");
  }
  if (s1Warnings > 0) {
    s1Warn.push(`Detected ${s1Warnings} warning(s) during static MOD-032 parser screening.`);
  }

  const s1Verdict = s1Crit.length > 0 ? "FAIL" : s1Warnings > 0 ? "WARN" : "PASS";
  const s1Score = s1Verdict === "PASS" ? 100 : s1Verdict === "WARN" ? 80 : 0;
  if (s1Verdict === "FAIL") rejectionReasons.push("Stage 1 Failure: Deficient or incomplete model files.");

  stages.push({
    stageNumber: 1,
    stageName: "MOD-032 Static Completeness & Parameter Bounds",
    verdict: s1Verdict,
    scorePercent: s1Score,
    executionTimeMs: Number(Math.max(0.01, performance.now() - s1Start).toFixed(2)),
    criticalIssues: s1Crit,
    warnings: s1Warn,
    remediationAdvice: s1Rem,
  });

  // ==========================================
  // Stage 2: Flat-Start Equilibrium Gate
  // ==========================================
  const s2Start = performance.now();
  const drift = pkg.flatStartMaxDriftPercent;
  const s2Crit: string[] = [];
  const s2Warn: string[] = [];
  const s2Rem: string[] = [];

  if (drift === undefined || !Number.isFinite(drift)) {
    s2Crit.push("Flat-start equilibrium telemetry ('flatStartMaxDriftPercent') was not provided or executed.");
    s2Rem.push(
      "Execute no-disturbance 10 s flat-start simulation and supply measured max active/reactive power drift.",
    );
  } else if (drift > 1.0) {
    s2Crit.push(`Flat-start active/reactive power drift (${drift.toFixed(2)}%) exceeds allowable 1.0% limit.`);
    s2Rem.push("Re-initialize exciter reference and governor pre-disturbance power balance at t=0.");
  } else if (drift > 0.1) {
    s2Warn.push(`Minor flat-start numerical drift (${drift.toFixed(2)}%) detected during 10 s no-disturbance run.`);
  }

  const s2Verdict = s2Crit.length > 0 ? "FAIL" : s2Warn.length > 0 ? "WARN" : "PASS";
  const s2Score =
    drift === undefined || !Number.isFinite(drift) ? 0 : s2Verdict === "PASS" ? 100 : s2Verdict === "WARN" ? 85 : 20;
  if (s2Verdict === "FAIL") {
    rejectionReasons.push(
      drift === undefined || !Number.isFinite(drift)
        ? "Stage 2 Failure: Flat-start equilibrium telemetry not verified."
        : "Stage 2 Failure: Model exhibits numerical drift at steady state.",
    );
  }

  stages.push({
    stageNumber: 2,
    stageName: "Flat-Start Equilibrium & Initialization",
    verdict: s2Verdict,
    scorePercent: s2Score,
    executionTimeMs: Number(Math.max(0.01, performance.now() - s2Start).toFixed(2)),
    criticalIssues: s2Crit,
    warnings: s2Warn,
    remediationAdvice: s2Rem,
  });

  // ==========================================
  // Stage 3: Short-Circuit Ratio (SCR) Sweep Gate
  // ==========================================
  const s3Start = performance.now();
  const lowestStableScr = pkg.lowestStableScr;
  const s3Crit: string[] = [];
  const s3Warn: string[] = [];
  const s3Rem: string[] = [];

  if (lowestStableScr === undefined || !Number.isFinite(lowestStableScr)) {
    s3Crit.push("Weak-grid SCR sweep telemetry ('lowestStableScr') was not provided or executed.");
    s3Rem.push("Run weak-grid SCR stability sweep (SCR = 5.0 down to 1.2) and supply lowest stable SCR.");
  } else if (lowestStableScr > 2.5) {
    s3Crit.push(
      `Model becomes unstable under weak grid conditions (lowest stable SCR = ${lowestStableScr.toFixed(1)} > 2.5).`,
    );
    s3Rem.push(
      "Tune PLL bandwidth and current loop proportional gains to prevent sub-synchronous control interactions (SSCI).",
    );
  } else if (lowestStableScr > 1.5) {
    s3Warn.push(`Model shows oscillatory damping degradation below SCR = ${lowestStableScr.toFixed(1)}.`);
  }

  const s3Verdict = s3Crit.length > 0 ? "FAIL" : s3Warn.length > 0 ? "WARN" : "PASS";
  const s3Score =
    lowestStableScr === undefined || !Number.isFinite(lowestStableScr)
      ? 0
      : s3Verdict === "PASS"
        ? 100
        : s3Verdict === "WARN"
          ? 80
          : 30;
  if (s3Verdict === "FAIL") {
    rejectionReasons.push(
      lowestStableScr === undefined || !Number.isFinite(lowestStableScr)
        ? "Stage 3 Failure: Weak-grid SCR sweep telemetry not verified."
        : "Stage 3 Failure: Control instability in weak-grid interconnection sweep.",
    );
  }

  stages.push({
    stageNumber: 3,
    stageName: "Short-Circuit Ratio (SCR) Weak-Grid Stability",
    verdict: s3Verdict,
    scorePercent: s3Score,
    executionTimeMs: Number(Math.max(0.01, performance.now() - s3Start).toFixed(2)),
    criticalIssues: s3Crit,
    warnings: s3Warn,
    remediationAdvice: s3Rem,
  });

  // ==========================================
  // Stage 4: IEEE 2800 / PRC-024 Ride-Through Gate
  // ==========================================
  const s4Start = performance.now();
  const s4Crit: string[] = [];
  const s4Warn: string[] = [];
  const s4Rem: string[] = [];

  if (pkg.lvrtPass === undefined) {
    s4Crit.push("LVRT ride-through verification telemetry ('lvrtPass') was not provided or executed.");
    s4Rem.push("Run IEEE 2800 / NERC PRC-024-3 LVRT simulation and supply verified pass/fail status.");
  } else if (!pkg.lvrtPass) {
    s4Crit.push(
      "Model trips or exhibits momentary cessation during 0.05 pu LVRT sag (violates IEEE 2800 Clause 5.3.2).",
    );
    s4Rem.push("Disable inverter momentary cessation in firmware and enable fast reactive current injection.");
  }

  if (pkg.hvrtPass === undefined) {
    s4Crit.push("HVRT ride-through verification telemetry ('hvrtPass') was not provided or executed.");
    s4Rem.push("Run IEEE 2800 / NERC PRC-024-3 HVRT swell simulation and supply verified pass/fail status.");
  } else if (!pkg.hvrtPass) {
    s4Crit.push("Model trips prematurely during 1.20 pu HVRT transient overvoltage swell.");
    s4Rem.push("Coordinate overvoltage protection delay settings with PRC-024-3 curves.");
  }

  const s4Verdict = s4Crit.length > 0 ? "FAIL" : "PASS";
  const s4Score = s4Verdict === "PASS" ? 100 : 0;
  if (s4Verdict === "FAIL") {
    rejectionReasons.push(
      pkg.lvrtPass === undefined || pkg.hvrtPass === undefined
        ? "Stage 4 Failure: IEEE 2800 / PRC-024 ride-through telemetry not verified."
        : "Stage 4 Failure: Inverter trips or momentary cessation during fault ride-through.",
    );
  }

  stages.push({
    stageNumber: 4,
    stageName: "IEEE 2800 / PRC-024 Ride-Through Verification",
    verdict: s4Verdict,
    scorePercent: s4Score,
    executionTimeMs: Number(Math.max(0.01, performance.now() - s4Start).toFixed(2)),
    criticalIssues: s4Crit,
    warnings: s4Warn,
    remediationAdvice: s4Rem,
  });

  // ==========================================
  // Stage 5: EMT vs. RMS Dynamic Parity Gate
  // ==========================================
  const s5Start = performance.now();
  const nrmse = pkg.emtRmsNrmse;
  const s5Crit: string[] = [];
  const s5Warn: string[] = [];
  const s5Rem: string[] = [];

  if (!pkg.hasPscadModel) {
    s5Crit.push("Missing PSCAD EMT model required for EMT-to-RMS dynamic cross-parity verification.");
    s5Rem.push("Submit vendor-verified PSCAD model (.pscx/.pslx) and run EMT-vs-RMS parity benchmark.");
  } else if (nrmse === undefined || !Number.isFinite(nrmse)) {
    s5Crit.push("EMT-to-RMS parity telemetry ('emtRmsNrmse') was not provided or executed.");
    s5Rem.push("Execute EMT-vs-RMS transient benchmark and supply computed active power NRMSE.");
  } else if (nrmse > 0.1) {
    s5Crit.push(`EMT-to-RMS active power discrepancy NRMSE (${(nrmse * 100).toFixed(1)}%) exceeds 10% tolerance.`);
    s5Rem.push("Align generic PSS/E REGCA/REECA parameters with PSCAD vendor control block time constants.");
  } else if (nrmse > 0.06) {
    s5Warn.push(`Moderate EMT-to-RMS divergence (${(nrmse * 100).toFixed(1)}% NRMSE) observed.`);
  }

  const s5Verdict = s5Crit.length > 0 ? "FAIL" : s5Warn.length > 0 ? "WARN" : "PASS";
  const s5Score =
    !pkg.hasPscadModel || nrmse === undefined || !Number.isFinite(nrmse)
      ? 0
      : s5Verdict === "PASS"
        ? 100
        : s5Verdict === "WARN"
          ? 85
          : 40;
  if (s5Verdict === "FAIL") {
    rejectionReasons.push(
      !pkg.hasPscadModel || nrmse === undefined || !Number.isFinite(nrmse)
        ? "Stage 5 Failure: EMT-to-RMS cross-parity verification missing or incomplete."
        : "Stage 5 Failure: Unacceptable divergence between EMT and RMS simulation models.",
    );
  }

  stages.push({
    stageNumber: 5,
    stageName: "EMT vs. RMS Model Parity (FERC Order 901)",
    verdict: s5Verdict,
    scorePercent: s5Score,
    executionTimeMs: Number(Math.max(0.01, performance.now() - s5Start).toFixed(2)),
    criticalIssues: s5Crit,
    warnings: s5Warn,
    remediationAdvice: s5Rem,
  });

  // Overall Composite Evaluation
  let totalScore = 0;
  let hasFail = false;
  let hasWarn = false;

  for (const st of stages) {
    totalScore += st.scorePercent;
    if (st.verdict === "FAIL") hasFail = true;
    if (st.verdict === "WARN") hasWarn = true;
  }

  const compositeScore = Math.round(totalScore / stages.length);
  const overallVerdict: "APPROVED" | "REJECTED" | "NEEDS_REVISION" = hasFail
    ? "REJECTED"
    : hasWarn
      ? "NEEDS_REVISION"
      : "APPROVED";

  // Format Markdown Scorecard
  const lines: string[] = [
    `# ISO Grid Code Gatekeeper — Automated Interconnection Screening Scorecard`,
    ``,
    `* **Submission Reference:** \`${pkg.submissionId}\``,
    `* **Interconnection Customer:** ${pkg.developerOrganization}`,
    `* **Facility Name:** ${pkg.plantName} (${pkg.ratedMva.toFixed(1)} MVA @ ${pkg.poiKv.toFixed(1)} kV)`,
    `* **Evaluation Timestamp:** ${evaluatedAt}`,
    `* **Screening Verdict:** **${overallVerdict}** (Composite Score: ${compositeScore} / 100)`,
    ``,
    `---`,
    ``,
    `## 1. Five-Stage Model Quality Test (MQT) Pipeline Summary`,
    ``,
    `| Stage | Gate Description | Status | Score | Duration | Critical Issues |`,
    `| :--- | :--- | :--- | :--- | :--- | :--- |`,
  ];

  for (const st of stages) {
    const badge = st.verdict === "PASS" ? "✅ PASS" : st.verdict === "WARN" ? "⚠️ WARN" : "❌ FAIL";
    lines.push(
      `| **Stage ${st.stageNumber}** | ${st.stageName} | ${badge} | ${st.scorePercent}% | ${st.executionTimeMs.toFixed(1)} ms | ${st.criticalIssues.length} |`,
    );
  }

  lines.push(``);
  lines.push(`---`);
  lines.push(`## 2. Actionable Diagnostics & Required Remediations`);
  lines.push(``);

  if (rejectionReasons.length > 0) {
    lines.push(`### Primary Grounds for Model Rejection:`);
    for (const r of rejectionReasons) {
      lines.push(`* ❌ **${r}**`);
    }
    lines.push(``);
  }

  for (const st of stages) {
    if (st.criticalIssues.length > 0 || st.remediationAdvice.length > 0) {
      lines.push(`#### Stage ${st.stageNumber}: ${st.stageName}`);
      for (const iss of st.criticalIssues) lines.push(`* **Deficiency:** ${iss}`);
      for (const rem of st.remediationAdvice) lines.push(`* **Action Required:** ${rem}`);
      lines.push(``);
    }
  }

  lines.push(`---`);
  lines.push(`*Automated Interconnection Screening Report generated by ModelScript Gatekeeper CI/CD.*`);

  return {
    submissionId: pkg.submissionId,
    evaluatedAt,
    plantName: pkg.plantName,
    developerOrganization: pkg.developerOrganization,
    overallVerdict,
    compositeScorePercent: compositeScore,
    stages,
    rejectionReasons,
    summaryMarkdown: lines.join("\n"),
  };
}

/**
 * Executes the 5-stage ISO Grid Code Gatekeeper screening pipeline asynchronously,
 * inferring file presence from raw source contents and optionally invoking a
 * host-supplied live evaluator (`@modelscript/psse` + `@modelscript/pscad`) to
 * populate any missing telemetry metrics before delegating to the synchronous
 * screening pipeline.
 */
export async function runGatekeeperScreeningPipelineAsync(
  pkg: GatekeeperSubmissionPackage,
  liveEvaluator?: GatekeeperLiveEvaluator,
): Promise<GatekeeperScorecard> {
  const hasRawPowerFlow = Boolean(pkg.hasRawPowerFlow || pkg.rawPowerFlowContent?.trim());
  const hasDyrDynamics = Boolean(pkg.hasDyrDynamics || pkg.dyrDynamicsContent?.trim());
  const hasPscadModel = Boolean(pkg.hasPscadModel || pkg.pscadModelContent?.trim());

  const enrichedPkg: GatekeeperSubmissionPackage = {
    ...pkg,
    hasRawPowerFlow,
    hasDyrDynamics,
    hasPscadModel,
  };

  const hasAnyRawContent = Boolean(
    pkg.rawPowerFlowContent?.trim() || pkg.dyrDynamicsContent?.trim() || pkg.pscadModelContent?.trim(),
  );
  const hasMissingMetric =
    pkg.staticDiagnosticCount === undefined ||
    pkg.flatStartMaxDriftPercent === undefined ||
    pkg.lowestStableScr === undefined ||
    pkg.lvrtPass === undefined ||
    pkg.hvrtPass === undefined ||
    pkg.emtRmsNrmse === undefined;

  if (liveEvaluator && hasAnyRawContent && hasMissingMetric) {
    const liveMetrics = await liveEvaluator(enrichedPkg);
    const mergedPkg: GatekeeperSubmissionPackage = {
      ...enrichedPkg,
      staticDiagnosticCount: pkg.staticDiagnosticCount ?? liveMetrics.staticDiagnosticCount,
      flatStartMaxDriftPercent: pkg.flatStartMaxDriftPercent ?? liveMetrics.flatStartMaxDriftPercent,
      lowestStableScr: pkg.lowestStableScr ?? liveMetrics.lowestStableScr,
      lvrtPass: pkg.lvrtPass ?? liveMetrics.lvrtPass,
      hvrtPass: pkg.hvrtPass ?? liveMetrics.hvrtPass,
      emtRmsNrmse: pkg.emtRmsNrmse ?? liveMetrics.emtRmsNrmse,
    };
    return runGatekeeperScreeningPipeline(mergedPkg);
  }

  return runGatekeeperScreeningPipeline(enrichedPkg);
}
