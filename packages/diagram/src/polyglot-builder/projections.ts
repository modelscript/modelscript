// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PolyglotDiagramOptions, PolyglotProjectionConfig, SymbolEntry, SymbolIndex } from "./types.js";

export const DEFAULT_SYSML_PROJECTIONS: Record<string, PolyglotProjectionConfig> = {
  BDD: {
    label: "Block Definition Diagram",
    excludeRules: [
      "ConnectionUsage",
      "FlowUsage",
      "BindingConnectorAsUsage",
      "StateDefinition",
      "StateUsage",
      "ExhibitStateUsage",
      "TransitionUsage",
    ],
    filter: (sym: SymbolEntry, idx?: SymbolIndex) => {
      if (sym.ruleName?.startsWith("State") || sym.ruleName?.startsWith("Transition")) {
        return false;
      }
      if (sym.ruleName === "PartUsage" || sym.ruleName === "PortUsage") {
        if (sym.parentId === null || sym.parentId === undefined) return true;
        const parent = idx?.symbols?.get(sym.parentId);
        return !parent || parent.ruleName === "Package" || parent.ruleName === "LibraryPackage";
      }
      return true;
    },
  },
  IBD: {
    label: "Internal Block Diagram",
    excludeRules: [
      "Package",
      "LibraryPackage",
      "AttributeDefinition",
      "PortDefinition",
      "ItemDefinition",
      "RequirementDefinition",
      "ConstraintDefinition",
      "CalculationDefinition",
      "InterfaceDefinition",
      "AllocationDefinition",
      "FlowDefinition",
      "EnumerationDefinition",
      "ViewDefinition",
      "ViewpointDefinition",
      "StateDefinition",
      "StateUsage",
      "ExhibitStateUsage",
      "TransitionUsage",
    ],
    groupRules: ["PartDefinition"],
    filter: (sym: SymbolEntry) => !sym.ruleName?.startsWith("State") && !sym.ruleName?.startsWith("Transition"),
  },
  StateMachine: {
    label: "State Machine Diagram",
    includeRules: ["StateDefinition", "StateUsage", "ExhibitStateUsage", "TransitionUsage", "ActionUsage", "Package"],
    groupRules: ["StateDefinition", "StateUsage", "ExhibitStateUsage"],
    standaloneRules: ["StateDefinition", "StateUsage", "ExhibitStateUsage"],
    stateBubbleRules: ["StateDefinition", "StateUsage", "ExhibitStateUsage"],
    synthesizePseudoStates: true,
  },
  Activity: {
    label: "Activity Diagram",
    includeRules: [
      "ActionDefinition",
      "ActionUsage",
      "PerformActionUsage",
      "ForkNode",
      "JoinNode",
      "DecisionNode",
      "MergeNode",
      "AcceptActionNode",
      "SendActionNode",
      "AssignActionNode",
      "IfActionUsage",
      "WhileLoopActionUsage",
      "ForLoopActionUsage",
      "FlowUsage",
      "SuccessionAsUsage",
      "SuccessionFlowUsage",
      "Package",
    ],
    groupRules: ["ActorUsage", "SubjectUsage", "PartUsage", "PartDefinition"],
    controlNodeRules: ["ForkNode", "JoinNode", "DecisionNode", "MergeNode"],
  },
  UseCase: {
    label: "Use Case Diagram",
    includeRules: [
      "UseCaseDefinition",
      "UseCaseUsage",
      "IncludeUseCaseUsage",
      "ActorUsage",
      "ActorDefinition",
      "SubjectUsage",
      "Package",
    ],
  },
  Requirement: {
    label: "Requirement Diagram",
    includeRules: [
      "RequirementDefinition",
      "RequirementUsage",
      "SatisfyRequirementUsage",
      "RequirementVerificationUsage",
      "VerifyRequirementUsage",
      "VerificationCaseDefinition",
      "VerificationCaseUsage",
      "PartDefinition",
      "PartUsage",
      "ConcernDefinition",
      "ConcernUsage",
      "ConstraintDefinition",
      "ConstraintUsage",
      "Package",
    ],
  },
  Parametric: {
    label: "Parametric Diagram",
    includeRules: [
      "ConstraintDefinition",
      "ConstraintUsage",
      "CalculationDefinition",
      "CalculationUsage",
      "AttributeUsage",
      "BindingConnectorAsUsage",
      "Package",
    ],
  },
  Package: {
    label: "Package Diagram",
    filter: (sym: SymbolEntry) =>
      sym.ruleName === "Package" ||
      sym.ruleName === "LibraryPackage" ||
      (typeof sym.ruleName === "string" && sym.ruleName.endsWith("Definition")),
  },
  Sequence: {
    label: "Sequence Diagram",
    includeRules: [
      "PartDefinition",
      "PartUsage",
      "ActionDefinition",
      "ActionUsage",
      "FlowUsage",
      "SuccessionFlowUsage",
      "SuccessionAsUsage",
      "SendActionNode",
      "AcceptActionNode",
      "Package",
    ],
    defaultLayout: "sequence",
  },
};

export const DEFAULT_TYPING_RULES = ["OwnedFeatureTyping", "FeatureTyping"];

export const DEFAULT_USAGE_KINDS = [
  "PartUsage",
  "ItemUsage",
  "PortUsage",
  "ActionUsage",
  "StateUsage",
  "ConstraintUsage",
  "RequirementUsage",
  "CalculationUsage",
  "AttributeUsage",
  "ConnectionUsage",
  "OccurrenceUsage",
  "ReferenceUsage",
];

