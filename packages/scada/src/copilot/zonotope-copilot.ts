// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Feature 3A: Air-Gapped Dynamic-m Relational Zonotope Electric Operator Copilot.
 * Combines:
 *   - `SmallLlmZonotopeRuntime` (`m = 0 <-> 32` Test-Time Compute Dial)
 *   - Uncertainty-triggered local DiskANN/SOP knowledge retrieval when spread Δ_t > τ
 *   - Sandboxed twin rollout pre-verification (`PreVerifiedSwitchingCard`) gated by `ElectricSafetyShield`
 */

import { compileRelationalHypergraph, SmallLlmZonotopeRuntime } from "@modelscript/ml";
import {
  RelTypeId,
  StlMonitor,
  type MemoryChunkResult,
  type StlFormula,
  type TrajectoryTrace,
} from "@modelscript/runtime";
import crypto from "node:crypto";
import { ElectricSafetyShield, simulatePostCommandTopology } from "../shield/safety-shield.js";
import type { ElectricTopologyModel, PreVerifiedSwitchingCard, SwitchingOrderStep } from "../types.js";

export interface ElectricSopDocument {
  id: string;
  title: string;
  standard: string;
  content: string;
  tags: string[];
}

/**
 * Air-gapped local SOP / NERC / IEEE-2800 knowledge base for Δ_t > τ retrieval.
 */
export class LocalElectricKnowledgeBase {
  private readonly docs: ElectricSopDocument[] = [];

  constructor(seedDefaults = true) {
    if (seedDefaults) {
      this.seedUtilityStandards();
    }
  }

  public indexDocument(doc: ElectricSopDocument): void {
    this.docs.push(doc);
  }

  public retrieve(queryText: string, topK = 3): MemoryChunkResult[] {
    const tokens = new Set(
      queryText
        .toLowerCase()
        .split(/[^a-z0-9_.-]+/)
        .filter((t) => t.length >= 2),
    );

    const scored = this.docs.map((doc) => {
      const hay = `${doc.title} ${doc.standard} ${doc.content} ${doc.tags.join(" ")}`.toLowerCase();
      let hits = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) hits++;
      }
      const score = tokens.size > 0 ? Math.min(0.99, 0.35 + (hits / tokens.size) * 0.64) : 0.5;
      return { doc, score };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK).map(({ doc, score }) => ({
      chunkId: doc.id,
      sourceKind: "package-doc",
      sourceUri: `airgap://sop/${doc.id}`,
      packageName: doc.standard,
      dialect: "electric-sop",
      score: Number(score.toFixed(4)),
      content: `[${doc.standard}] ${doc.title}: ${doc.content}`,
      formalVerified: true,
      symbolTags: doc.tags,
    }));
  }

  private seedUtilityStandards(): void {
    this.indexDocument({
      id: "SOP-SW-001",
      title: "Substation Earth Switch & Isolator Interlock Sequence",
      standard: "IEEE C37.2 / IEC 61850 CILO",
      content:
        "Verify circuit breaker XCBR is OPEN and bay current < 0.5 MW before opening non-load-break disconnector XSWI. Confirm earth switch ESW is OPEN prior to energizing any busbar.",
      tags: ["breaker", "disconnector", "earth", "interlock", "grounding", "switching"],
    });
    this.indexDocument({
      id: "NERC-TOP-001",
      title: "Transmission Operations N-1 Contingency & SOL Compliance",
      standard: "NERC TOP-001-5 / IRO-008",
      content:
        "Maintain bus voltages within 0.95-1.05 pu and branch flows <= 100% emergency MVA rating under all credible single (N-1) contingencies.",
      tags: ["n-1", "contingency", "voltage", "overload", "thermal", "sol", "nerc"],
    });
    this.indexDocument({
      id: "IEEE-2800-LVRT",
      title: "IBR & BESS Ride-Through and Reactive Current Injection",
      standard: "IEEE 2800-2022 / NERC PRC-029-1",
      content:
        "Inverter-based resources must remain connected during LVRT/HVRT envelopes and limit THD <= 5.0% while respecting reactive capability Qmin..Qmax.",
      tags: ["bess", "ibr", "ieee2800", "reactive", "voltage", "fault", "trip"],
    });
  }
}

export type CopilotQueryCategory = "status" | "historian" | "contingency" | "switching" | "fault";

export interface CopilotQueryRequest {
  prompt: string;
  category: CopilotQueryCategory;
  /** Optional override for Test-Time Compute Dial m; auto-selected from category if omitted. */
  computeDialM?: number | undefined;
  /** Optional explicit retrieval threshold tau override. */
  retrievalTau?: number | undefined;
}

export interface CopilotQueryResponse {
  computeDialM: number;
  maxSpread: number;
  postRetrievalMaxSpread: number;
  triggeredKnowledgeRetrieval: boolean;
  needsOperatorEscalation: boolean;
  citations: MemoryChunkResult[];
  answerSummary: string;
}

export class ElectricZonotopeCopilot {
  private readonly runtime: SmallLlmZonotopeRuntime;
  private readonly kb: LocalElectricKnowledgeBase;
  private readonly retrievalTau: number;

