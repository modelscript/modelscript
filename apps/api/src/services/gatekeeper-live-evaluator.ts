// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Live Power Grid ISO Gatekeeper Evaluator (`@modelscript/psse` + `@modelscript/pscad`).
 *
 * Parses and evaluates submitted `.raw`, `.dyr`, and `.pscx` models in-process to populate
 * the 5-stage Grid Code Gatekeeper screening telemetry without coupling `@modelscript/ee`
 * directly to the AGPL language packages.
 */

import type { EmtNetlist, PscadDiagnostic, PscxProject } from "@modelscript/pscad";
import type { PowerFlowSolution, PsseCase, PsseDiagnostic, PsseDyrCase } from "@modelscript/psse";

export interface LiveGatekeeperSubmission {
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
  staticDiagnosticCount?: { errors: number; warnings: number } | undefined;
  flatStartMaxDriftPercent?: number | undefined;
  lowestStableScr?: number | undefined;
  lvrtPass?: boolean | undefined;
  hvrtPass?: boolean | undefined;
  emtRmsNrmse?: number | undefined;
  rawPowerFlowContent?: string | undefined;
  dyrDynamicsContent?: string | undefined;
  pscadModelContent?: string | undefined;
}

export interface LiveGatekeeperMetrics {
  staticDiagnosticCount?: { errors: number; warnings: number } | undefined;
  flatStartMaxDriftPercent?: number | undefined;
  lowestStableScr?: number | undefined;
  lvrtPass?: boolean | undefined;
  hvrtPass?: boolean | undefined;
  emtRmsNrmse?: number | undefined;
  diagnostics?: string[] | undefined;
}

export type LiveGatekeeperEvaluator = (pkg: LiveGatekeeperSubmission) => Promise<LiveGatekeeperMetrics>;

type PsseModule = typeof import("@modelscript/psse");
type PscadModule = typeof import("@modelscript/pscad");

const MAX_DIAGNOSTICS = 50;
const SCR_SWEEP_LEVELS = [5.0, 3.5, 2.5, 2.0, 1.5, 1.2] as const;

function pushDiagnostic(diagnostics: string[], entry: string): void {
  if (diagnostics.length < MAX_DIAGNOSTICS) {
    diagnostics.push(entry);
  }
}

function selectTargetIbrBus(psseCase: PsseCase, dyrCase: PsseDyrCase | undefined, poiKv: number): number | undefined {
  if (dyrCase) {
    for (const rec of dyrCase.records) {
      const m = rec.model.toUpperCase();
      if (
        (m.startsWith("REGC") ||
          m.startsWith("REEC") ||
          m.startsWith("REPC") ||
          m.startsWith("WT") ||
          m.startsWith("REGFM")) &&
        psseCase.buses.has(rec.ibus)
      ) {
        return rec.ibus;
      }
    }
  }

  let fallbackGenBus: number | undefined;
  for (const g of psseCase.generators) {
    if (g.stat === 0) continue;
    const bus = psseCase.buses.get(g.i);
    if (!bus || bus.ide === 4) continue;
    if (bus.ide !== 3) {
      const upperName = bus.name.toUpperCase();
      if (
        upperName.includes("IBR") ||
        upperName.includes("SOLAR") ||
        upperName.includes("WIND") ||
        upperName.includes("BESS")
      ) {
        return bus.i;
      }
      if (poiKv > 0 && Math.abs(bus.baseKv - poiKv) / poiKv < 0.05) {
        return bus.i;
      }
      fallbackGenBus ??= bus.i;
    }
  }

  if (fallbackGenBus !== undefined) return fallbackGenBus;
  return psseCase.generators.find((g) => g.stat !== 0)?.i;
}

function selectPoiBusForEquivalence(psseCase: PsseCase, poiKv: number): number | undefined {
  let bestBus: number | undefined;
  let bestDiff = Infinity;
  for (const bus of psseCase.buses.values()) {
    if (bus.ide === 4) continue;
    const upperName = bus.name.toUpperCase();
    if (upperName.includes("POI") && poiKv > 0 && Math.abs(bus.baseKv - poiKv) / poiKv < 0.1) {
      return bus.i;
    }
    const diff = poiKv > 0 ? Math.abs(bus.baseKv - poiKv) : 0;
    if (diff < bestDiff) {
      bestDiff = diff;
      bestBus = bus.i;
    }
  }
  return bestBus;
}

