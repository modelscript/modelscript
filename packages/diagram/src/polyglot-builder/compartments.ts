// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolveTypeName } from "./resolution.js";
import type { CompartmentSection, GraphicsConfig, ScopeResolver, SymbolEntry, SymbolIndex } from "./types.js";

const isRealName = (n: string | undefined): n is string => !!n && !n.startsWith("<") && n !== "anonymous";

const ALREADY_CATEGORIZED_COMPARTMENT_RULES = new Set([
  "AttributeUsage",
  "AttributeDefinition",
  "ConnectionUsage",
  "ConnectionDefinition",
  "ActionUsage",
  "ActionDefinition",
  "PerformActionUsage",
  "ActorUsage",
  "StakeholderUsage",
  "SubjectUsage",
  "RequirementUsage",
  "ObjectiveRequirementUsage",
  "ConstraintUsage",
  "AssertConstraintUsage",
  "RequirementConstraintUsage",
  "StateUsage",
  "ExhibitStateUsage",
  "CalculationUsage",
  "UseCaseUsage",
  "IncludeUseCaseUsage",
  "AnalysisCaseUsage",
  "VerificationCaseUsage",
  "CaseUsage",
  "ItemUsage",
  "EnumerationUsage",
  "EnumeratedValue",
  "FlowUsage",
  "SuccessionFlowUsage",
  "ConcernUsage",
  "TransitionUsage",
  "SuccessionAsUsage",
  // These become standalone nodes or ports
  "PartUsage",
  "PartDefinition",
  "PortUsage",
  "PortDefinition",
]);

