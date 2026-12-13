// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Built-in Declarative Semantic Projection Adapters.
 *
 * Provides explicit BFO 2020 / IOF Core / QUDT semantic classification rules for
 * priority ModelScript languages, avoiding heuristic guesswork on domain-specific
 * grammar kinds (`connector`, `timeslice`, `snapshot`, `subckt`, `ifcwall`, etc.).
 */

import { BFO, IOF, PHYSICAL_DOMAINS } from "./bfo_vocabulary.js";
import {
  SemanticAxiomProjector,
  type SemanticClassificationResult,
  type SemanticProjectionAdapter,
} from "./semantic_projector.js";
import type { OntologySymbolEntry } from "./symbol-types.js";

function lc(val: unknown): string {
  return String(val ?? "").toLowerCase();
}

function inferModelicaDomainPort(entry: OntologySymbolEntry): string | undefined {
  const combined = `${lc(entry.metadata?.["typeName"])} ${lc(entry.metadata?.["portDomain"])} ${lc(entry.name)} ${entry.inherits.join(" ").toLowerCase()}`;
  if (
    combined.includes("pin") ||
    combined.includes("electrical") ||
    combined.includes("plug") ||
    combined.includes("wire")
  ) {
    return PHYSICAL_DOMAINS.ElectricalPort;
  }
  if (combined.includes("heat") || combined.includes("thermal")) {
    return PHYSICAL_DOMAINS.ThermalPort;
  }
  if (combined.includes("flange") || combined.includes("rotational")) {
    return PHYSICAL_DOMAINS.MechanicalRotationalPort;
  }
  if (combined.includes("translational")) {
    return PHYSICAL_DOMAINS.MechanicalTranslationalPort;
  }
  if (combined.includes("fluid") || combined.includes("hydraulic")) {
    return PHYSICAL_DOMAINS.HydraulicPort;
  }
  if (combined.includes("pneumatic")) {
    return PHYSICAL_DOMAINS.PneumaticPort;
  }
  if (
    combined.includes("realinput") ||
    combined.includes("realoutput") ||
    combined.includes("booleaninput") ||
    combined.includes("booleanoutput") ||
    combined.includes("signal")
  ) {
    return PHYSICAL_DOMAINS.SignalPort;
  }
  return undefined;
}

export const modelicaSemanticAdapter: SemanticProjectionAdapter = {
  langId: "modelica",
  classifySymbol(entry: OntologySymbolEntry): SemanticClassificationResult | undefined {
    const kind = lc(entry.kind);
    const rule = lc(entry.ruleName);
    const classKind = lc(entry.metadata?.["classKind"]);
    const isIndividual = entry.parentId !== null && kind !== "class" && !rule.includes("definition") && !classKind;

    if (classKind === "connector" || kind === "connector" || rule.includes("connector")) {
      return {
        superClassIri: IOF.Port,
        isIndividual,
        physicalDomainPortIri: inferModelicaDomainPort(entry),
      };
    }
    if (classKind === "package" || kind === "package") {
      return { superClassIri: IOF.EngineeredSystem, isIndividual: false };
    }
    if (classKind === "function" || kind === "function" || rule.includes("algorithm")) {
      return { superClassIri: BFO.Process, isIndividual: false };
    }
    if (classKind === "record" || kind === "record") {
      return { superClassIri: IOF.DesignSpecification, isIndividual: false };
    }
    if (classKind === "model" || classKind === "block" || classKind === "class" || rule.includes("class_definition")) {
      return { superClassIri: IOF.Component, isIndividual: false };
    }
    if (kind === "parameter" || lc(entry.metadata?.["variability"]) === "parameter") {
      if (!entry.inherits?.length) {
        return { superClassIri: BFO.Quality, isIndividual: false };
      }
    }
    return undefined;
  },
};