  constructor(options?: {
    kb?: LocalElectricKnowledgeBase | undefined;
    retrievalTau?: number | undefined;
    seed?: number | undefined;
  }) {
    this.kb = options?.kb ?? new LocalElectricKnowledgeBase(true);
    this.retrievalTau = options?.retrievalTau ?? 0.35;
    this.runtime = new SmallLlmZonotopeRuntime({
      vocabSize: 128,
      hiddenDim: 16,
      numLayers: 2,
      loraRank: 4,
      dynamicM: {
        mCap: 32,
        expansionTau: 0.02,
        pruneEps: 1e-6,
        collinearCosineThreshold: 0.995,
        retrievalTau: this.retrievalTau,
      },
      seed: options?.seed ?? 1337,
    });
  }

  /**
   * Selects the adaptive Test-Time Compute Dial m based on operational criticality.
   */
  public static selectComputeDialM(category: CopilotQueryCategory): number {
    switch (category) {
      case "status":
      case "historian":
        return 0;
      case "contingency":
        return 16;
      case "switching":
      case "fault":
        return 32;
    }
  }

  public async analyzeQuery(req: CopilotQueryRequest): Promise<CopilotQueryResponse> {
    const dialM = req.computeDialM ?? ElectricZonotopeCopilot.selectComputeDialM(req.category);
    const hg = compileRelationalHypergraph({
      source: req.prompt,
      uri: `copilot://query/${req.category}.mo`,
      dialect: "modelica",
    });

    // Ensure relational perturbation groups exist when dialM > 0 so zonotope epistemic spread propagates
    if (dialM > 0 && hg.mInit === 0 && hg.tokenIds.length > 0) {
      const groups = Math.min(4, hg.tokenIds.length);
      hg.mInit = groups;
      for (let i = 0; i < hg.tokenIds.length; i++) {
        hg.groupIds[i] = (i % groups) + 1;
        hg.relTypeIds[i] = RelTypeId.FLOW_CONSERVATION;
        hg.relSigns[i] = i % 2 === 0 ? 1 : -1;
      }
    }

    const res = await this.runtime.inferWithComputeDial(hg, dialM, async () => this.kb.retrieve(req.prompt, 3));

    const citations = res.retrievedChunks;
    const summary = res.triggeredDiskAnnRetrieval
      ? `Dynamic-m (m=${dialM}) detected epistemic spread Δ=${res.maxSpread.toFixed(4)} > τ=${this.retrievalTau}; retrieved ${citations.length} verified SOP/NERC chunk(s) (post-retrieval Δ=${res.postRetrievalMaxSpread.toFixed(4)}).`
      : `Dynamic-m (m=${dialM}) answered within certified certainty bound (Δ=${res.maxSpread.toFixed(4)}).`;

    return {
      computeDialM: dialM,
      maxSpread: res.maxSpread,
      postRetrievalMaxSpread: res.postRetrievalMaxSpread,
      triggeredKnowledgeRetrieval: res.triggeredDiskAnnRetrieval,
      needsOperatorEscalation: res.needsSocialEscalation,
      citations,
      answerSummary: summary,
    };
  }

  /**
   * Sandboxed Twin Pre-Verification: executes every proposed switching step sequentially
   * against a cloned grid topology + `ElectricSafetyShield` + optional STL invariant.
   * Never emits unverified executable commands.
   */
  public draftVerifiedSwitchingCard(
    goal: string,
    steps: readonly SwitchingOrderStep[],
    initialTopology: ElectricTopologyModel,
    shield: ElectricSafetyShield,
    stlFormula?: StlFormula,
  ): PreVerifiedSwitchingCard {
    const cardId = `MSX-SWCARD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    let simTopo = structuredClone(initialTopology);
    let overallSafe = true;
    const verifiedSteps: PreVerifiedSwitchingCard["steps"] = [];

    const busVmTrace: number[] = [];
    const timeTrace: number[] = [];

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const verdict = shield.verifyCommand(step.command, simTopo);
      let stepStlRobustness: number | undefined;

      if (verdict.allowed) {
        simTopo = simulatePostCommandTopology(simTopo, step.command);
        const minVm = simTopo.buses.reduce((m, b) => Math.min(m, b.vmPu), Infinity);
        busVmTrace.push(Number.isFinite(minVm) ? minVm : 1.0);
        timeTrace.push(i + 1);

        if (stlFormula && busVmTrace.length > 0) {
          const trace: TrajectoryTrace = {
            time: new Float64Array(timeTrace),
            signals: { min_vm_pu: new Float64Array(busVmTrace) },
          };
          const stlRes = StlMonitor.evaluate(stlFormula, trace);
          stepStlRobustness = stlRes.worstRobustness;
          if (!stlRes.isSatisfied) {
            overallSafe = false;
          }
        }
      } else {
        overallSafe = false;
      }

      verifiedSteps.push({
        stepNumber: step.stepNumber,
        description: step.description,
        command: step.command,
        verdict,
        stlRobustness: stepStlRobustness,
      });
    }

    const citations = this.kb.retrieve(goal, 2).map((c) => c.content);

    return {
      cardId,
      goal,
      overallSafe,
      steps: verifiedSteps,
      citations,
      generatedAtMs: Date.now(),
    };
  }
}