export function buildCompartmentSections(
  config: GraphicsConfig,
  compartmentEntries: SymbolEntry[],
  index: SymbolIndex,
  typingRules: Set<string>,
  resolver?: ScopeResolver,
): CompartmentSection[] {
  const nodeConfig = config.node!;
  const sections: CompartmentSection[] = [];
  const customCompartments = nodeConfig.compartments || config.compartments;

  if (Array.isArray(customCompartments) && customCompartments.length > 0) {
    for (const comp of customCompartments) {
      const query = comp.query;
      const matched = compartmentEntries.filter((e) => {
        if (!query || query === "*") return true;
        return e.ruleName === query || e.ruleName?.toLowerCase().includes(query.toLowerCase());
      });
      const validEntries = matched
        .map((e) => {
          if (!isRealName(e.name)) return null;
          const typeName = resolveTypeName(e.id, index, resolver, typingRules);
          return typeName ? `${e.name} : ${typeName}` : e.name;
        })
        .filter((v): v is string => v !== null);

      if (validEntries.length > 0) {
        sections.push({
          header: comp.header,
          entries: validEntries,
        });
      }
    }
    return sections;
  }

  const attrEntries = compartmentEntries.filter(
    (e) => e.ruleName === "AttributeUsage" || e.ruleName === "AttributeDefinition",
  );
  if (attrEntries.length > 0) {
    sections.push({
      header: "attributes",
      entries: attrEntries
        .map((e) => {
          if (!isRealName(e.name)) return null;
          // Try to resolve the attribute's type via OwnedFeatureTyping (or custom typing rules) children
          const typeName = resolveTypeName(e.id, index, resolver, typingRules);
          return typeName ? `${e.name} : ${typeName}` : e.name;
        })
        .filter((v): v is string => v !== null),
    });
  }

  const connEntries = compartmentEntries.filter(
    (e) => e.ruleName === "ConnectionUsage" || e.ruleName === "ConnectionDefinition",
  );
  if (connEntries.length > 0) {
    sections.push({
      header: "connections",
      entries: connEntries.map((e) => (isRealName(e.name) ? e.name : "connect ...")),
    });
  }

  const actionEntries = compartmentEntries.filter(
    (e) => e.ruleName === "ActionUsage" || e.ruleName === "ActionDefinition" || e.ruleName === "PerformActionUsage",
  );
  const filteredActionNames = actionEntries.map((e) => e.name).filter(isRealName);
  if (filteredActionNames.length > 0) {
    sections.push({
      header: "actions",
      entries: filteredActionNames,
    });
  }

  const actorEntries = compartmentEntries.filter(
    (e) => e.ruleName === "ActorUsage" || e.ruleName === "StakeholderUsage",
  );
  const filteredActorNames = actorEntries.map((e) => e.name).filter(isRealName);
  if (filteredActorNames.length > 0) {
    sections.push({
      header: "actors",
      entries: filteredActorNames.map((name) => `actor ${name}`),
    });
  }

  const subjectEntries = compartmentEntries.filter((e) => e.ruleName === "SubjectUsage");
  const filteredSubjectNames = subjectEntries.map((e) => e.name).filter(isRealName);
  if (filteredSubjectNames.length > 0) {
    sections.push({
      header: "subjects",
      entries: filteredSubjectNames.map((name) => `subject ${name}`),
    });
  }

  const reqEntries = compartmentEntries.filter(
    (e) => e.ruleName === "RequirementUsage" || e.ruleName === "ObjectiveRequirementUsage",
  );
  const filteredReqNames = reqEntries.map((e) => e.name).filter(isRealName);
  if (filteredReqNames.length > 0) {
    sections.push({ header: "requirements", entries: filteredReqNames });
  }

  const constraintEntries = compartmentEntries.filter(
    (e) =>
      e.ruleName === "ConstraintUsage" ||
      e.ruleName === "AssertConstraintUsage" ||
      e.ruleName === "RequirementConstraintUsage",
  );
  const filteredConstraintNames = constraintEntries.map((e) => e.name).filter(isRealName);
  if (filteredConstraintNames.length > 0) {
    sections.push({ header: "constraints", entries: filteredConstraintNames });
  }

  const stateEntries = compartmentEntries.filter(
    (e) => e.ruleName === "StateUsage" || e.ruleName === "ExhibitStateUsage",
  );
  const filteredStateNames = stateEntries.map((e) => e.name).filter(isRealName);
  if (filteredStateNames.length > 0) {
    sections.push({ header: "states", entries: filteredStateNames });
  }

  const calcEntries = compartmentEntries.filter((e) => e.ruleName === "CalculationUsage");
  const filteredCalcNames = calcEntries.map((e) => e.name).filter(isRealName);
  if (filteredCalcNames.length > 0) {
    sections.push({ header: "calculations", entries: filteredCalcNames });
  }

  const caseEntries = compartmentEntries.filter(
    (e) =>
      e.ruleName === "UseCaseUsage" ||
      e.ruleName === "IncludeUseCaseUsage" ||
      e.ruleName === "AnalysisCaseUsage" ||
      e.ruleName === "VerificationCaseUsage" ||
      e.ruleName === "CaseUsage",
  );
  const filteredCaseNames = caseEntries.map((e) => e.name).filter(isRealName);
  if (filteredCaseNames.length > 0) {
    sections.push({ header: "cases", entries: filteredCaseNames });
  }

  const itemEntries = compartmentEntries.filter((e) => e.ruleName === "ItemUsage");
  const filteredItemNames = itemEntries.map((e) => e.name).filter(isRealName);
  if (filteredItemNames.length > 0) {
    sections.push({ header: "items", entries: filteredItemNames });
  }

  const enumEntries = compartmentEntries.filter(
    (e) => e.ruleName === "EnumerationUsage" || e.ruleName === "EnumeratedValue",
  );
  const filteredEnumNames = enumEntries.map((e) => e.name).filter(isRealName);
  if (filteredEnumNames.length > 0) {
    sections.push({ header: "enumerations", entries: filteredEnumNames });
  }

  const flowEntries = compartmentEntries.filter(
    (e) => e.ruleName === "FlowUsage" || e.ruleName === "SuccessionFlowUsage",
  );
  const filteredFlowNames = flowEntries.map((e) => e.name).filter(isRealName);
  if (filteredFlowNames.length > 0) {
    sections.push({ header: "flows", entries: filteredFlowNames });
  }

  const concernEntries = compartmentEntries.filter((e) => e.ruleName === "ConcernUsage");
  const filteredConcernNames = concernEntries.map((e) => e.name).filter(isRealName);
  if (filteredConcernNames.length > 0) {
    sections.push({ header: "concerns", entries: filteredConcernNames });
  }

  const transitionEntries = compartmentEntries.filter(
    (e) => e.ruleName === "TransitionUsage" || e.ruleName === "SuccessionAsUsage",
  );
  const filteredTransitionNames = transitionEntries.map((e) => e.name).filter(isRealName);
  if (filteredTransitionNames.length > 0) {
    sections.push({ header: "transitions", entries: filteredTransitionNames });
  }

  const otherEntries = compartmentEntries.filter(
    (e) => !ALREADY_CATEGORIZED_COMPARTMENT_RULES.has(e.ruleName) && isRealName(e.name),
  );
  if (otherEntries.length > 0) {
    sections.push({
      header: "features",
      entries: otherEntries.map((e) => e.name!),
    });
  }

  return sections;
}