export const sysml2SemanticAdapter: SemanticProjectionAdapter = {
  langId: "sysml2",
  classifySymbol(entry: OntologySymbolEntry): SemanticClassificationResult | undefined {
    const kind = lc(entry.kind);
    const rule = lc(entry.ruleName);
    const defKind = lc(entry.metadata?.["defKind"]);
    const isDef = kind === "class" || kind === "def" || rule.includes("definition") || defKind.endsWith("def");

    if (
      kind.includes("timeslice") ||
      rule.includes("timeslice") ||
      lc(entry.metadata?.["occurrenceKind"]) === "timeslice"
    ) {
      return { superClassIri: BFO.TemporalRegion, isIndividual: !isDef };
    }
    if (
      kind.includes("snapshot") ||
      rule.includes("snapshot") ||
      lc(entry.metadata?.["occurrenceKind"]) === "snapshot"
    ) {
      return { superClassIri: BFO.ProcessBoundary, isIndividual: !isDef };
    }
    if (
      kind.includes("requirement") ||
      kind.includes("concern") ||
      kind.includes("constraint") ||
      defKind === "requirement"
    ) {
      return { superClassIri: IOF.RequirementSpecification, isIndividual: !isDef };
    }
    if (kind.includes("action") || kind.includes("state") || kind.includes("usecase") || defKind === "action") {
      return { superClassIri: BFO.Process, isIndividual: false };
    }
    if (
      kind.includes("port") ||
      kind.includes("interface") ||
      defKind === "port" ||
      entry.metadata?.["isPort"] === true
    ) {
      return { superClassIri: IOF.Port, isIndividual: !isDef };
    }
    if (kind.includes("attribute") || defKind === "attribute") {
      if (!entry.inherits?.length) {
        return { superClassIri: BFO.Quality, isIndividual: false };
      }
    }
    if (kind === "package" || rule.includes("package")) {
      return { superClassIri: IOF.EngineeredSystem, isIndividual: false };
    }
    if (kind.includes("part") || defKind === "part") {
      return { superClassIri: IOF.Component, isIndividual: !isDef };
    }
    return undefined;
  },
};

export const spiceSemanticAdapter: SemanticProjectionAdapter = {
  langId: "spice",
  classifySymbol(entry: OntologySymbolEntry): SemanticClassificationResult | undefined {
    const kind = lc(entry.kind);
    const rule = lc(entry.ruleName);
    if (kind.includes("node") || kind.includes("pin") || kind.includes("port")) {
      return { superClassIri: IOF.Port, physicalDomainPortIri: PHYSICAL_DOMAINS.ElectricalPort, isIndividual: true };
    }
    if (
      kind.includes("subckt") ||
      kind.includes("mosfet") ||
      kind.includes("resistor") ||
      kind.includes("capacitor") ||
      kind.includes("inductor") ||
      kind.includes("diode") ||
      kind.includes("bjt") ||
      rule.includes("subcircuit")
    ) {
      return { superClassIri: IOF.Component, isIndividual: rule.includes("instance") };
    }
    return undefined;
  },
};

export const urdfSemanticAdapter: SemanticProjectionAdapter = {
  langId: "urdf",
  classifySymbol(entry: OntologySymbolEntry): SemanticClassificationResult | undefined {
    const kind = lc(entry.kind);
    const rule = lc(entry.ruleName);
    if (kind === "robot" || rule.includes("robot")) {
      return { superClassIri: IOF.EngineeredSystem, isIndividual: false };
    }
    if (kind === "link" || rule.includes("link")) {
      return { superClassIri: IOF.Component, isIndividual: true };
    }
    if (kind === "joint" || rule.includes("joint")) {
      const jointType = lc(entry.metadata?.["jointType"] ?? entry.metadata?.["type"]);
      const domainIri =
        jointType === "prismatic"
          ? PHYSICAL_DOMAINS.MechanicalTranslationalPort
          : PHYSICAL_DOMAINS.MechanicalRotationalPort;
      return { superClassIri: IOF.Port, physicalDomainPortIri: domainIri, isIndividual: true };
    }
    return undefined;
  },
};

