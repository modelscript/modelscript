// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — Multi-Domain Assume-Guarantee Contract Bridge.
 *
 * Bridges SysML v2 architectural contracts, 1D Modelica continuous dynamic interface
 * specifications, 3D CAD/FEA boundary condition structural constraints, power-grid
 * PSS/E & PSCAD reachability envelopes, AMPL optimization dispatch envelopes, and
 * C / Fortran external numerical routine contracts into unified compositional
 * contract algebra proofs and SHA-256 Digital Thread Proof Manifests.
 */

import {
  type ExternalRoutineContract,
  type OptimizationDispatchEnvelope,
  type PlantReachabilityEnvelope,
} from "@modelscript/formal";
import { ProofManifestGenerator, type DigitalThreadProofManifest, type ProofManifestItem } from "@modelscript/runtime";
import { ContractAlgebra, type AssumeGuaranteeContract, type CompositionalProofResult } from "./contract-verifier.js";
import { parseSysML2Expression } from "./evaluator.js";

export type MultiDomainKind = "sysml" | "modelica" | "cad_fea" | "psse" | "pscad" | "ampl" | "c" | "fortran";

export interface TaggedAssumeGuaranteeContract extends AssumeGuaranteeContract {
  domain?: MultiDomainKind | undefined;
  sourceDigest?: string | undefined;
  isSourceCertifiedSafe?: boolean | undefined;
  sourceRigor?: "rigorous" | "float-sound" | "heuristic" | undefined;
}

export type MultiDomainContractInput =
  | AssumeGuaranteeContract
  | TaggedAssumeGuaranteeContract
  | ExternalRoutineContract
  | OptimizationDispatchEnvelope
  | PlantReachabilityEnvelope;

export interface FeaContractSpec {
  componentName: string;
  appliedForceVar: string;
  maxAllowableForce: number;
  yieldStressPa: number;
  safetyFactor?: number | undefined;
  maxDeflectionMm?: number | undefined;
  deflectionVar?: string | undefined;
  stressVar?: string | undefined;
}

export interface ModelicaPortContractSpec {
  subsystemName: string;
  portName: string;
  variableName: string;
  peakLoadMagnitude: number;
  operatingTempRange?: [number, number] | undefined;
  tempVar?: string | undefined;
  sourceGuarantees?: string[] | undefined;
  consumerAssumptions?: string[] | undefined;
}

export interface MultiDomainCompositionOptions {
  gitCommitSha?: string | undefined;
  requireCertifiedSources?: boolean | undefined;
}

export interface MultiDomainCompositionResult {
  isCertifiedSafe: boolean;
  systemContractName: string;
  domainsEvaluated: MultiDomainKind[];
  compositionProof: CompositionalProofResult;
  domainViolations: {
    domain: MultiDomainKind;
    component: string;
    description: string;
  }[];
  manifest: DigitalThreadProofManifest;
  digest: string;
  summary: string;
}

function isExternalRoutineContract(input: MultiDomainContractInput): input is ExternalRoutineContract {
  return (
    "routineName" in input &&
    "relationalBounds" in input &&
    (input.sourceLanguage === "c" || input.sourceLanguage === "fortran")
  );
}

function isOptimizationDispatchEnvelope(input: MultiDomainContractInput): input is OptimizationDispatchEnvelope {
  return "modelName" in input && "uncertaintyBox" in input && input.sourceLanguage === "ampl";
}

function isPlantReachabilityEnvelope(input: MultiDomainContractInput): input is PlantReachabilityEnvelope {
  return (
    "systemName" in input &&
    "stateBounds" in input &&
    (input.sourceLanguage === "modelica" || input.sourceLanguage === "pscad" || input.sourceLanguage === "psse")
  );
}

