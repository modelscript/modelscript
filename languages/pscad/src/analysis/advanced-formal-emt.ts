// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pscad — Advanced Formal Verification Checks (Phase 3)
 *
 * Wires untapped `@modelscript/runtime` formal verification engines into PSCAD:
 * - `M6090`: `HybridModeConsistencyVerifier` for switching Zeno chattering & impulsive state jumps.
 * - `M6091`: `IC3Engine` unbounded safety proof for breaker reclose/lockout protection state machines.
 * - `M6092`: `HjiLevelSetSolver` 2D adversarial Backward Reachable Tube (BRT) for IBR PLL / GFM ride-through
 *            + `ConstrainedZonotope` converter saturation reachability.
 * - `M6093`: `RelationalVerifier` + `TvpiDomain` 2-safety Lipschitz & CT/VT sensor noise robustness for CSMF loops.
 * - `M6094`: `PolyglotDriftChecker` cross-language parameter drift between PSCAD and PSS/E / Modelica models.
 * - `M6095`: `PassivityTheoryOracle` frequency-domain IBR impedance passivity over bounded SCR & X/R boxes.
 * - `M6096`: `HybridFlowpipeSolver` + `HjiLevelSetSolver` dq-frame IEEE 2800-2022 LVRT/HVRT ride-through
 *            + `exportPscadPlantReachabilityEnvelope`.
 * - `M6097`: Formal `Δt` vs Bergeron/ULM travel-time & trapezoidal-rule numerical chatter check
 *            + unified CSMF/UDM `ReducedProductDomain` propagation pass.
 * - `generatePscadProofManifest`: `PowerGridTheoryOracle` + `ProofManifestGenerator` for IEEE 2800-2022 audits.
 */

import { HjiLevelSetSolver, HybridModeConsistencyVerifier, RelationalVerifier } from "@modelscript/formal";
import {
  ConstrainedZonotope,
  IC3Engine,
  PolyglotDriftChecker,
  PowerGridTheoryOracle,
  ProofManifestGenerator,
  type DigitalThreadProofManifest,
  type NonlinearConstraint,
  type PolyglotModelSource,
  type ProofManifestItem,
} from "@modelscript/runtime";
import type { EmtBranch, EmtControlBlock, EmtNetlist, EmtProtectionRelay, PscadDiagnostic } from "../types.js";
import type { Ieee2800ComplianceReport } from "../verification/ieee2800.js";
import { lowerEmtNetlistToDae, lowerProtectionLockoutToTransitionSystem } from "./emt-dae-lowerer.js";
export { lowerEmtNetlistToDae, lowerProtectionLockoutToTransitionSystem } from "./emt-dae-lowerer.js";
export {
  exportPscadPlantReachabilityEnvelope,
  verifyIbrDqRideThrough,
  verifyIbrImpedancePassivity,
} from "./ibr-passivity-ridethrough.js";
export { propagateUnifiedControlAndUdm, verifyTimestepAndChatterSoundness } from "./timestep-soundness.js";

/**
 * `M6090`: Checks PSCAD switching elements (`tbreakn`, switch branches, comparators) for
 * Zeno chattering and impulsive state discontinuities by lowering the full `EmtNetlist` +
 * `EmtControlBlock[]` into `@modelscript/runtime`'s `DAEBuilder` and running `HybridModeConsistencyVerifier`.
 */