export const stepSemanticAdapter: SemanticProjectionAdapter = {
  langId: "step",
  classifySymbol(entry: OntologySymbolEntry): SemanticClassificationResult | undefined {
    const kind = lc(entry.kind);
    const rule = lc(entry.ruleName);
    if (kind.includes("assembly") || kind.includes("product") || rule.includes("assembly")) {
      return { superClassIri: IOF.Assembly, isIndividual: false };
    }
    if (kind.includes("datum") || kind.includes("interface")) {
      return { superClassIri: IOF.SystemInterface, isIndividual: true };
    }
    if (kind.includes("solid") || kind.includes("brep") || rule.includes("solid")) {
      return { superClassIri: IOF.Component, isIndividual: false };
    }
    return undefined;
  },
};

export const sbmlSemanticAdapter: SemanticProjectionAdapter = {
  langId: "sbml",
  classifySymbol(entry: OntologySymbolEntry): SemanticClassificationResult | undefined {
    const kind = lc(entry.kind);
    const rule = lc(entry.ruleName);
    if (kind === "reaction" || rule.includes("reaction")) {
      return { superClassIri: BFO.Process, isIndividual: false };
    }
    if (kind === "species" || rule.includes("species")) {
      return { superClassIri: BFO.MaterialEntity, isIndividual: true };
    }
    if (kind === "compartment" || rule.includes("compartment")) {
      return { superClassIri: BFO.Site, isIndividual: true };
    }
    if (kind === "parameter" || rule.includes("parameter")) {
      return { superClassIri: BFO.Quality, isIndividual: false };
    }
    return undefined;
  },
};

export const pscadSemanticAdapter: SemanticProjectionAdapter = {
  langId: "pscad",
  classifySymbol(entry: OntologySymbolEntry): SemanticClassificationResult | undefined {
    const kind = lc(entry.kind);
    const rule = lc(entry.ruleName);
    if (kind.includes("bus") || kind.includes("node") || kind.includes("terminal") || kind.includes("port")) {
      return { superClassIri: IOF.Port, physicalDomainPortIri: PHYSICAL_DOMAINS.ElectricalPort, isIndividual: true };
    }
    if (
      kind.includes("transformer") ||
      kind.includes("generator") ||
      kind.includes("breaker") ||
      kind.includes("line") ||
      rule.includes("component")
    ) {
      return { superClassIri: IOF.Component, isIndividual: false };
    }
    return undefined;
  },
};

export const ifcSemanticAdapter: SemanticProjectionAdapter = {
  langId: "ifc",
  classifySymbol(entry: OntologySymbolEntry): SemanticClassificationResult | undefined {
    const kind = lc(entry.kind);
    const rule = lc(entry.ruleName);
    if (kind.includes("building") || kind.includes("storey") || kind.includes("space") || kind.includes("site")) {
      return { superClassIri: BFO.Site, isIndividual: true };
    }
    if (kind.includes("port") || kind.includes("flowterminal") || rule.includes("port")) {
      return { superClassIri: IOF.Port, isIndividual: true };
    }
    if (
      kind.includes("wall") ||
      kind.includes("beam") ||
      kind.includes("column") ||
      kind.includes("slab") ||
      kind.includes("door") ||
      kind.includes("window") ||
      kind.startsWith("ifc")
    ) {
      return { superClassIri: IOF.Component, isIndividual: true };
    }
    return undefined;
  },
};

export const BUILT_IN_SEMANTIC_ADAPTERS: readonly SemanticProjectionAdapter[] = [
  modelicaSemanticAdapter,
  sysml2SemanticAdapter,
  spiceSemanticAdapter,
  urdfSemanticAdapter,
  stepSemanticAdapter,
  sbmlSemanticAdapter,
  pscadSemanticAdapter,
  ifcSemanticAdapter,
];