function cloneCaseWithScaledTargetImpedance(psseCase: PsseCase, targetBusId: number, scale: number): PsseCase {
  return {
    ...psseCase,
    buses: new Map(Array.from(psseCase.buses.entries()).map(([k, v]) => [k, { ...v }])),
    loads: psseCase.loads.map((l) => ({ ...l })),
    fixedShunts: psseCase.fixedShunts.map((s) => ({ ...s })),
    generators: psseCase.generators.map((g) => ({ ...g })),
    switchedShunts: psseCase.switchedShunts.map((s) => ({ ...s })),
    branches: psseCase.branches.map((br) => {
      if (br.st !== 0 && (br.i === targetBusId || Math.abs(br.j) === targetBusId)) {
        return { ...br, r: br.r * scale, x: br.x * scale };
      }
      return { ...br };
    }),
    transformers: psseCase.transformers.map((xf) => {
      if (xf.stat !== 0 && (xf.i === targetBusId || xf.j === targetBusId || xf.k === targetBusId)) {
        return { ...xf, r12: xf.r12 * scale, x12: xf.x12 * scale };
      }
      return { ...xf };
    }),
  };
}

function computeFlatStartDriftPercent(
  psse: PsseModule,
  psseCase: PsseCase,
  dyrCase: PsseDyrCase | undefined,
  pf: PowerFlowSolution,
  diagnostics: string[],
): number {
  if (!pf.converged) {
    pushDiagnostic(
      diagnostics,
      `[PF] AC power flow failed to converge (maxMismatch=${pf.maxMismatchPu.toExponential(2)} pu).`,
    );
    return Number(Math.min(100, Math.max(5.0, pf.maxMismatchPu * 100)).toFixed(4));
  }

  let maxDriftPct = Math.min(0.5, pf.maxMismatchPu * 100);
  if (!dyrCase || dyrCase.records.length === 0) {
    return Number(maxDriftPct.toFixed(4));
  }

  const initDiags = psse.verifyTrueSteadyStateInit(psseCase);
  if (initDiags.length > 0) {
    maxDriftPct = Math.max(maxDriftPct, 2.5);
    for (const d of initDiags) {
      pushDiagnostic(diagnostics, `[${d.code}] ${d.message}`);
    }
  }

  try {
    const f0 = psseCase.header.basfrq > 0 ? psseCase.header.basfrq : 60.0;
    const sim = psse.simulatePsseTransient(psseCase, {
      stopTime: 2.0,
      timeStep: 0.02,
      faultStartSec: 999,
      faultClearSec: 999,
      dyr: dyrCase,
      useWasmStdLib: true,
    });

    if (!sim.summary.stable) {
      pushDiagnostic(diagnostics, "[FLAT_START] No-disturbance dynamic simulation became unstable.");
      return Number(Math.max(maxDriftPct, 5.0).toFixed(4));
    }

    const freqDriftPct = (sim.summary.maxFreqDeviationHz / f0) * 100;
    maxDriftPct = Math.max(maxDriftPct, freqDriftPct);

    for (const [key, series] of Object.entries(sim.variables)) {
      if (!key.endsWith("_Vm") || series.length < 2) continue;
      const v0 = series[0] ?? 1.0;
      const denom = Math.max(0.1, Math.abs(v0));
      for (let i = 1; i < series.length; i++) {
        const val = series[i];
        if (val === undefined || !Number.isFinite(val)) {
          return Number(Math.max(maxDriftPct, 10.0).toFixed(4));
        }
        const pct = (Math.abs(val - v0) / denom) * 100;
        if (pct > maxDriftPct) maxDriftPct = pct;
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    pushDiagnostic(diagnostics, `[FLAT_START] Transient initialization failed: ${msg}`);
    maxDriftPct = Math.max(maxDriftPct, 5.0);
  }

  return Number(maxDriftPct.toFixed(4));
}

function evaluateLowestStableScr(
  psse: PsseModule | undefined,
  psseCase: PsseCase | undefined,
  dyrCase: PsseDyrCase | undefined,
  pf: PowerFlowSolution | undefined,
  ratedMva: number,
  pscad: PscadModule | undefined,
  emtNetlist: EmtNetlist | undefined,
  diagnostics: string[],
): number | undefined {
  if (psse && psseCase && psseCase.buses.size >= 2) {
    if (!pf?.converged) {
      return 5.0;
    }

    const sbase = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;
    const targetBusId = selectTargetIbrBus(psseCase, dyrCase, 0);
    if (targetBusId === undefined) {
      return 1.5;
    }

    const genAtBus = psseCase.generators.find((g) => g.i === targetBusId && g.stat !== 0);
    const plantMva = Math.max(1.0, ratedMva > 0 ? ratedMva : (genAtBus?.mbase ?? sbase));
    const hasIncidentLine =
      psseCase.branches.some((b) => b.st !== 0 && (b.i === targetBusId || Math.abs(b.j) === targetBusId)) ||
      psseCase.transformers.some(
        (t) => t.stat !== 0 && (t.i === targetBusId || t.j === targetBusId || t.k === targetBusId),
      );

    if (!hasIncidentLine || psseCase.buses.size > 200) {
      try {
        const sc = psse.calculateShortCircuit(psseCase);
        const busSc = sc.buses.find((b) => b.busNumber === targetBusId);
        if (busSc && busSc.sk3PhaseMva > 0) {
          return Number(Math.max(1.2, Math.min(5.0, busSc.sk3PhaseMva / plantMva)).toFixed(2));
        }
      } catch {
        // Fall back to base stability check below
      }
      return 1.5;
    }

    let baseScr = 3.0;
    try {
      const sc = psse.calculateShortCircuit(psseCase);
      const busSc = sc.buses.find((b) => b.busNumber === targetBusId);
      if (busSc && busSc.sk3PhaseMva > 0) {
        baseScr = Math.max(0.5, busSc.sk3PhaseMva / plantMva);
      }
    } catch {
      // Keep default baseScr estimate when short-circuit factorization fails
    }

    let lowestStable: number | undefined;
    for (const targetScr of SCR_SWEEP_LEVELS) {
      const scale = Math.max(0.1, baseScr / targetScr);
      const sweepCase = cloneCaseWithScaledTargetImpedance(psseCase, targetBusId, scale);
      const sweepPf = psse.solvePowerFlow(sweepCase, { maxIterations: 25 });
      if (!sweepPf.converged) {
        break;
      }

      if (dyrCase && dyrCase.records.length > 0) {
        try {
          const sim = psse.simulatePsseTransient(sweepCase, {
            stopTime: 1.0,
            timeStep: 0.02,
            faultBus: targetBusId,
            faultStartSec: 0.2,
            faultClearSec: 0.3,
            faultSusceptancePu: 3.0,
            dyr: dyrCase,
            useWasmStdLib: true,
          });
          if (!sim.summary.convergedPowerFlow || !sim.summary.stable) {
            break;
          }
        } catch {
          break;
        }
      }

      lowestStable = targetScr;
    }

    if (lowestStable === undefined) {
      pushDiagnostic(
        diagnostics,
        `[SCR_SWEEP] Plant failed weak-grid stability sweep at SCR=${SCR_SWEEP_LEVELS[0].toFixed(1)}.`,
      );
      return 5.0;
    }
    return lowestStable;
  }

  if (pscad && emtNetlist && emtNetlist.buses.size > 0) {
    const ssci = pscad.runSsciScreening(emtNetlist);
    if (!ssci.passed) {
      pushDiagnostic(diagnostics, `[SSCI] ${ssci.summary}`);
      return 3.0;
    }
    return 1.5;
  }

  return undefined;
}

function evaluateRideThrough(
  psse: PsseModule | undefined,
  psseCase: PsseCase | undefined,
  dyrCase: PsseDyrCase | undefined,
  pf: PowerFlowSolution | undefined,
  pscadDiags: readonly PscadDiagnostic[],
  diagnostics: string[],
): { lvrtPass?: boolean | undefined; hvrtPass?: boolean | undefined } {
  let lvrtPass: boolean | undefined;
  let hvrtPass: boolean | undefined;

  if (psse && psseCase && psseCase.buses.size > 0) {
    lvrtPass = true;
    hvrtPass = true;

    const prcDiags = psse.verifyPrc024ProtectionSelectivitySmt(psseCase, dyrCase);
    for (const d of prcDiags) {
      pushDiagnostic(diagnostics, `[${d.code}] ${d.message}`);
      const msgLower = d.message.toLowerCase();
      if (msgLower.includes("under-voltage") || msgLower.includes("under-frequency")) {
        lvrtPass = false;
      }
      if (msgLower.includes("over-voltage") || msgLower.includes("over-frequency")) {
        hvrtPass = false;
      }
    }

    if (dyrCase) {
      for (const rec of dyrCase.records) {
        const model = rec.model.toUpperCase();
        if (model !== "VTGTPAT" && model !== "VTGDCAT") continue;
        const vLo = rec.con[0];
        const vHi = rec.con[1];
        const tDelay = rec.con[2] ?? 0;
        if (vLo !== undefined && vLo > 0.5 && vLo < 1.0 && tDelay < 0.15) {
          lvrtPass = false;
          pushDiagnostic(
            diagnostics,
            `[IEEE2800-LVRT] Relay '${model}' at bus ${rec.ibus} under-voltage trip VL=${vLo} pu (delay=${tDelay}s) violates 0.05 pu LVRT ride-through.`,
          );
        }
        if (vHi !== undefined && vHi > 1.0 && vHi < 1.2 && tDelay < 0.15) {
          hvrtPass = false;
          pushDiagnostic(
            diagnostics,
            `[IEEE2800-HVRT] Relay '${model}' at bus ${rec.ibus} over-voltage trip VU=${vHi} pu (delay=${tDelay}s) violates 1.20 pu HVRT swell ride-through.`,
          );
        }
      }
    }

    if (!pf?.converged) {
      lvrtPass = false;
      hvrtPass = false;
    } else if (lvrtPass) {
      try {
        const lvrtSim = psse.simulatePsseTransient(psseCase, {
          stopTime: 1.5,
          timeStep: 0.02,
          faultStartSec: 0.2,
          faultClearSec: 0.35,
          faultSusceptancePu: 8.0,
          dyr: dyrCase,
          useWasmStdLib: true,
        });
        const faultBusSeries = lvrtSim.variables[`Bus_${lvrtSim.summary.faultBus}_Vm`];
        const postFaultVm = faultBusSeries?.[faultBusSeries.length - 1] ?? 1.0;
        if (!lvrtSim.summary.convergedPowerFlow || !lvrtSim.summary.stable || postFaultVm < 0.85) {
          lvrtPass = false;
          pushDiagnostic(
            diagnostics,
            `[LVRT] Fault ride-through failed (stable=${lvrtSim.summary.stable}, postFaultVm=${postFaultVm.toFixed(3)} pu).`,
          );
        }
      } catch {
        lvrtPass = false;
      }
    }

    if (pf?.converged && hvrtPass) {
      try {
        const hvrtSim = psse.simulatePsseTransient(psseCase, {
          stopTime: 1.0,
          timeStep: 0.02,
          faultStartSec: 999,
          faultClearSec: 999,
          events: [{ timeSec: 0.2, type: "step_reference", vrefStepPu: 0.15 }],
          dyr: dyrCase,
          useWasmStdLib: true,
        });
        if (!hvrtSim.summary.convergedPowerFlow || !hvrtSim.summary.stable) {
          hvrtPass = false;
          pushDiagnostic(diagnostics, "[HVRT] Voltage swell step-reference ride-through became unstable.");
        }
      } catch {
        hvrtPass = false;
      }
    }
  }

  for (const d of pscadDiags) {
    if (d.code === "M6080" || d.code === "M6082") {
      lvrtPass = false;
      hvrtPass = false;
    }
  }

  return { lvrtPass, hvrtPass };
}

function evaluateEmtRmsNrmse(
  psse: PsseModule | undefined,
  psseCase: PsseCase | undefined,
  pscad: PscadModule,
  pscxProject: PscxProject,
  emtNetlist: EmtNetlist,
  pscadDiags: readonly PscadDiagnostic[],
  pkg: LiveGatekeeperSubmission,
  pf: PowerFlowSolution | undefined,
  diagnostics: string[],
): number {
  let eqErrors = 0;
  let eqWarnings = 0;

  const firstBus = emtNetlist.buses.values().next().value;
  const emtFreq = emtNetlist.nominalFrequencyHz || pscxProject.settings.frequencyHz || 60.0;
  const poiBus = psseCase ? selectPoiBusForEquivalence(psseCase, pkg.poiKv) : undefined;

  if (psse && psseCase && psseCase.buses.size > 0) {
    const matchingEmtBus =
      Array.from(emtNetlist.buses.values()).find(
        (b) => b.baseKv > 0 && pkg.poiKv > 0 && Math.abs(b.baseKv - pkg.poiKv) / pkg.poiKv < 0.1,
      ) ?? firstBus;

    const eqDiags = psse.verifyPssePscadEquivalence(
      psseCase,
      {
        frequencyHz: emtFreq,
        poiBaseKv: matchingEmtBus?.baseKv,
      },
      poiBus,
    );
    for (const d of eqDiags) {
      pushDiagnostic(diagnostics, `[${d.code}] ${d.message}`);
      if (d.severity === "error") eqErrors++;
      else if (d.severity === "warning") eqWarnings++;
    }
  }

  let simulatedDiffNrmse: number | undefined;
  if (emtNetlist.buses.size > 0 && emtNetlist.sources.length > 0 && emtNetlist.branches.length > 0) {
    try {
      const solver = new pscad.EmtSolver(emtNetlist, {
        durationSec: 0.1,
        timeStepSec: 50e-6,
        nominalFrequencyHz: emtFreq,
        initializeFromLoadFlow: true,
        enableCda: true,
      });
      const emtSim = solver.solve();
      const targetEmtBus = Array.from(emtNetlist.buses.values()).find((b) => emtSim.busVoltages.has(b.id));
      const vWave = targetEmtBus ? emtSim.busVoltages.get(targetEmtBus.id) : undefined;
      if (targetEmtBus && vWave && vWave.length > 20 && targetEmtBus.baseKv > 0) {
        const cycleSamples = Math.max(10, Math.round(1 / emtFreq / 50e-6));
        const startIdx = Math.max(0, vWave.length - cycleSamples);
        let sumSq = 0;
        let count = 0;
        for (let i = startIdx; i < vWave.length; i++) {
          const v = vWave[i] ?? 0;
          sumSq += v * v;
          count++;
        }
        const vRmsPhaseV = count > 0 ? Math.sqrt(sumSq / count) : 0;
        const vNomPhaseV = (targetEmtBus.baseKv * 1e3) / Math.sqrt(3);
        const vEmtPu = vNomPhaseV > 0 ? vRmsPhaseV / vNomPhaseV : 1.0;

        const pssePoiVm =
          pf?.converged && poiBus !== undefined ? (pf.buses.find((b) => b.busNumber === poiBus)?.vm ?? 1.0) : 1.0;
        const nrmse = Math.abs(vEmtPu - pssePoiVm) / Math.max(0.1, pssePoiVm);
        if (Number.isFinite(nrmse)) {
          simulatedDiffNrmse = Math.min(1.0, nrmse);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      pushDiagnostic(diagnostics, `[EMT_SOLVER] PSCAD EMT simulation failed: ${msg}`);
      return 0.25;
    }
  }

  const pscadErrorCount = pscadDiags.filter((d) => d.severity === "error").length;
  if (eqErrors > 0) return 0.25;
  if (pscadErrorCount > 0) return 0.15;
  if (simulatedDiffNrmse !== undefined) {
    const penalty = eqWarnings > 0 ? 0.04 : 0;
    return Number(Math.min(1.0, simulatedDiffNrmse + penalty).toFixed(4));
  }
  if (eqWarnings > 0) return 0.08;
  return 0.025;
}

/**
 * Creates a live power grid gatekeeper evaluator backed by `@modelscript/psse` and `@modelscript/pscad`.
 */
export function createLivePowerGridEvaluator(): LiveGatekeeperEvaluator {
  return async (pkg: LiveGatekeeperSubmission): Promise<LiveGatekeeperMetrics> => {
    const diagnostics: string[] = [];
    let errors = 0;
    let warnings = 0;

    const hasRaw = Boolean(pkg.rawPowerFlowContent?.trim());
    const hasDyr = Boolean(pkg.dyrDynamicsContent?.trim());
    const hasPscad = Boolean(pkg.pscadModelContent?.trim());

    let psse: PsseModule | undefined;
    let psseCase: PsseCase | undefined;
    let dyrCase: PsseDyrCase | undefined;
    let pf: PowerFlowSolution | undefined;

    if (hasRaw || hasDyr) {
      psse = await import("@modelscript/psse");

      if (hasRaw && pkg.rawPowerFlowContent) {
        try {
          psseCase = psse.parseRaw(pkg.rawPowerFlowContent);
          if (psseCase.buses.size === 0) {
            errors++;
            pushDiagnostic(diagnostics, "[RAW] Parsed PSS/E .raw file contains 0 valid bus records.");
          }
        } catch (err: unknown) {
          errors++;
          const msg = err instanceof Error ? err.message : String(err);
          pushDiagnostic(diagnostics, `[RAW] Failed to parse PSS/E .raw file: ${msg}`);
        }
      }

      if (hasDyr && pkg.dyrDynamicsContent) {
        try {
          dyrCase = psse.parseDyr(pkg.dyrDynamicsContent);
          if (dyrCase.records.length === 0) {
            errors++;
            pushDiagnostic(diagnostics, "[DYR] Parsed PSS/E .dyr file contains 0 valid dynamic model records.");
          }
          if (psseCase) {
            psseCase.dyr = dyrCase;
          }
        } catch (err: unknown) {
          errors++;
          const msg = err instanceof Error ? err.message : String(err);
          pushDiagnostic(diagnostics, `[DYR] Failed to parse PSS/E .dyr file: ${msg}`);
        }
      }

      if (psseCase && psseCase.buses.size > 0) {
        const psseDiags: PsseDiagnostic[] = psse.lintPsse(psseCase, { tier: "deep" });
        for (const d of psseDiags) {
          if (d.severity === "error") {
            errors++;
            pushDiagnostic(diagnostics, `[${d.code}] ${d.message}`);
          } else if (d.severity === "warning") {
            warnings++;
            pushDiagnostic(diagnostics, `[${d.code}] ${d.message}`);
          }
        }
        pf = psse.solvePowerFlow(psseCase);
      }
    }

    let pscad: PscadModule | undefined;
    let pscxProject: PscxProject | undefined;
    let emtNetlist: EmtNetlist | undefined;
    let pscadDiags: PscadDiagnostic[] = [];

    if (hasPscad && pkg.pscadModelContent) {
      pscad = await import("@modelscript/pscad");
      try {
        pscxProject = pscad.parsePscx(pkg.pscadModelContent);
        if (pscxProject.xmlErrors && pscxProject.xmlErrors.length > 0) {
          errors += pscxProject.xmlErrors.length;
          for (const xmlErr of pscxProject.xmlErrors) {
            pushDiagnostic(diagnostics, `[PSCAD-XML] ${xmlErr.message}`);
          }
        }
        emtNetlist = pscad.extractEmtNetlist(pscxProject);
        pscadDiags = pscad.lintPscx(pscxProject, { netlist: emtNetlist, tier: "deep" });
        for (const d of pscadDiags) {
          if (d.severity === "error") {
            errors++;
            pushDiagnostic(diagnostics, `[${d.code}] ${d.message}`);
          } else if (d.severity === "warning") {
            warnings++;
            pushDiagnostic(diagnostics, `[${d.code}] ${d.message}`);
          }
        }
      } catch (err: unknown) {
        errors++;
        const msg = err instanceof Error ? err.message : String(err);
        pushDiagnostic(diagnostics, `[PSCAD] Failed to parse .pscx project: ${msg}`);
      }
    }

    const flatStartMaxDriftPercent =
      psse && psseCase && psseCase.buses.size > 0 && pf
        ? computeFlatStartDriftPercent(psse, psseCase, dyrCase, pf, diagnostics)
        : undefined;

    const lowestStableScr = evaluateLowestStableScr(
      psse,
      psseCase,
      dyrCase,
      pf,
      pkg.ratedMva,
      pscad,
      emtNetlist,
      diagnostics,
    );

    const { lvrtPass, hvrtPass } = evaluateRideThrough(psse, psseCase, dyrCase, pf, pscadDiags, diagnostics);

    const emtRmsNrmse =
      pscad && pscxProject && emtNetlist
        ? evaluateEmtRmsNrmse(psse, psseCase, pscad, pscxProject, emtNetlist, pscadDiags, pkg, pf, diagnostics)
        : undefined;

    return {
      staticDiagnosticCount: { errors, warnings },
      flatStartMaxDriftPercent,
      lowestStableScr,
      lvrtPass,
      hvrtPass,
      emtRmsNrmse,
      diagnostics,
    };
  };
}
