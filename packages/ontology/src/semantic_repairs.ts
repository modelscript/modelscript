// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — MCS-Driven Multi-File Semantic Repair Synthesizer.
 *
 * Inspects a QuickXplain Minimal Conflict Core (MUS) and authority metadata to
 * synthesize constructive engineering repairs (inserting domain-coupling transducers,
 * splitting BFO Continuant/Occurrent @twin conflicts, or adding missing units)
 * rather than merely commenting out assertions.
 */

import { BFO, PHYSICAL_DOMAINS } from "./bfo_vocabulary.js";
import type { OWL2Axiom } from "./wasm_ontology.js";

export interface SemanticRepairAction {
  readonly id: string;
  readonly title: string;
  readonly kind: "insert-transducer" | "split-twin" | "align-category" | "add-unit";
  readonly targetLang?: string | undefined;
  readonly targetIri?: string | undefined;
  readonly suggestedSnippet: string;
  readonly explanation: string;
  readonly isPreferred: boolean;
}

export interface SemanticRepairInput {
  readonly minimalConflictCore: readonly OWL2Axiom[];
  readonly authoritativeLang?: string | undefined;
  readonly currentLang?: string | undefined;
}

function collectIrisFromCore(core: readonly OWL2Axiom[]): string[] {
  const iris: string[] = [];
  for (const ax of core) {
    if (ax.type === "SubClassOf") iris.push(ax.subClassIri, ax.superClassIri);
    else if (ax.type === "ClassAssertion") iris.push(ax.individualIri, ax.classIri);
    else if (ax.type === "DisjointClasses" || ax.type === "EquivalentClasses") iris.push(...ax.classIris);
    else if (ax.type === "ObjectPropertyAssertion") iris.push(ax.subjectIri, ax.objectIri, ax.propertyIri);
    else if (ax.type === "SameIndividual") iris.push(...ax.individualIris);
  }
  return iris;
}

function pickTransducerForDomains(domains: Set<string>): { blockName: string; comment: string } {
  const hasElec = domains.has(PHYSICAL_DOMAINS.ElectricalPort);
  const hasRot = domains.has(PHYSICAL_DOMAINS.MechanicalRotationalPort);
  const hasTrans = domains.has(PHYSICAL_DOMAINS.MechanicalTranslationalPort);
  const hasHyd = domains.has(PHYSICAL_DOMAINS.HydraulicPort);
  const hasTherm = domains.has(PHYSICAL_DOMAINS.ThermalPort);

  if (hasElec && hasRot) {
    return {
      blockName: "Modelica.Electrical.Analog.Basic.EMF",
      comment: "Electro-mechanical transducer (EMF) coupling electrical Pin to rotational Flange",
    };
  }
  if (hasElec && hasTrans) {
    return {
      blockName: "Modelica.Electrical.Analog.Basic.TranslationalEMF",
      comment: "Electro-mechanical linear actuator coupling electrical Pin to translational Flange",
    };
  }
  if (hasElec && hasHyd) {
    return {
      blockName: "Modelica.Fluid.Machines.ControlledPump",
      comment: "Electro-hydraulic pump transducer coupling electrical control/power to FluidPort",
    };
  }
  if (hasElec && hasTherm) {
    return {
      blockName: "Modelica.Electrical.Analog.Basic.HeatingResistor",
      comment: "Electro-thermal dissipative coupling connecting electrical Pin to HeatPort",
    };
  }
  return {
    blockName: "IOF.DomainCouplingTransducer",
    comment: "Domain-coupling transducer bridging incompatible physical port domains",
  };
}

/**
 * Synthesizes constructive semantic repair suggestions from a Minimal Conflict Core.
 */
export function synthesizeSemanticRepairs(input: SemanticRepairInput): SemanticRepairAction[] {
  const repairs: SemanticRepairAction[] = [];
  const allIris = collectIrisFromCore(input.minimalConflictCore);
  const coreText = JSON.stringify(input.minimalConflictCore);

  const currentLang = input.currentLang?.toLowerCase();
  const authLang = input.authoritativeLang?.toLowerCase();
  const isNonAuthoritative = Boolean(authLang && currentLang && authLang !== currentLang);

  // 1. Physical Port Domain Mismatch -> Insert Domain-Coupling Transducer
  const portDomainSet = new Set<string>();
  const allPortValues = new Set<string>(Object.values(PHYSICAL_DOMAINS));
  for (const iri of allIris) {
    if (allPortValues.has(iri)) portDomainSet.add(iri);
  }
  if (portDomainSet.size >= 2) {
    const transducer = pickTransducerForDomains(portDomainSet);
    const snippet =
      currentLang === "sysml2" || currentLang === "sysml"
        ? `part couplingTransducer : ${transducer.blockName}; // ${transducer.comment}`
        : `${transducer.blockName} couplingTransducer; // ${transducer.comment}`;
    repairs.push({
      id: "insert-domain-transducer",
      title: `Insert ${transducer.blockName} transducer to bridge incompatible port domains`,
      kind: "insert-transducer",
      targetLang: currentLang,
      suggestedSnippet: snippet,
      explanation: transducer.comment,
      isPreferred: true,
    });
  }

  // 2. BFO Continuant vs Occurrent (@twin) Conflict -> Split Twin into Component + Process
  const hasBfoSplit =
    coreText.includes(BFO.Continuant) ||
    coreText.includes(BFO.Occurrent) ||
    coreText.includes(BFO.Process) ||
    coreText.includes("iof:Component") ||
    coreText.includes("bfo:");
  if (hasBfoSplit && portDomainSet.size < 2) {
    const snippet =
      currentLang === "sysml2" || currentLang === "sysml"
        ? `part componentRealization { perform action behaviorExecution; }`
        : `// Separate structural iof:Component realization from bfo:Process behavior\nmodel ComponentRealization\nend ComponentRealization;`;
    repairs.push({
      id: "split-twin-continuant-occurrent",
      title: `Split @twin alignment into iof:Component + realizing bfo:Process${authLang ? ` (aligns with ${authLang.toUpperCase()})` : ""}`,
      kind: "split-twin",
      targetLang: currentLang,
      suggestedSnippet: snippet,
      explanation:
        "BFO 2020 enforces strict disjointness between Continuants (parts/models) and Occurrents (actions/processes). Link a Component to a Process via 'perform action' / 'ro:has_participant' instead of '@twin' identity.",
      isPreferred: isNonAuthoritative,
    });
  }

  return repairs;
}