/**
 * Registers all built-in declarative language adapters into `SemanticAxiomProjector`.
 */
export function registerBuiltInSemanticAdapters(): void {
  for (const adapter of BUILT_IN_SEMANTIC_ADAPTERS) {
    SemanticAxiomProjector.registerAdapter(adapter);
  }
}

export interface DslOntologyMappingLike {
  readonly classes?: Record<string, string> | undefined;
  readonly ports?:
    | Record<string, { readonly portClass?: string | undefined; readonly physicalDomain?: string | undefined }>
    | undefined;
  readonly processes?: readonly string[] | undefined;
  readonly requirements?: readonly string[] | undefined;
  readonly qualities?: readonly string[] | undefined;
  readonly continuants?: readonly string[] | undefined;
  readonly individuals?: readonly string[] | undefined;
}

/**
 * Synthesizes a `SemanticProjectionAdapter` directly from a `@modelscript/dsl` `defineLanguage({ ontology })` block.
 */
export function createAdapterFromDslOntology(
  langId: string,
  mapping: DslOntologyMappingLike,
): SemanticProjectionAdapter {
  const processSet = new Set((mapping.processes ?? []).map((p) => p.toLowerCase()));
  const reqSet = new Set((mapping.requirements ?? []).map((r) => r.toLowerCase()));
  const qualitySet = new Set((mapping.qualities ?? []).map((q) => q.toLowerCase()));
  const continuantSet = new Set((mapping.continuants ?? []).map((c) => c.toLowerCase()));
  const individualSet = new Set((mapping.individuals ?? []).map((i) => i.toLowerCase()));

  return {
    langId,
    classifySymbol(entry: OntologySymbolEntry): SemanticClassificationResult | undefined {
      const kind = lc(entry.kind);
      const rule = lc(entry.ruleName);
      const isDef = kind === "class" || kind === "def" || rule.includes("definition") || rule.includes("declaration");
      const forceIndividual = individualSet.has(kind) || individualSet.has(rule);

      if (mapping.ports) {
        const portSpec = mapping.ports[entry.kind] ?? mapping.ports[entry.ruleName];
        if (portSpec) {
          return {
            superClassIri: portSpec.portClass ?? IOF.Port,
            physicalDomainPortIri: portSpec.physicalDomain,
            isIndividual: forceIndividual || !isDef,
          };
        }
      }

      if (processSet.has(kind) || processSet.has(rule)) {
        return { superClassIri: BFO.Process, isIndividual: forceIndividual };
      }

      if (reqSet.has(kind) || reqSet.has(rule)) {
        return { superClassIri: IOF.RequirementSpecification, isIndividual: forceIndividual || !isDef };
      }

      if (qualitySet.has(kind) || qualitySet.has(rule)) {
        return { superClassIri: BFO.Quality, isIndividual: forceIndividual || !isDef };
      }

      if (continuantSet.has(kind) || continuantSet.has(rule)) {
        return { superClassIri: BFO.GenericallyDependentContinuant, isIndividual: forceIndividual || !isDef };
      }

      if (mapping.classes) {
        const clsIri = mapping.classes[entry.kind] ?? mapping.classes[entry.ruleName];
        if (clsIri) {
          return { superClassIri: clsIri, isIndividual: forceIndividual || !isDef };
        }
      }

      return undefined;
    },
  };
}

/**
 * Registers a `@modelscript/dsl` `LanguageDefinition`'s declarative `ontology` block
 * directly into `SemanticAxiomProjector`.
 */
export function registerLanguageOntology(langDef: {
  readonly name: string;
  readonly ontology?: DslOntologyMappingLike | undefined;
}): SemanticProjectionAdapter | null {
  if (!langDef.ontology) return null;
  const adapter = createAdapterFromDslOntology(langDef.name, langDef.ontology);
  SemanticAxiomProjector.registerAdapter(adapter);
  return adapter;
}