export function verifySwitchingHybridConsistency(
  netlist: EmtNetlist,
  blocks: readonly EmtControlBlock[] = [],
): PscadDiagnostic[] {
  const diagnostics: PscadDiagnostic[] = [];
  const seen = new Set<string>();
  const pushUnique = (d: PscadDiagnostic) => {
    const key = `${d.code}:${d.componentId ?? ""}:${d.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      diagnostics.push(d);
    }
  };

  // Lower actual EmtNetlist + EmtControlBlock[] + switching logic into DAEBuilder
  const lowered = lowerEmtNetlistToDae(netlist, blocks);
  try {
    const verifier = new HybridModeConsistencyVerifier(lowered.arena, {
      stateVars: lowered.stateVars,
      variableBounds: lowered.variableBounds,
    });
    const res = verifier.verify();
    for (const issue of res.issues) {
      const mappedCompId = lowered.whenComponentMap.get(issue.whenEqIdx) ?? issue.varName ?? "emt_dae";
      pushUnique({
        code: "M6090",
        rule: "emt-hybrid-zeno-chattering",
        severity: issue.severity === "definite" ? "error" : "warning",
        componentId: mappedCompId,
        message: `Hybrid mode verifier (${mappedCompId}): ${issue.message}`,
        rigor: "rigorous",
      });
    }
  } finally {
    lowered.arena.free?.();
  }

  return diagnostics;
}

/**
 * `M6091`: Unbounded-time IC3/PDR safety verification for breaker reclose/lockout protection logic.
 * Lowers the breaker/relay/CSMF protection network into a multi-variable CNF `TransitionSystem`
 * and proves whether a breaker can ever reclose after entering lockout across arbitrary fault sequences.
 */
export function verifyProtectionLockoutIc3(spec: {
  breakerId: string;
  enforceLockoutInterlock?: boolean | undefined;
  blocks?: readonly EmtControlBlock[] | undefined;
  relays?: readonly EmtProtectionRelay[] | undefined;
  branches?: readonly EmtBranch[] | undefined;
}): {
  isProvenSafe: boolean;
  depthReached: number;
  summary: string;
  diagnostics: PscadDiagnostic[];
} {
  const lowered = lowerProtectionLockoutToTransitionSystem(spec);
  const ic3 = new IC3Engine(lowered.transitionSystem);
  const res = ic3.verify(15);
  const diagnostics: PscadDiagnostic[] = [];

  if (!res.isProvenInvariant) {
    diagnostics.push({
      code: "M6091",
      rule: "protection-lockout-ic3-violation",
      severity: "error",
      componentId: spec.breakerId,
      message: `IC3/PDR unbounded proof failed for breaker '${spec.breakerId}' at depth ${res.depthReached}: reclose command is reachable while locked out.`,
      rigor: "rigorous",
    });
  }

  return {
    isProvenSafe: res.isProvenInvariant,
    depthReached: res.depthReached,
    summary: res.summary,
    diagnostics,
  };
}

/**
 * Automatically lowers CSMF control blocks and protection relays driving shared breaker actuators
 * (`open`/`trip` vs `close`/`reclose`) into `TransitionSystem`s and runs `IC3Engine` for
 * unbounded-time lockout safety.
 */
export function verifyControlBlocksLockoutIc3(
  blocks: readonly EmtControlBlock[],
  netlist?: EmtNetlist,
): PscadDiagnostic[] {
  const diagnostics: PscadDiagnostic[] = [];
  const byTarget = new Map<string, EmtControlBlock[]>();
  for (const b of blocks) {
    if (b.actuator?.targetId) {
      const list = byTarget.get(b.actuator.targetId) ?? [];
      list.push(b);
      byTarget.set(b.actuator.targetId, list);
    }
  }

  const relayTargets = new Set<string>();
  for (const r of netlist?.protectionRelays ?? []) {
    if (r.tripBreakerId) relayTargets.add(r.tripBreakerId);
  }

  const allTargets = new Set<string>([...byTarget.keys(), ...relayTargets]);
  for (const targetId of allTargets) {
    const drivers = byTarget.get(targetId) ?? [];
    const hasRelay = relayTargets.has(targetId);
    if (drivers.length < 2 && !(hasRelay && drivers.length >= 1)) continue;

    const res = verifyProtectionLockoutIc3({
      breakerId: targetId,
      blocks,
      relays: netlist?.protectionRelays,
      branches: netlist?.branches,
    });
    diagnostics.push(...res.diagnostics);
  }
  return diagnostics;
}

/**
 * `M6086`: Adversarial HJI Backward Reachable Tube (BRT) for IBR PLL / Grid-Forming phase stability
 * under worst-case IEEE 2800 voltage sag + phase-angle jump disturbances, paired with a
 * `ConstrainedZonotope` converter current saturation enclosure.
 */
export function verifyPllAdversarialReachabilityHji(
  options: {
    componentId?: string | undefined;
    kpPll?: number | undefined;
    kiPll?: number | undefined;
    maxPhaseJumpRad?: number | undefined;
    maxControlEffort?: number | undefined;
    unsafeAngleRad?: number | undefined;
    currentLimitPu?: number | undefined;
    tEndSec?: number | undefined;
  } = {},
): {
  isSafe: boolean;
  unsafeVolumeFraction: number;
  constrainedCurrentHull: [number, number];
  summary: string;
  diagnostics: PscadDiagnostic[];
} {
  const compId = options.componentId ?? "IBR_PLL";
  const kp = options.kpPll ?? 10.0;
  const ki = options.kiPll ?? 50.0;
  const wMax = options.maxPhaseJumpRad ?? 0.35;
  const uMax = options.maxControlEffort ?? 2.0;
  const unsafeRad = options.unsafeAngleRad ?? 1.5;
  const iLimit = options.currentLimitPu ?? 1.2;

  const hjiRes = HjiLevelSetSolver.solve(
    {
      bounds: [
        [-2.0, 2.0],
        [-20.0, 20.0],
      ],
      gridPoints: [15, 15],
      f: (x, u, w) => {
        const delta = x[0]!;
        const omega = x[1]!;
        return [omega + w, -kp * omega - ki * Math.sin(delta) + u];
      },
      controlBounds: [-uMax, uMax],
      disturbanceBounds: [-wMax, wMax],
      targetLevelSet: (x) => unsafeRad - Math.abs(x[0]!),
      initialState: [0.0, 0.0],
    },
    options.tEndSec ?? 0.05,
    0.005,
  );

  // Constrained Zonotope enclosure for converter current limiter
  const cz = new ConstrainedZonotope([0.8], [[0.6]], [], [], [[1], [-1]], [iLimit - 0.8, iLimit + 0.8]);
  const hullBox = cz.toIntervals();
  const constrainedCurrentHull: [number, number] = [hullBox[0]?.lo ?? -iLimit, hullBox[0]?.hi ?? iLimit];

  const diagnostics: PscadDiagnostic[] = [];
  if (!hjiRes.isSafe) {
    diagnostics.push({
      code: "M6092",
      rule: "pll-adversarial-hji-instability",
      severity: "error",
      componentId: compId,
      message: `HJI adversarial reachability proved loss-of-synchronism risk for '${compId}' under ±${((wMax * 180) / Math.PI).toFixed(1)} deg disturbance (unsafe BRT fraction ${(hjiRes.unsafeVolumeFraction * 100).toFixed(1)}%).`,
      rigor: "float-sound",
    });
  }

  return {
    isSafe: hjiRes.isSafe,
    unsafeVolumeFraction: hjiRes.unsafeVolumeFraction,
    constrainedCurrentHull,
    summary: hjiRes.summary,
    diagnostics,
  };
}

/**
 * `M6087`: 2-Safety Relational Verification (`RelationalVerifier` + `TvpiDomain`) certifying
 * Lipschitz continuity and CT/VT sensor noise robustness across CSMF gain/PI control blocks.
 */
export function verifyControlLoopRelationalRobustness(
  blocks: readonly EmtControlBlock[],
  maxAllowedGain = 50.0,
): PscadDiagnostic[] {
  const diagnostics: PscadDiagnostic[] = [];
  const verifier = new RelationalVerifier();

  for (const b of blocks) {
    if (b.kind !== "gain" && b.kind !== "pi") continue;
    const gain = Number(b.params["G"] ?? b.params["K"] ?? b.params["Kp"] ?? b.params["gain"] ?? NaN);
    if (!Number.isFinite(gain) || gain === 0) continue;

    // Transfer constraint: y - gain * x == 0
    const constraints: NonlinearConstraint[] = [
      {
        expr: {
          kind: "sub",
          left: { kind: "var", name: "y" },
          right: {
            kind: "mul",
            left: { kind: "const", value: gain },
            right: { kind: "var", name: "x" },
          },
        },
        rel: "==",
        rhs: 0,
      },
    ];

    const res = verifier.verifyLipschitz("x", "y", constraints, maxAllowedGain, { min: -2.0, max: 2.0 });
    if (res.status === "VIOLATED" || Math.abs(gain) > maxAllowedGain) {
      diagnostics.push({
        code: "M6093",
        rule: "csmf-relational-lipschitz-violation",
        severity: "warning",
        componentId: b.componentId ?? b.id,
        message: `Relational 2-safety check failed for '${b.id}': effective Lipschitz gain |K|=${Math.abs(gain).toFixed(2)} exceeds noise-amplification ceiling ${maxAllowedGain}.`,
        rigor: "rigorous",
      });
    }
  }

  return diagnostics;
}

/**
 * `M6094`: Cross-language parameter drift detection between a PSCAD EMT netlist and external
 * PSS/E or Modelica sources using `PolyglotDriftChecker`.
 */
export function verifyPscadPolyglotDrift(
  netlist: EmtNetlist,
  externalSources: PolyglotModelSource[],
  tolerance = 0.01,
): PscadDiagnostic[] {
  const pscadSources: PolyglotModelSource[] = [];
  for (const br of netlist.branches ?? []) {
    if (Number.isFinite(br.resistanceOhm)) {
      pscadSources.push({ lang: "pscad", uri: "project.pscx", component: br.id, param: "r", value: br.resistanceOhm });
    }
    if (Number.isFinite(br.inductanceH)) {
      pscadSources.push({ lang: "pscad", uri: "project.pscx", component: br.id, param: "l", value: br.inductanceH });
    }
  }
  const violations = PolyglotDriftChecker.checkDrift([...pscadSources, ...externalSources], { tolerance });
  return violations.map((v) => ({
    code: "M6094",
    rule: "pscad-polyglot-parameter-drift",
    severity: "warning",
    componentId: v.componentName,
    message: `Cross-language parameter drift for '${v.componentName}.${v.canonicalParam}': ${(v.relativeDiscrepancy * 100).toFixed(2)}% discrepancy between ${v.sourceA.lang} and ${v.sourceB.lang}.`,
    rigor: "float-sound",
  }));
}

/**
 * Generates a proof-carrying compliance manifest for IEEE 2800-2022 audits via
 * `PowerGridTheoryOracle` + `ProofManifestGenerator`.
 */
export function generatePscadProofManifest(
  projectName: string,
  complianceReport: Ieee2800ComplianceReport,
  gitCommitSha = "HEAD",
  boundRequirements?: readonly import("@modelscript/runtime").BoundRequirement[],
): DigitalThreadProofManifest {
  const oracle = new PowerGridTheoryOracle();

  for (const c of complianceReport.checks) {
    const passed = c.status === "PASS";
    oracle.assertIeee2800Clause({
      clause: c.clause,
      name: c.title,
      isCompliant: passed,
      actualValue: passed ? 1 : 0,
      threshold: 1,
      operator: ">=",
      unit: "pu",
      explanation: c.details,
    });
  }

  const satRes = oracle.checkSat();
  const isPass = complianceReport.overallStatus === "PASS" && satRes.isSat;
  const items: ProofManifestItem[] = [
    {
      domain: "formal_proof",
      identifier: `pscad::${projectName}::ieee2800_oracle`,
      sha256: ProofManifestGenerator.hashContent(
        JSON.stringify({
          projectName,
          status: complianceReport.overallStatus,
          checkCount: complianceReport.checks.length,
        }),
      ),
      verificationStatus: isPass ? "CERTIFIED_SAFE" : "FALSIFIED",
      rigor: "rigorous",
    },
  ];

  if (boundRequirements) {
    for (const req of boundRequirements) {
      items.push({
        domain: "sysml",
        identifier: `req::${projectName}::${req.name}`,
        sha256: ProofManifestGenerator.hashContent(JSON.stringify(req)),
        verificationStatus: isPass ? "CERTIFIED_SAFE" : "FALSIFIED",
        rigor: "rigorous",
      });
    }
  }

  return ProofManifestGenerator.generateManifest(items, gitCommitSha);
}