function inferDomainFromContract(contract: TaggedAssumeGuaranteeContract, hintText = ""): MultiDomainKind {
  if (contract.domain) return contract.domain;
  const name = contract.name;
  if (name.startsWith("FEA_") || hintText.includes("Stress") || hintText.includes("force")) return "cad_fea";
  if (name.startsWith("Modelica_") || hintText.includes("Temp") || hintText.includes("voltage")) return "modelica";
  if (name.startsWith("PSSE_")) return "psse";
  if (name.startsWith("PSCAD_")) return "pscad";
  if (name.startsWith("AMPL_")) return "ampl";
  if (name.startsWith("C_")) return "c";
  if (name.startsWith("Fortran_")) return "fortran";
  return "sysml";
}

function mapDomainToManifestDomain(domain: MultiDomainKind): ProofManifestItem["domain"] {
  switch (domain) {
    case "sysml":
      return "sysml";
    case "modelica":
      return "modelica";
    case "cad_fea":
      return "cad";
    case "psse":
    case "pscad":
    case "ampl":
    case "c":
    case "fortran":
      return "formal_proof";
  }
}

function isComparisonExpression(expr: string): boolean {
  const ast = parseSysML2Expression(expr);
  return (
    ast.kind === "BinaryExpr" &&
    (ast.op === "<=" || ast.op === ">=" || ast.op === "<" || ast.op === ">" || ast.op === "==" || ast.op === "!=")
  );
}

export class MultiDomainContractBridge {
  /**
   * Synthesizes an Assume-Guarantee contract from CAD FEA structural limits.
   *
   * Assumption: External dynamic loads transmitted across interface do not exceed maximum allowable force.
   * Guarantee: Internal von Mises stress remains below certified yield threshold (with factor of safety).
   */
  public static fromFeaBoundary(spec: FeaContractSpec): TaggedAssumeGuaranteeContract {
    const safetyFactor = spec.safetyFactor ?? 1.5;
    const maxStress = spec.yieldStressPa / safetyFactor;
    const stressVar = spec.stressVar ?? `${spec.componentName}.vonMisesStress`;
    const forceVar = spec.appliedForceVar;

    const assumptions = [`${forceVar} <= ${spec.maxAllowableForce}`];
    const guarantees = [`${stressVar} <= ${maxStress}`];
    const outputs = [stressVar];

    if (spec.maxDeflectionMm !== undefined) {
      const deflVar = spec.deflectionVar ?? `${spec.componentName}.deflection`;
      guarantees.push(`${deflVar} <= ${spec.maxDeflectionMm}`);
      outputs.push(deflVar);
    }

    return {
      name: `FEA_${spec.componentName}_Contract`,
      assumptions,
      guarantees,
      inputs: [forceVar],
      outputs,
      domain: "cad_fea",
      isSourceCertifiedSafe: true,
      sourceRigor: "rigorous",
    };
  }

  /**
   * Synthesizes an Assume-Guarantee contract from Modelica port dynamics and peak loads.
   */
  public static fromModelicaPort(spec: ModelicaPortContractSpec): TaggedAssumeGuaranteeContract {
    const assumptions: string[] = [];
    const guarantees: string[] = [];
    const inputs: string[] = [];
    const outputs: string[] = [];

    // Operating temperature assumption if specified
    if (spec.operatingTempRange) {
      const tempVar = spec.tempVar ?? `${spec.subsystemName}.ambientTemp`;
      assumptions.push(`${tempVar} >= ${spec.operatingTempRange[0]}`);
      assumptions.push(`${tempVar} <= ${spec.operatingTempRange[1]}`);
      inputs.push(tempVar);
    }

    if (spec.consumerAssumptions) {
      assumptions.push(...spec.consumerAssumptions);
    }

    // Dynamic output peak load guarantee
    const forceVar = `${spec.subsystemName}.${spec.portName}.${spec.variableName}`;
    guarantees.push(`${forceVar} <= ${spec.peakLoadMagnitude}`);
    outputs.push(forceVar);

    if (spec.sourceGuarantees) {
      guarantees.push(...spec.sourceGuarantees);
    }

    return {
      name: `Modelica_${spec.subsystemName}_${spec.portName}_Contract`,
      assumptions,
      guarantees,
      inputs,
      outputs,
      domain: "modelica",
      isSourceCertifiedSafe: true,
      sourceRigor: "rigorous",
    };
  }