export const DEFAULT_DEFINITION_KINDS = [
  "PartDefinition",
  "ItemDefinition",
  "PortDefinition",
  "ActionDefinition",
  "StateDefinition",
  "ConstraintDefinition",
  "RequirementDefinition",
  "CalculationDefinition",
  "AttributeDefinition",
  "ConnectionDefinition",
  "OccurrenceDefinition",
  "InterfaceDefinition",
  "AllocationDefinition",
  "FlowDefinition",
  "UseCaseDefinition",
  "AnalysisCaseDefinition",
  "VerificationCaseDefinition",
  "ViewDefinition",
  "ViewpointDefinition",
];

export const DEFAULT_STRUCTURAL_KINDS = [
  "PartUsage",
  "PartDefinition",
  "ActionDefinition",
  "ActionUsage",
  "ItemDefinition",
  "ItemUsage",
  "RequirementDefinition",
  "RequirementUsage",
  "ConstraintDefinition",
  "ConstraintUsage",
  "CalculationDefinition",
  "CalculationUsage",
  "VerificationCaseDefinition",
  "VerificationCaseUsage",
  "StateDefinition",
  "StateUsage",
  "UseCaseDefinition",
  "UseCaseUsage",
  "CaseDefinition",
  "CaseUsage",
  "AnalysisCaseDefinition",
  "AnalysisCaseUsage",
  "ConcernDefinition",
  "ConcernUsage",
  "PortDefinition",
  "PortUsage",
  "ActorDefinition",
  "ActorUsage",
  "InterfaceDefinition",
  "FlowDefinition",
  "AllocationDefinition",
  "OccurrenceDefinition",
  "OccurrenceUsage",
  "ViewDefinition",
  "ViewUsage",
  "ViewpointDefinition",
  "ViewpointUsage",
  "RenderingDefinition",
  "RenderingUsage",
  "EnumerationDefinition",
];

export const DEFAULT_STANDALONE_CHILD_KINDS = [
  "PartUsage",
  "PartDefinition",
  "PortUsage",
  "PortDefinition",
  "ActorUsage",
  "StakeholderUsage",
];

export const DEFAULT_PORT_KINDS = ["PortUsage", "PortDefinition"];

export function resolveProjectionConfig(
  index: SymbolIndex,
  diagramType: string,
  opts: PolyglotDiagramOptions,
): {
  projectionsMap: Record<string, PolyglotProjectionConfig>;
  normalizedDiagramType: string;
  activeProjection: PolyglotProjectionConfig | undefined;
} {
  const projectionsMap: Record<string, PolyglotProjectionConfig> = { ...opts.customProjections };

  // In-Model Projection Discovery: scan for view def / view models
  if (opts.inModelDiscovery) {
    const viewRule = opts.inModelDiscovery.rule ?? "ViewDefinition";
    for (const sym of index.symbols.values()) {
      if (sym.ruleName === viewRule && sym.name) {
        if (!projectionsMap[sym.name]) {
          const childIds = index.childrenOf.get(sym.id) ?? [];
          const exposedNames = new Set<string>();
          for (const cid of childIds) {
            const csym = index.symbols.get(cid);
            if (csym && csym.name) exposedNames.add(csym.name);
          }
          projectionsMap[sym.name] = {
            label: sym.name,
            description: `In-model view: ${sym.name}`,
            filter: (s: SymbolEntry) =>
              exposedNames.size === 0 ||
              (s.name !== undefined && exposedNames.has(s.name)) ||
              s.id === sym.id ||
              s.parentId === sym.id,
          };
        }
      }
    }
  }

  const normalizedDiagramType =
    Object.keys(projectionsMap).find((k) => k.toLowerCase() === diagramType.toLowerCase()) ??
    Object.keys(DEFAULT_SYSML_PROJECTIONS).find((k) => k.toLowerCase() === diagramType.toLowerCase()) ??
    diagramType;
  const activeProjection = projectionsMap[normalizedDiagramType] ?? DEFAULT_SYSML_PROJECTIONS[normalizedDiagramType];

  return { projectionsMap, normalizedDiagramType, activeProjection };
}

export function collectFilteredSymbols(
  index: SymbolIndex,
  normalizedDiagramType: string,
  activeProjection: PolyglotProjectionConfig | undefined,
  resourceId?: string,
): SymbolEntry[] {
  // In IBD view, check if there are composite PartDefinitions containing PartUsage children
  const hasCompositePartDefs =
    normalizedDiagramType.toUpperCase() === "IBD" &&
    Array.from(index.symbols.values()).some((s) => {
      if (s.ruleName !== "PartDefinition") return false;
      const childIds = index.childrenOf.get(s.id) ?? [];
      return childIds.some((cid) => index.symbols.get(cid)?.ruleName === "PartUsage");
    });

  const allSymbols: SymbolEntry[] = [];
  for (const sym of index.symbols.values()) {
    if (resourceId && sym.resourceId && sym.resourceId !== resourceId) continue;

    // In IBD view with composite parts, exclude leaf PartDefinitions that have no PartUsages
    if (hasCompositePartDefs && sym.ruleName === "PartDefinition") {
      const childIds = index.childrenOf.get(sym.id) ?? [];
      const hasPartUsages = childIds.some((cid) => index.symbols.get(cid)?.ruleName === "PartUsage");
      if (!hasPartUsages) continue;
    }

    // DSL-Declared Projection Filtering
    if (activeProjection) {
      if (activeProjection.includeRules && !activeProjection.includeRules.includes(sym.ruleName)) continue;
      if (activeProjection.excludeRules && activeProjection.excludeRules.includes(sym.ruleName)) continue;
      if (typeof activeProjection.filter === "function" && !activeProjection.filter(sym, index)) continue;
    }

    allSymbols.push(sym);
  }

  return allSymbols;
}