  /**
   * Synthesizes an Assume-Guarantee contract from a C or Fortran `ExternalRoutineContract`.
   * Accounts for floating-point rounding error (`maxFloatError`) on output bounds.
   */
  public static fromExternalRoutine(contract: ExternalRoutineContract): TaggedAssumeGuaranteeContract {
    const assumptions: string[] = [...contract.assumptions];
    const inputs: string[] = [];
    for (const inp of contract.inputs) {
      inputs.push(inp.name);
      assumptions.push(`${inp.name} >= ${inp.low}`);
      assumptions.push(`${inp.name} <= ${inp.high}`);
    }

    const guarantees: string[] = [...contract.guarantees];
    const outputs: string[] = [];
    for (const out of contract.outputs) {
      outputs.push(out.name);
      const err = out.maxFloatError ?? 0;
      guarantees.push(`${out.name} >= ${out.low - err}`);
      guarantees.push(`${out.name} <= ${out.high + err}`);
    }
    for (const rb of contract.relationalBounds) {
      guarantees.push(`${rb.expr} ${rb.relation} ${rb.rhs}`);
    }

    const prefix = contract.sourceLanguage === "c" ? "C" : "Fortran";
    return {
      name: `${prefix}_${contract.routineName}_Contract`,
      assumptions,
      guarantees,
      inputs,
      outputs,
      domain: contract.sourceLanguage,
      sourceDigest: contract.proofDigest ?? ProofManifestGenerator.hashContent(JSON.stringify(contract)),
      isSourceCertifiedSafe: contract.isCertifiedSafe,
      sourceRigor: "float-sound",
    };
  }

  /**
   * Synthesizes an Assume-Guarantee contract from an AMPL `OptimizationDispatchEnvelope`.
   */
  public static fromOptimizationDispatch(envelope: OptimizationDispatchEnvelope): TaggedAssumeGuaranteeContract {
    const assumptions: string[] = [];
    const inputs: string[] = [];
    for (const [varName, bound] of Object.entries(envelope.uncertaintyBox)) {
      inputs.push(varName);
      assumptions.push(`${varName} >= ${bound.low}`);
      assumptions.push(`${varName} <= ${bound.high}`);
    }

    const guarantees: string[] = [];
    const outputs: string[] = [];
    for (const [spName, spVal] of Object.entries(envelope.setpoints)) {
      outputs.push(spName);
      guarantees.push(`${spName} >= ${spVal}`);
      guarantees.push(`${spName} <= ${spVal}`);
    }
    for (const lim of envelope.activeLimits) {
      if (isComparisonExpression(lim.expr)) {
        guarantees.push(lim.expr);
      }
    }

    return {
      name: `AMPL_${envelope.modelName}_Contract`,
      assumptions,
      guarantees,
      inputs,
      outputs,
      domain: "ampl",
      sourceDigest: envelope.proofDigest ?? ProofManifestGenerator.hashContent(JSON.stringify(envelope)),
      isSourceCertifiedSafe: envelope.isCertifiedOptimal && envelope.isRobustlyFeasible,
      sourceRigor: "rigorous",
    };
  }

  /**
   * Synthesizes an Assume-Guarantee contract from a `PlantReachabilityEnvelope`
   * emitted by Modelica, PSS/E, or PSCAD reachability/stability analyzers.
   */
  public static fromPlantReachability(envelope: PlantReachabilityEnvelope): TaggedAssumeGuaranteeContract {
    const guarantees: string[] = [];
    const outputs: string[] = [];

    for (const [varName, bound] of Object.entries(envelope.stateBounds)) {
      outputs.push(varName);
      guarantees.push(`${varName} >= ${bound.low}`);
      guarantees.push(`${varName} <= ${bound.high}`);
    }
    for (const [marginName, marginVal] of Object.entries(envelope.safetyMargins)) {
      guarantees.push(`${marginName} >= ${marginVal}`);
    }
    if (envelope.cctLowerBoundSec !== undefined) {
      guarantees.push(`cctLowerBoundSec >= ${envelope.cctLowerBoundSec}`);
    }
    if (envelope.passivityMargin !== undefined) {
      guarantees.push(`passivityMargin >= ${envelope.passivityMargin}`);
    }

    const prefix =
      envelope.sourceLanguage === "psse" ? "PSSE" : envelope.sourceLanguage === "pscad" ? "PSCAD" : "Modelica";

    return {
      name: `${prefix}_${envelope.systemName}_Contract`,
      assumptions: [],
      guarantees,
      inputs: [],
      outputs,
      domain: envelope.sourceLanguage,
      sourceDigest: envelope.proofDigest ?? ProofManifestGenerator.hashContent(JSON.stringify(envelope)),
      isSourceCertifiedSafe: envelope.isCertifiedSafe,
      sourceRigor: "rigorous",
    };
  }

  /**
   * Normalizes any `MultiDomainContractInput` into a `TaggedAssumeGuaranteeContract`.
   */
  public static normalizeContractInput(input: MultiDomainContractInput): TaggedAssumeGuaranteeContract {
    if (isExternalRoutineContract(input)) {
      return MultiDomainContractBridge.fromExternalRoutine(input);
    }
    if (isOptimizationDispatchEnvelope(input)) {
      return MultiDomainContractBridge.fromOptimizationDispatch(input);
    }
    if (isPlantReachabilityEnvelope(input)) {
      return MultiDomainContractBridge.fromPlantReachability(input);
    }
    const tagged = input as TaggedAssumeGuaranteeContract;
    return {
      ...tagged,
      domain: inferDomainFromContract(tagged),
    };
  }

  /**
   * Verifies total multi-domain contract composition across SysML v2 system requirements,
   * Modelica 1D dynamics, CAD/FEA 3D structural bounds, PSS/E & PSCAD power grid envelopes,
   * AMPL optimization dispatch, and C / Fortran external numerical routines, and emits a
   * SHA-256 `DigitalThreadProofManifest`.
   */
  public static verifyMultiDomainComposition(
    systemRequirementContract: AssumeGuaranteeContract,
    subsystemContracts: MultiDomainContractInput[],
    options: MultiDomainCompositionOptions = {},
  ): MultiDomainCompositionResult {
    const normalizedSubsystems = subsystemContracts.map((c) => MultiDomainContractBridge.normalizeContractInput(c));
    const contractByName = new Map<string, TaggedAssumeGuaranteeContract>();
    for (const c of normalizedSubsystems) {
      contractByName.set(c.name, c);
    }

    // Run formal algebraic composition verification via ContractAlgebra
    const compositionProof = ContractAlgebra.verifySystemComposition(systemRequirementContract, normalizedSubsystems);

    const domainViolations: MultiDomainCompositionResult["domainViolations"] = [];
    const requireCertifiedSources = options.requireCertifiedSources ?? true;

    // 1. Validate source artifact certification flags (e.g., C/Fortran, AMPL, PSS/E, PSCAD envelopes)
    if (requireCertifiedSources) {
      for (const sub of normalizedSubsystems) {
        if (sub.isSourceCertifiedSafe === false) {
          const dom = inferDomainFromContract(sub);
          domainViolations.push({
            domain: dom,
            component: sub.name,
            description: `Source artifact certification failed for '${sub.name}' in domain '${dom}'.`,
          });
        }
      }
    }

    // 2. Categorize compatibility violations by domain
    for (const v of compositionProof.compatibilityViolations) {
      const targetSub = contractByName.get(v.component);
      const domain = targetSub
        ? inferDomainFromContract(targetSub, v.missingAssumption)
        : inferDomainFromContract({ name: v.component, assumptions: [], guarantees: [] }, v.missingAssumption);

      domainViolations.push({
        domain,
        component: v.component,
        description: `Compatibility failure: '${v.component}' requires assumption '${v.missingAssumption}' which is not guaranteed by upstream subsystems: ${v.reason}`,
      });
    }

    // 3. Categorize refinement violations
    for (const r of compositionProof.refinementViolations) {
      domainViolations.push({
        domain: "sysml",
        component: systemRequirementContract.name,
        description: `Refinement failure: Subsystem contracts fail to entail top-level system requirement '${r.systemGuarantee}': ${r.reason}`,
      });
    }

    const isCertifiedSafe =
      compositionProof.isCompatible && compositionProof.isRefined && domainViolations.length === 0;

    const evaluatedSet = new Set<MultiDomainKind>(["sysml"]);
    for (const sub of normalizedSubsystems) {
      evaluatedSet.add(inferDomainFromContract(sub));
    }
    const domainsEvaluated = Array.from(evaluatedSet);

    // 4. Emit unified SHA-256 DigitalThreadProofManifest via ProofManifestGenerator
    const timestamp = new Date().toISOString();
    const manifestItems: ProofManifestItem[] = [
      {
        domain: "sysml",
        identifier: `sysml::${systemRequirementContract.name}`,
        sha256: ProofManifestGenerator.hashContent(JSON.stringify(systemRequirementContract)),
        verificationStatus: isCertifiedSafe ? "CERTIFIED_SAFE" : "FALSIFIED",
        engine: "sysml2_requirement_contract",
        rigor: "rigorous",
        timestamp,
      },
      ...normalizedSubsystems.map((sub): ProofManifestItem => {
        const dom = inferDomainFromContract(sub);
        const subHasViolation = domainViolations.some((dv) => dv.component === sub.name);
        return {
          domain: mapDomainToManifestDomain(dom),
          identifier: `${dom}::${sub.name}`,
          sha256: sub.sourceDigest ?? ProofManifestGenerator.hashContent(JSON.stringify(sub)),
          verificationStatus: sub.isSourceCertifiedSafe === false || subHasViolation ? "FALSIFIED" : "CERTIFIED_SAFE",
          engine: `${dom}_contract_bridge`,
          rigor: sub.sourceRigor ?? (dom === "c" || dom === "fortran" ? "float-sound" : "rigorous"),
          timestamp,
        };
      }),
      {
        domain: "formal_proof",
        identifier: `${systemRequirementContract.name}::multidomain_composition`,
        sha256: ProofManifestGenerator.hashContent(
          JSON.stringify({
            systemContract: systemRequirementContract.name,
            domainsEvaluated,
            isCompatible: compositionProof.isCompatible,
            isRefined: compositionProof.isRefined,
            domainViolations,
          }),
        ),
        verificationStatus: isCertifiedSafe ? "CERTIFIED_SAFE" : "FALSIFIED",
        engine: "contract_algebra_dpll_t",
        rigor: "rigorous",
        witnessTraceId:
          domainViolations.length > 0 ? `multidomain-violation-${domainViolations[0]!.domain}` : undefined,
        timestamp,
      },
    ];

    const manifest = ProofManifestGenerator.generateManifest(manifestItems, options.gitCommitSha ?? "HEAD", {
      algorithm: "sha256",
    });

    const summary = isCertifiedSafe
      ? `Multi-domain digital thread contract composition CERTIFIED SAFE across [${domainsEvaluated.join(", ")}]. All subsystem guarantees mathematically refine SysML system requirement '${systemRequirementContract.name}' (manifest ${manifest.compositeRootHash.slice(0, 12)}).`
      : `Multi-domain digital thread contract FALSIFIED with ${domainViolations.length} issue(s) across domains [${domainsEvaluated.join(", ")}].`;

    return {
      isCertifiedSafe,
      systemContractName: systemRequirementContract.name,
      domainsEvaluated,
      compositionProof,
      domainViolations,
      manifest,
      digest: manifest.compositeRootHash,
      summary,
    };
  }
}
